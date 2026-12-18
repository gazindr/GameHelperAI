'use strict';
// Закреплённые мониторы: периодические проверки, которые делает сама программа (без чата Claude),
// плюс внешние мониторы, которые пишет команда `cgh.js monitor ...`.
//
// Типы (cfg.monitors[i].type):
//   page              — страница сайта: «изменилась» / «появился текст» / «пропал текст»
//   ai                — ИИ следит за темой в интернете (Claude Code: claude -p, Codex: codex exec --search),
//                       например «новая версия ChatGPT»: сообщает всё новое — и официальное, и слухи
//   yandex-moderation — можно ли отправить черновики Яндекс Игр на модерацию
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync, execFile } = require('child_process');
const { BrowserWindow } = require('electron');
const R = require('../reporter/cgh');

const YANDEX_PARTITION = 'persist:yandex';
const PAGE_PARTITION = 'persist:monitors';
const CONSOLE_URL = 'https://games.yandex.ru/console/';
const LOGIN_URL = 'https://passport.yandex.ru/auth?retpath=' + encodeURIComponent(CONSOLE_URL);
const DATA_DIR = path.join(R.ROOT, 'monitor-data'); // прошлый текст страницы, прошлый ответ ИИ
const AI_CWD = path.join(R.ROOT, 'monitor-ai');     // пустая папка: без правил проектов

const TYPES = ['page', 'ai', 'yandex-moderation'];
const MIN_EVERY = { page: 5, ai: 30, 'yandex-moderation': 10 };
const DEFAULT_EVERY = { page: 60, ai: 360, 'yandex-moderation': 30 };
const LABELS = {
  change: { wait: 'Без изменений', alert: 'Изменилось' },
  appear: { wait: 'Ждём', alert: 'Появилось' },
  disappear: { wait: 'Ждём', alert: 'Пропало' },
  ai: { wait: 'Ждём', alert: 'Есть новое' },
};
const KNOWN_MAX = 40;  // сколько прошлых находок помнит монитор «Спросить ИИ», чтобы не повторяться
const PENDING_MAX = 8; // сколько находок ждут «Понятно»
const NEWS_SHOWN = 5;  // сколько из них на карточке
const labelsFor = m => m.type === 'ai' ? LABELS.ai : m.type === 'page' ? LABELS[m.mode] || LABELS.change : undefined;

// Черновики в консоли Яндекс Игр (с декабря 2026): session → epoch (заголовок X-Console-Session),
// у каждой организации свой contextKey (bootstrap?organization=…), её список игр и черновик
// games/<id>/draft; можно ли отправить — moderation.submit.availability. Только чтение.
// Выполняется на странице консоли; та же логика — yaDrafts в chrome-extension/background.js.
const YA_DRAFTS = `async (ids) => {
  const api = async (path, params, epoch) => {
    const u = new URL('/console/api/' + path, location.origin);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    const headers = { accept: 'application/json' };
    if (epoch) headers['X-Console-Session'] = epoch;
    const r = await fetch(u, { credentials: 'include', cache: 'no-store', headers });
    const json = (r.headers.get('content-type') || '').includes('json') ? await r.json().catch(() => null) : null;
    return { status: r.status, json, login: (r.redirected && /passport\\.yandex/.test(r.url)) || (r.ok && !json) };
  };
  const all = (x) => ids.map(id => ({ id, ...x }));
  const s = await api('session', { lang: 'ru' });
  const sess = s.json && (s.json.data || s.json);
  if (s.login || (sess && /^(anonymous|expired)$/.test(sess.state))) return all({ http: 401 });
  if (!sess || sess.state !== 'authenticated' || !sess.epoch) return all({ http: s.status === 200 ? 403 : s.status });
  const epoch = sess.epoch;
  const b = await api('bootstrap', { lang: 'ru' }, epoch);
  const orgs = b.json && Array.isArray(b.json.organizations) ? b.json.organizations : null;
  if (!orgs) return all({ http: b.status === 200 ? 502 : b.status });
  const left = new Set(ids.map(String));
  const found = {};
  for (const org of orgs) {
    if (!left.size) break;
    const bo = await api('bootstrap', { lang: 'ru', organization: org.id }, epoch);
    const ctx = bo.json && bo.json.contextKey;
    if (!ctx) continue;
    const g = await api('games', { lang: 'ru', context: ctx, organization: org.id }, epoch);
    for (const game of (g.json && Array.isArray(g.json.games) ? g.json.games : [])) {
      const id = String(game.id);
      if (!left.has(id)) continue;
      left.delete(id);
      const d = await api('games/' + id + '/draft', { lang: 'ru', context: ctx, organization: org.id }, epoch);
      if (d.status !== 200 || !d.json) { found[id] = { http: d.status }; continue; }
      const m = d.json.moderation || {};
      const av = (m.submit && m.submit.availability) || {};
      found[id] = {
        enabled: av.enabled === true,
        reason: String(av.reason || (m.gate && m.gate.description) || m.statusLabel || ''),
        status: String(m.statusLabel || ''),
        org: String(org.name || ''),
      };
    }
  }
  return ids.map(id => ({ id, ...(found[String(id)] || { http: 404 }) }));
}`;

// ответы старого API (расширение до 1.6.0): код причины → текст
const REASONS = {
  'ERROR.APP.MODERATION_SUBMISSIONS_LIMITED': 'лимит отправок',
};
const reasonText = r => REASONS[r] || String(r).replace(/^ERROR\.(APP\.)?/, '').toLowerCase().replace(/_/g, ' ');

const safeId = id => String(id).replace(/[^a-zA-Z0-9_-]/g, '');
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const sha = s => crypto.createHash('sha1').update(String(s)).digest('hex');

function loadAll() {
  try {
    return fs.readdirSync(R.MON_DIR).filter(f => f.endsWith('.json'))
      .map(f => R.readJson(path.join(R.MON_DIR, f))).filter(Boolean);
  } catch { return []; }
}

function remove(id) {
  try { fs.unlinkSync(path.join(R.MON_DIR, safeId(id) + '.json')); } catch {}
}

const dataFile = id => path.join(DATA_DIR, safeId(id) + '.json');
const loadData = id => R.readJson(dataFile(id)) || {};
function saveData(id, d) { fs.mkdirSync(DATA_DIR, { recursive: true }); R.writeJsonAtomic(dataFile(id), d); }
function dropData(id) { try { fs.unlinkSync(dataFile(id)); } catch {} }

// ИИ для монитора «Спросить ИИ»: auto — тот, что подключён в «Подключениях» и установлен
const ENGINES = ['auto', 'claude', 'codex'];
const ENGINE_NAME = { claude: 'Claude Code', codex: 'Codex' };
// глубина поиска: Claude — модель, Codex — сила рассуждений (модель Codex берёт сам, она часто меняется)
const DEPTHS = ['fast', 'normal', 'deep'];
const CLAUDE_MODEL = { fast: 'haiku', normal: 'sonnet', deep: 'opus' };
const CODEX_EFFORT = { fast: 'low', normal: 'medium', deep: 'high' };
const LEGACY_DEPTH = { haiku: 'fast', sonnet: 'normal', opus: 'deep' }; // раньше хранили модель Claude
const depthOf = m => DEPTHS.includes(m.depth) ? m.depth : LEGACY_DEPTH[m.model] || 'normal';

const withTimeout =(p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ': нет ответа')), ms))]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────── проверка настроек из формы ─────────

/** Из адреса или строки «658412 подпись» — {id, account}. */
function parseApps(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n|;/)) {
    const l = line.trim();
    if (!l) continue;
    const tokens = l.split(/\s+/);
    const k = tokens.findIndex(t => /(?:application|games)\/\d+/.test(t) || /^\d{3,}$/.test(t));
    if (k < 0) throw new Error(`Не понял строку «${cut(l, 40)}»: нужен номер черновика или ссылка на него`);
    const id = Number((tokens[k].match(/(?:application|games)\/(\d+)/) || [])[1] || tokens[k]);
    const label = tokens.filter((_, j) => j !== k).join(' ').replace(/^[—–:-]+\s*/, '');
    out.push({ id, account: cut(label, 40) || String(id) });
  }
  if (!out.length) throw new Error('Добавь хотя бы один черновик');
  return out;
}

/** Данные формы → запись монитора для config.json. Бросает ошибку с понятным текстом. */
function normalize(input, prev) {
  const type = String(input.type || '');
  if (!TYPES.includes(type)) throw new Error('Неизвестный тип монитора');
  const every = Math.round(Number(input.everyMin) || DEFAULT_EVERY[type]);
  const m = {
    id: prev ? prev.id : 'm-' + crypto.randomBytes(4).toString('hex'),
    type,
    title: cut(input.title, 60),
    subtitle: cut(input.subtitle, 60) || undefined,
    everyMin: Math.max(MIN_EVERY[type], Math.min(7 * 24 * 60, every)),
    enabled: true,
  };
  if (type === 'page') {
    let u;
    try { u = new URL(String(input.url || '').trim()); } catch { throw new Error('Нужен адрес страницы, https://…'); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('Адрес должен начинаться с https://');
    m.url = u.href;
    m.mode = ['change', 'appear', 'disappear'].includes(input.mode) ? input.mode : 'change';
    m.match = cut(input.match, 200);
    if (m.mode !== 'change' && !m.match) throw new Error('Напиши, какой текст искать на странице');
    m.selector = cut(input.selector, 200) || undefined;
    if (!m.title) m.title = u.hostname.replace(/^www\./, '');
  } else if (type === 'ai') {
    m.prompt = String(input.prompt || '').trim().slice(0, 2000);
    if (m.prompt.length < 8) throw new Error('Опиши, что проверять — например, «вышла ли новая версия ChatGPT»');
    m.engine = ENGINES.includes(input.engine) ? input.engine : 'auto';
    m.depth = depthOf(input);
    if (!m.title) m.title = cut(m.prompt, 40);
  } else {
    m.apps = parseApps(input.apps);
    if (!m.title) m.title = 'Модерация · Яндекс Игры';
    if (prev && prev.via) m.via = prev.via;
  }
  return m;
}

// ───────── CLI агентов для монитора «Спросить ИИ» ─────────

/** claude.exe: из PATH, из установки Claude Code или из приложения Claude (самая свежая версия). */
function findClaude() {
  try {
    const r = spawnSync('where', ['claude'], { encoding: 'utf8', windowsHide: true });
    const hit = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).find(s => /\.(exe|cmd)$/i.test(s));
    if (hit) return hit;
  } catch {}
  const home = os.homedir();
  for (const p of [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')]) {
    if (fs.existsSync(p)) return p;
  }
  // %LOCALAPPDATA%\Claude-Data\<профиль>\claude-code\<версия>\<хэш>\claude.exe
  const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  const found = [];
  const ls = d => { try { return fs.readdirSync(d); } catch { return []; } };
  for (const prof of ls(base)) {
    const cc = path.join(base, prof, 'claude-code');
    for (const ver of ls(cc)) for (const h of ls(path.join(cc, ver))) {
      const exe = path.join(cc, ver, h, 'claude.exe');
      if (fs.existsSync(exe)) found.push({ exe, ver });
    }
  }
  const num = v => v.split('.').map(n => String(Number(n) || 0).padStart(6, '0')).join('.');
  found.sort((a, b) => num(b.ver).localeCompare(num(a.ver)));
  return found.length ? found[0].exe : null;
}

/** Запуск без оболочки (кроме .cmd) и без окна; ответ — stdout или '' при ошибке. */
function runQuiet(exe, args, ms) {
  return new Promise(resolve => {
    execFile(exe, args, { encoding: 'utf8', windowsHide: true, timeout: ms, shell: /\.cmd$/i.test(exe) },
      (_e, stdout) => resolve(String(stdout || '')));
  });
}

/** «codex-cli 0.171.0-alpha.13.2» → строка для сравнения версий. */
async function versionKey(exe) {
  const v = ((await runQuiet(exe, ['--version'], 10000)).match(/(\d+)\.(\d+)\.(\d+)/) || []).slice(1);
  return v.length ? v.map(n => n.padStart(6, '0')).join('.') : null;
}

/**
 * codex.exe: из PATH, npm, приложения Codex (WindowsApps) и его папки %LOCALAPPDATA%\OpenAI\Codex\bin.
 * Там лежат и старые версии, которые уже не знают новые модели, — берём самую свежую.
 */
async function findCodex() {
  const list = [];
  const add = p => { if (p && !list.some(x => x.toLowerCase() === p.toLowerCase()) && fs.existsSync(p)) list.push(p); };
  (await runQuiet('where', ['codex'], 5000)).split(/\r?\n/).map(s => s.trim()).filter(s => /\.(exe|cmd)$/i.test(s)).forEach(add);
  add(path.join(process.env.APPDATA || '', 'npm', 'codex.cmd'));
  // приложение Codex из Microsoft Store: папку WindowsApps не просмотреть, но путь знает Get-AppxPackage
  const appx = (await runQuiet('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"], 20000)).trim();
  if (appx) add(path.join(appx, 'app', 'resources', 'codex.exe'));
  const bin = path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
  add(path.join(bin, 'codex.exe'));
  try { for (const d of fs.readdirSync(bin)) add(path.join(bin, d, 'codex.exe')); } catch {}
  let best = null;
  for (const exe of list) {
    const v = await versionKey(exe);
    if (v && (!best || v > best.v)) best = { exe, v };
  }
  return best ? best.exe : null;
}

// Пути к CLI агентов. Поиск Codex запускает несколько процессов — ищем в фоне и не чаще раза в 10 минут.
const CLI_TTL = 600000;
const cliCache = {};
const cliPending = {};
function refreshCli(engine) {
  if (!cliPending[engine]) {
    cliPending[engine] = (engine === 'codex' ? findCodex() : Promise.resolve().then(findClaude))
      .catch(() => null)
      .then(p => { cliCache[engine] = { at: Date.now(), path: p || null }; delete cliPending[engine]; return p || null; });
  }
  return cliPending[engine];
}
/** Последний известный путь сразу (для окна); устарел — обновится в фоне. */
function cachedCli(engine) {
  const c = cliCache[engine];
  if (!c || Date.now() - c.at > CLI_TTL) refreshCli(engine);
  return c ? c.path : null;
}
/** Путь к CLI агента (ждёт поиска, если пути ещё нет или он устарел; fresh — искать заново). */
async function findCli(engine, fresh = false) {
  const c = cliCache[engine];
  if (!fresh && c && Date.now() - c.at < CLI_TTL) return c.path;
  return refreshCli(engine);
}

/** CLI агента: вопрос идёт через stdin (так не ломаются кавычки и переносы строк). */
function runCli(exe, args, input, ms) {
  return new Promise(resolve => {
    fs.mkdirSync(AI_CWD, { recursive: true });
    const isCmd = /\.cmd$/i.test(exe); // npm-обёртка запускается только через оболочку
    const opts = {
      cwd: AI_CWD, windowsHide: true,
      env: { ...process.env, CGH_MONITOR: '1', ELECTRON_RUN_AS_NODE: undefined },
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    // через оболочку аргументы склеиваем сами, каждый в кавычках (в путях бывают пробелы)
    const q = a => /^[\w.,=:-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '')}"`;
    const child = isCmd ? spawn(`"${exe}" ${args.map(q).join(' ')}`, { ...opts, shell: true }) : spawn(exe, args, opts);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const t = setTimeout(() => { try { child.kill(); } catch {} }, ms);
    child.on('error', e => { clearTimeout(t); resolve({ code: -1, out, err: String(e.message || e) }); });
    child.on('close', code => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

/** Первый JSON-объект из текста ответа. */
function pickJson(text) {
  const s = String(text || '');
  for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
    for (let j = s.lastIndexOf('}'); j > i; j = s.lastIndexOf('}', j - 1)) {
      try { return JSON.parse(s.slice(i, j + 1)); } catch {}
    }
  }
  return null;
}

/** Находки из ответа ИИ → [{text, kind, url, date}]: без пустых, ссылки только http(s). */
function cleanNews(list) {
  const out = [];
  for (const n of Array.isArray(list) ? list : []) {
    // «Слух: …» в начале убираем — неподтверждённое помечает kind
    let text = cut(n && n.text, 170).replace(/^(слухи?|rumou?rs?)\s*[:—–-]\s*/i, '');
    if (!text) continue;
    text = text[0].toUpperCase() + text.slice(1);
    let url;
    try {
      const u = new URL(String(n.url || '').trim());
      if (/^https?:$/.test(u.protocol) && u.href.length <= 600) url = u.href;
    } catch {}
    out.push({ text, kind: n.kind === 'official' || n.kind === 'rumor' ? n.kind : undefined, url, date: cut(n.date, 20) || undefined });
  }
  return out;
}

const normText = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Находка одной строкой: неподтверждённое помечаем словом «Слух». */
const headline = n => (n.kind === 'rumor' && !/^слух/i.test(n.text) ? 'Слух: ' : '') + n.text;

/**
 * Задание для ИИ: следить за темой и сообщать всё новое — официальное, новости, слухи и утечки.
 * known — что уже сообщали (не повторять), prev — итог прошлой проверки.
 */
function aiPrompt(m, known, prev) {
  const day = t => new Date(t).toLocaleDateString('ru-RU');
  const today = new Date().toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' });
  return [
    'Ты — фоновый монитор в программе GameHelperAI. Человека рядом нет: не задавай вопросов, ничего не меняй',
    'и не запускай команды — только ищи в интернете.',
    'Правила про отчёт статуса и команды cgh к тебе не относятся.',
    `Сейчас: ${today}.`,
    '',
    'Тема, за которой следит пользователь:',
    m.prompt,
    '',
    'Пользователю нужно всё новое по этой теме, а не только официальное подтверждение. Вопрос вида «вышло ли X?»',
    'понимай широко: сообщай обо всём новом про X — и о самом выходе, и о том, что о нём говорят до выхода.',
    'Ищи:',
    '- официальные анонсы, релизы, заметки о выпуске;',
    '- новости и статьи в прессе;',
    '- слухи, утечки, инсайды, намёки сотрудников, находки в коде, документации и API, обсуждения в X (Twitter), Reddit и на форумах.',
    'Сделай несколько поисковых запросов разными словами, по-русски и по-английски, в том числе со словами',
    'rumor, leak, «слухи», «утечка» и с текущим месяцем и годом; открой самые свежие результаты.',
    'Слухи не нужны только в двух случаях: в теме прямо написано «только официально» или «без слухов», либо задано',
    'точное условие (цена, число, дата) — тогда сообщай лишь о том, что условие выполнилось.',
    '',
    prev ? `Итог прошлой проверки (${new Date(prev.at).toLocaleString('ru-RU')}): ${prev.text}` : 'Это первая проверка.',
    known.length
      ? 'Ты уже сообщал пользователю (повторять нельзя, даже если об этом написал другой сайт):\n' +
        known.map(k => `- ${day(k.at)} · ${k.kind === 'official' ? 'официально' : 'слух'} · ${k.text}`).join('\n') + '\n' +
        'Новое — это факт, слух или подробность, которых нет в этом списке: другая версия, дата, название, цена,\n' +
        'новое подтверждение или опровержение. Пересказ уже известного — не новое.\n' +
        `Бери только то, что появилось после прошлой проверки${prev ? ' (' + day(prev.at) + ')' : ''} или за несколько дней до неё:\n` +
        'более старое, даже если его нет в списке, уже не новость.'
      : 'Раньше ты пользователю по этой теме ничего не сообщал. Собери, что актуально прямо сейчас: до 5 самых важных\n' +
        'свежих новостей и живых слухов, каждое отдельной находкой. Устаревшее и опровергнутое не бери.',
    '',
    'Ответь одной строкой JSON, без markdown и пояснений:',
    '{"news": [{"text": "суть по-русски, до 120 символов, без слова «Слух» в начале", "kind": "official или rumor", "url": "адрес источника", "date": "ГГГГ-ММ-ДД"}], "text": "главное по-русски, до 140 символов"}',
    'news — только новое, самое важное первым, не больше 5; нового нет — пустой список.',
    'kind: official — подтверждено первоисточником (сама компания, автор, официальный сайт); rumor — всё остальное: слухи, утечки, инсайды, неподтверждённые сообщения.',
    'url — страница, которую ты открывал или видел в результатах поиска; не выдумывай адреса. date — когда это появилось; не знаешь — пустая строка.',
    'text — если новое есть: самое главное из него (неподтверждённое начинай словом «Слух:»); если нового нет: коротко, что известно сейчас.',
  ].join('\n');
}

/** Строки нового текста, которых не было в старом, — чтобы показать, что именно изменилось. */
function newLines(oldText, newText) {
  const old = new Set(String(oldText || '').split('\n').map(l => l.trim()).filter(Boolean));
  return String(newText || '').split('\n').map(l => l.trim()).filter(l => l && !old.has(l));
}

class Monitors {
  /** opts.connected() — агенты из «Подключений»: [{id, connected}] (для выбора ИИ в режиме «авто»). */
  constructor(cfg, save, opts = {}) {
    this.cfg = cfg;
    this.save = save;
    this.connected = opts.connected || (() => []);
    refreshCli('claude'); refreshCli('codex'); // заранее: форма сразу знает, какие ИИ есть
    if (!Array.isArray(cfg.monitors)) { cfg.monitors = []; save(); }
    this.timers = {};
    this.running = {};
    this.checkNow = {};
    this.windows = {};
  }

  builtins() { return this.cfg.monitors.filter(m => m.enabled !== false); }
  find(id) { return this.builtins().find(x => x.id === id); }

  /** Настройки мониторов для формы в окне. */
  publicConfigs() {
    return this.cfg.monitors.map(m => ({
      id: m.id, type: m.type, title: m.title, subtitle: m.subtitle, everyMin: m.everyMin,
      url: m.url, mode: m.mode, match: m.match, selector: m.selector, prompt: m.prompt,
      engine: m.type === 'ai' ? m.engine || 'auto' : undefined, depth: m.type === 'ai' ? depthOf(m) : undefined,
      apps: m.apps, via: m.via,
    }));
  }

  actionsFor(m, state) {
    const a = ['check', 'edit'];
    if (m.type === 'yandex-moderation') a.push('login');
    if (m.type === 'page') a.push('open');
    if (m.type === 'ai' && state === 'login') a.push('login');
    if ((m.type === 'page' || m.type === 'ai') && state === 'alert') a.push('ack');
    return a;
  }

  /** Общие поля карточки: заголовок, подписи состояний, кнопки. */
  meta(m, state) {
    return { title: m.title, subtitle: m.subtitle, builtin: true, type: m.type, everyMin: m.everyMin,
      labels: labelsFor(m), actions: this.actionsFor(m, state), url: m.type === 'page' ? m.url : undefined };
  }

  start() {
    // карточки встроенных мониторов, которых больше нет в настройках, — убрать
    const ids = new Set(this.cfg.monitors.map(m => m.id));
    for (const rec of loadAll()) if (rec.builtin && !ids.has(rec.id)) { remove(rec.id); dropData(rec.id); }
    for (const m of this.builtins()) this.boot(m);
  }

  boot(m, soon = false) {
    const rec = R.readJson(path.join(R.MON_DIR, m.id + '.json'));
    if (this.isChrome(m)) { // проверки делает расширение в Chrome — только обновить кнопки и подписи карточки
      if (rec) R.writeMonitor(m.id, this.meta(m, rec.state));
      return;
    }
    const due = !soon && rec && rec.checkedAt ? rec.checkedAt + m.everyMin * 60000 - Date.now() : 0;
    const state = rec && rec.state && rec.state !== 'checking' ? rec.state : 'wait';
    R.writeMonitor(m.id, { ...this.meta(m, state), state, text: rec && rec.text || 'Первая проверка…' });
    this.schedule(m, Math.max(soon ? 1500 : 8000, due));
  }

  schedule(m, delay) {
    clearTimeout(this.timers[m.id]);
    const nextAt = Date.now() + delay;
    R.writeMonitor(m.id, { nextAt });
    this.timers[m.id] = setTimeout(() => this.check(m.id), delay);
  }

  async check(id) {
    const m = this.find(id);
    if (!m || this.running[id] || this.isChrome(m)) return;
    this.running[id] = true;
    const before = R.readJson(path.join(R.MON_DIR, id + '.json')) || {}; // состояние до «проверяю…»
    R.writeMonitor(id, { state: 'checking' });
    let result;
    try {
      if (m.type === 'yandex-moderation') result = await this.checkYandex(m);
      else if (m.type === 'page') result = await this.checkPage(m, before);
      else if (m.type === 'ai') result = await this.checkAi(m);
      else result = { state: 'error', text: 'Неизвестный тип монитора' };
    } catch (e) {
      result = { state: 'error', text: 'Не удалось проверить: ' + (e && e.message || e) };
    }
    this.running[id] = false;
    if (!this.find(id)) return; // монитор убрали, пока шла проверка
    R.writeMonitor(id, { items: undefined, news: undefined, alertAt: undefined, ...result, ...this.meta(m, result.state), checkedAt: Date.now() });
    this.schedule(m, m.everyMin * 60000);
  }

  // ───────── страница сайта ─────────

  async pageText(m) {
    const w = new BrowserWindow({ show: false, webPreferences: { partition: PAGE_PARTITION, sandbox: true } });
    try {
      let status = 0;
      w.webContents.on('did-navigate', (_e, _url, code) => { status = code; });
      w.webContents.setAudioMuted(true);
      await withTimeout(w.loadURL(m.url).catch(() => {}), 45000, 'страница');
      if (status >= 400) throw new Error('сайт ответил HTTP ' + status);
      const sel = JSON.stringify(m.selector || '');
      const code = `(() => { const s = ${sel}; const el = s ? document.querySelector(s) : document.body;
        return el ? { text: el.innerText || '', found: true } : { text: '', found: false }; })()`;
      // страницы на JS дорисовываются после загрузки — ждём, пока текст перестанет меняться
      let last = null, res = null;
      for (let i = 0; i < 6; i++) {
        await sleep(i ? 1500 : 2500);
        res = await withTimeout(w.webContents.executeJavaScript(code, true), 15000, 'страница');
        if (last !== null && res.text === last && res.text) break;
        last = res.text;
      }
      if (!res.found) throw new Error(`на странице нет блока «${m.selector}»`);
      const text = res.text.split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
      if (!text) throw new Error('страница пустая — возможно, нужен вход (нажми «Открыть»)');
      return text;
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }

  async checkPage(m, rec = {}) {
    const text = await this.pageText(m);
    const d = loadData(m.id);
    const key = sha([m.url, m.selector || '', m.mode, m.match || ''].join('|'));
    const fresh = d.key !== key; // монитор новый или его настройки поменяли
    let out;
    if (m.mode === 'change') {
      const hash = sha(text);
      if (fresh || !d.hash) {
        out = { state: 'wait', text: 'Запомнил страницу — сообщу, когда она изменится' };
      } else if (hash !== d.hash) {
        const added = newLines(d.text, text);
        out = { state: 'alert', text: added.length ? 'Изменилось: ' + cut(added.slice(0, 3).join(' · '), 160) : 'Страница изменилась (что-то убрали)' };
      } else if (rec.state === 'alert' && !d.acked) {
        out = { state: 'alert', text: rec.text }; // ещё не нажал «Понятно»
      } else {
        out = { state: 'wait', text: 'Без изменений' };
      }
      saveData(m.id, { key, hash, text: text.slice(0, 200000), acked: out.state === 'alert' ? false : d.acked });
    } else {
      const needle = m.match.toLowerCase();
      const at = text.toLowerCase().indexOf(needle);
      const hit = m.mode === 'appear' ? at >= 0 : at < 0;
      // кусок текста вокруг находки, по границам слов
      const from = Math.max(0, at - 60), to = at + needle.length + 80;
      let ctx = at >= 0 ? text.slice(from, to) : '';
      if (from > 0) ctx = ctx.replace(/^\S*\s/, '');
      if (to < text.length) ctx = ctx.replace(/\s\S*$/, '');
      ctx = cut(ctx.replace(/\n/g, ' · '), 150);
      const acked = !fresh && hit && d.acked;
      if (!hit) out = { state: 'wait', text: m.mode === 'appear' ? `Пока нет «${cut(m.match, 50)}»` : `«${cut(m.match, 50)}» пока на месте` };
      else if (acked) out = { state: 'wait', text: (m.mode === 'appear' ? 'Уже видел: ' + ctx : `«${cut(m.match, 50)}» пропало (уже видел)`) };
      else out = { state: 'alert', text: m.mode === 'appear' ? 'Появилось: ' + ctx : `Со страницы пропало «${cut(m.match, 50)}»` };
      saveData(m.id, { key, acked: hit ? acked : false });
    }
    return out;
  }

  /** Открыть страницу монитора в окне программы — посмотреть или войти (вход сохранится для проверок). */
  openPage(id, parent) {
    const m = this.find(id);
    if (!m || m.type !== 'page') return;
    if (this.windows[id] && !this.windows[id].isDestroyed()) return this.windows[id].focus();
    const w = new BrowserWindow({
      width: 1100, height: 800, title: m.title + ' — GameHelperAI', autoHideMenuBar: true,
      parent: parent && !parent.isDestroyed() && parent.isVisible() ? parent : undefined,
      webPreferences: { partition: PAGE_PARTITION, sandbox: true },
    });
    this.windows[id] = w;
    w.loadURL(m.url);
    w.on('closed', () => { delete this.windows[id]; this.check(id); });
  }

  // ───────── вопрос ИИ (Claude Code или Codex) ─────────

  /** Какие ИИ можно спросить: установлен ли CLI и подключён ли агент в «Подключениях». */
  engines() {
    const conn = new Set((this.connected() || []).filter(a => a.connected).map(a => a.id));
    return ['claude', 'codex'].map(id => ({ id, title: ENGINE_NAME[id], found: !!cachedCli(id), connected: conn.has(id) }));
  }

  /** ИИ для монитора: выбранный в форме или (auto) подключённый и установленный. → {id, exe} | null */
  async pickEngine(m) {
    const want = m.engine && m.engine !== 'auto' ? m.engine : null;
    if (want) return { id: want, exe: (await findCli(want)) || (await findCli(want, true)) };
    const conn = new Set((this.connected() || []).filter(a => a.connected).map(a => a.id));
    const list = [];
    for (const id of ['claude', 'codex']) list.push({ id, exe: await findCli(id), connected: conn.has(id) });
    if (!list.some(e => e.exe)) for (const e of list) e.exe = await findCli(e.id, true);
    const best = list.find(e => e.exe && e.connected) || list.find(e => e.exe);
    return best ? { id: best.id, exe: best.exe } : null;
  }

  async checkAi(m) {
    const eng = await this.pickEngine(m);
    if (!eng || !eng.exe) {
      return { state: 'error', text: eng
        ? `Не нашёл ${ENGINE_NAME[eng.id]} на этом компьютере — установи его или выбери другой ИИ в настройках монитора`
        : 'Не нашёл ни Claude Code, ни Codex на этом компьютере — установи один из них' };
    }
    const name = ENGINE_NAME[eng.id];
    const d = loadData(m.id);
    const fresh = d.prompt !== m.prompt; // монитор новый или тему поменяли — прошлые находки к ней не относятся
    const known = !fresh && Array.isArray(d.known) ? d.known : [];       // всё, что уже сообщали
    const pending = !fresh && Array.isArray(d.pending) ? d.pending : []; // сообщили, но «Понятно» ещё не нажато
    const prev = !fresh && d.last ? d.last : null;
    const prompt = aiPrompt(m, known, prev);
    const r = eng.id === 'codex' ? await this.askCodex(eng.exe, m, prompt) : await this.askClaude(eng.exe, m, prompt);
    if (r.login) {
      this.loginEngine = eng;
      return { state: 'login', text: `${name} не вошёл в аккаунт — нажми «Войти» (один раз)` };
    }
    if (r.error) return { state: 'error', text: `${name} не ответил: ` + cut(r.error, 140) };
    const ans = pickJson(r.text);
    if (!ans || (!Array.isArray(ans.news) && typeof ans.text !== 'string')) {
      return { state: 'error', text: `${name} ответил не по формату: ` + cut(r.text, 120) };
    }
    // ИИ мог повторить уже сказанное слово в слово — такое отсеиваем сами
    const seen = new Set(known.map(k => normText(k.text)));
    const now = Date.now();
    const news = [];
    for (const n of cleanNews(ans.news)) {
      const key = normText(n.text);
      if (seen.has(key)) continue;
      seen.add(key);
      if (news.length < NEWS_SHOWN) news.push({ ...n, at: now });
    }
    const summary = cut(ans.text, 160);
    const data = {
      prompt: m.prompt, known, pending,
      alertText: fresh ? undefined : d.alertText, alertAt: fresh ? undefined : d.alertAt,
      last: { at: now, text: summary || (news[0] ? headline(news[0]) : 'Ничего нового'), found: news.length, engine: eng.id },
    };
    if (news.length) {
      data.known = known.concat(news).slice(-KNOWN_MAX);
      data.pending = news.concat(pending).slice(0, PENDING_MAX); // свежие сверху
      // одна находка — она и есть текст карточки; несколько — общая сводка от ИИ
      data.alertText = data.pending.length === 1 ? headline(news[0]) : summary || headline(news[0]);
      data.alertAt = now;
    }
    saveData(m.id, data);
    if (data.pending.length) {
      return { state: 'alert', text: data.alertText || headline(data.pending[0]), news: data.pending.slice(0, NEWS_SHOWN), alertAt: data.alertAt };
    }
    return { state: 'wait', text: summary || 'Пока ничего нового' };
  }

  /** claude -p только с поиском в интернете, без MCP и пользовательских правил. → {text} | {login} | {error} */
  async askClaude(exe, m, prompt) {
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--model', CLAUDE_MODEL[depthOf(m)],
      '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch', '--strict-mcp-config', '--setting-sources', 'project,local'];
    const r = await runCli(exe, args, prompt, 6 * 60000);
    const env = pickJson(r.out) || {};
    const text = String(env.result || '');
    if (/not logged in|\/login|invalid api key|authentication/i.test(text + ' ' + r.err)) return { login: true };
    if (env.is_error || r.code !== 0 && !text) return { error: text || r.err || 'код ' + r.code };
    return { text };
  }

  /**
   * codex exec --search: живой поиск в интернете, песочница только для чтения, без сохранения треда.
   * --ignore-user-config — без MCP, notify и xhigh из config.toml пользователя (вход берётся из ~/.codex).
   */
  async askCodex(exe, m, prompt) {
    fs.mkdirSync(AI_CWD, { recursive: true });
    const outFile = path.join(AI_CWD, 'codex-' + safeId(m.id) + '.txt');
    try { fs.unlinkSync(outFile); } catch {}
    const args = ['--search', 'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
      '--color', 'never', '-c', 'model_reasoning_effort=' + CODEX_EFFORT[depthOf(m)], '-o', outFile, '-'];
    const r = await runCli(exe, args, prompt, 6 * 60000);
    let text = '';
    try { text = fs.readFileSync(outFile, 'utf8').trim(); fs.unlinkSync(outFile); } catch {}
    if (text) return { text };
    const all = r.err + '\n' + r.out;
    if (/not logged in|codex login|401|unauthorized|please (log|sign) in/i.test(all)) return { login: true };
    // последняя ошибка Codex: «ERROR: {"error":{"message":"…"}}» или просто строка с ERROR
    const errs = all.split(/\r?\n/).filter(l => /\bERROR\b|^error:/i.test(l) && !/rmcp::|codex_models_manager/.test(l));
    const last = errs.pop() || '';
    const msg = (last.match(/"message"\s*:\s*"([^"]+)"/) || [])[1] || last.replace(/^.*?\bERROR\b:?\s*/i, '');
    return { error: msg || (r.code === null ? 'дольше 6 минут' : 'код ' + r.code) };
  }

  /** Окно терминала со входом в ИИ (claude auth login / codex login) — один раз, дальше проверки идут сами. */
  async loginAi(id) {
    const m = this.find(id);
    const eng = this.loginEngine && (!m || !m.engine || m.engine === 'auto' || m.engine === this.loginEngine.id)
      ? this.loginEngine : m && await this.pickEngine(m);
    if (!eng || !eng.exe) return false;
    const cmd = eng.id === 'codex' ? 'login' : 'auth login';
    spawn('cmd.exe', ['/c', `start "${ENGINE_NAME[eng.id]} login" cmd.exe /k ""${eng.exe}" ${cmd}"`],
      { detached: true, stdio: 'ignore', cwd: os.homedir(), windowsVerbatimArguments: true }).unref();
    return true;
  }

  /** «Понятно»: сработавший монитор возвращается в «ждём», пока не случится что-то новое. */
  ack(id) {
    const m = this.find(id);
    if (!m) return;
    const d = loadData(id);
    if (m.type === 'ai') { d.pending = []; d.alertText = undefined; d.alertAt = undefined; }
    else d.acked = true;
    saveData(id, d);
    const rec = R.readJson(path.join(R.MON_DIR, id + '.json')) || {};
    const seenText = /\(уже видел\)$/.test(rec.text || '') ? rec.text : (rec.text || '') + ' (уже видел)';
    // находки ИИ (rec.news) остаются на карточке до следующей проверки — чтобы дочитать и открыть источники
    R.writeMonitor(id, { state: 'wait', text: m.type === 'page' && m.mode === 'change' ? 'Без изменений (последнее изменение видел)' : seenText, ...this.meta(m, 'wait') });
  }

  // ───────── модерация Яндекс Игр ─────────

  async checkYandex(m) {
    const w = new BrowserWindow({ show: false, webPreferences: { partition: YANDEX_PARTITION, sandbox: true } });
    try {
      await withTimeout(w.loadURL(CONSOLE_URL).catch(() => {}), 45000, 'консоль');
      const url = w.webContents.getURL();
      if (/passport\.yandex|\/auth/i.test(url)) return { state: 'login', text: 'Нужно войти в Яндекс — нажми «Войти»', items: [] };
      const ids = JSON.stringify(m.apps.map(a => a.id));
      const code = `(${YA_DRAFTS})(${ids}).catch(e => ${ids}.map(id => ({ id, err: String(e) })))`;
      const res = await withTimeout(w.webContents.executeJavaScript(code, true), 60000, 'API');
      return this.evaluate(m, res);
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }

  /** Ответы API по черновикам → состояние монитора. Общая логика для окна программы и для Chrome. */
  evaluate(m, res) {
    const items = res.map(r => {
      const acc = (m.apps.find(a => a.id === r.id) || {}).account || String(r.id);
      if (r.http === 404) return { label: acc, state: 'error', text: 'нет ни в одной организации' };
      if (r.http) return { label: acc, state: r.http === 401 || r.http === 403 ? 'login' : 'error', text: 'HTTP ' + r.http };
      if (r.err) return { label: acc, state: 'error', text: 'ошибка' };
      if (typeof r.enabled === 'boolean') { // новая консоль: причину она пишет сама
        if (r.enabled) return { label: acc, state: 'ok', text: 'можно отправлять' };
        const why = String(r.reason || r.status || 'отправка недоступна').trim().replace(/\.$/, '');
        return { label: acc, state: 'wait', text: why.charAt(0).toLowerCase() + why.slice(1) };
      }
      if (!r.block && r.contracts === true) return { label: acc, state: 'ok', text: 'можно отправлять' };
      return { label: acc, state: 'wait', text: r.block ? reasonText(r.block) : 'договор не подписан', reason: r.block };
    });
    const ok = items.filter(i => i.state === 'ok');
    if (ok.length) return { state: 'ok', text: `Можно отправлять на модерацию: ${ok.map(i => i.label).join(', ')}`, items };
    if (items.length && items.every(i => i.state === 'login')) return { state: 'login', text: 'Сессия Яндекса истекла — нажми «Войти»', items };
    const waits = items.filter(i => i.state === 'wait');
    if (waits.length) {
      const reasons = [...new Set(waits.map(i => i.text))].join(', ');
      return { state: 'wait', text: `Ещё недоступна — ${reasons}`, items };
    }
    return { state: 'error', text: 'Не удалось получить статус черновиков', items };
  }

  // ───────── проверка через расширение в Chrome пользователя ─────────

  isChrome(m) { return m.type === 'yandex-moderation' && m.via === 'chrome'; }

  /** Задачи для расширения: какие мониторы пора проверить прямо сейчас. */
  chromeTasks() {
    const now = Date.now();
    const out = [];
    for (const m of this.builtins()) {
      if (m.type !== 'yandex-moderation') continue;
      const rec = R.readJson(path.join(R.MON_DIR, m.id + '.json')) || {};
      const last = m.via === 'chrome' ? (m.chromeCheckedAt || 0) : 0; // первое подключение — проверить сразу
      if (this.checkNow[m.id] || now - last >= m.everyMin * 60000 || rec.state === 'paused' ||
          (rec.state === 'login' && now - last >= 60000)) {
        out.push({ id: m.id, type: m.type, apps: m.apps.map(a => a.id) });
      }
    }
    return out;
  }

  applyChromeResult(body) {
    const m = this.builtins().find(x => x.id === body.id);
    if (!m || m.type !== 'yandex-moderation' || !Array.isArray(body.results)) throw new Error('bad result');
    const switched = m.via !== 'chrome';
    m.via = 'chrome';
    m.chromeCheckedAt = Date.now();
    this.checkNow[m.id] = false;
    clearTimeout(this.timers[m.id]); // окно программы больше не нужно
    this.save();
    let result = this.evaluate(m, body.results);
    if (result.state === 'login') result = { ...result, text: 'В Chrome нет входа в Яндекс — нажми «Войти в Chrome»' };
    R.writeMonitor(m.id, {
      ...result, ...this.meta(m, result.state), checkedAt: Date.now(), nextAt: Date.now() + m.everyMin * 60000, via: 'chrome',
    });
    return switched;
  }

  /** Если Chrome давно не выходил на связь — показать это, а не старый статус. */
  checkChromeAlive(bridgeSeenAt) {
    for (const m of this.builtins()) {
      if (!this.isChrome(m)) continue;
      const rec = R.readJson(path.join(R.MON_DIR, m.id + '.json')) || {};
      const silentMin = (Date.now() - Math.max(bridgeSeenAt || 0, m.chromeCheckedAt || 0)) / 60000;
      if (silentMin > 5 && rec.state !== 'paused') {
        R.writeMonitor(m.id, { state: 'paused', text: 'Chrome закрыт или расширение выключено — проверка на паузе', nextAt: null });
      }
    }
  }

  requestCheck(id) {
    const m = this.find(id);
    if (!m) return;
    if (this.isChrome(m)) {
      this.checkNow[id] = true;
      R.writeMonitor(id, { state: 'checking' });
    } else {
      this.check(id);
    }
  }

  login(id, parent) {
    const m = this.find(id);
    if (!m) return;
    if (m.type === 'ai') return this.loginAi(id);
    if (m.type === 'page') return this.openPage(id, parent);
    const w = new BrowserWindow({
      width: 520, height: 760, title: 'Вход в Яндекс — GameHelperAI', autoHideMenuBar: true,
      parent: parent && !parent.isDestroyed() && parent.isVisible() ? parent : undefined,
      webPreferences: { partition: YANDEX_PARTITION, sandbox: true },
    });
    w.loadURL(LOGIN_URL);
    const onNav = (_e, url) => {
      if (/^https:\/\/games\.yandex\.ru\/console/i.test(url)) setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 1500);
    };
    w.webContents.on('did-navigate', onNav);
    w.webContents.on('did-navigate-in-page', onNav);
    w.on('closed', () => this.check(id));
  }

  /** Добавить или изменить монитор из формы. Возвращает сохранённую запись. */
  upsert(input) {
    const i = this.cfg.monitors.findIndex(x => x.id === input.id);
    const prev = i >= 0 ? this.cfg.monitors[i] : null;
    const m = normalize(input, prev);
    if (prev && prev.type !== m.type) { dropData(m.id); remove(m.id); }
    if (i >= 0) this.cfg.monitors[i] = m; else this.cfg.monitors.push(m);
    this.save();
    clearTimeout(this.timers[m.id]);
    if (this.isChrome(m)) {
      this.checkNow[m.id] = true;
      R.writeMonitor(m.id, { ...this.meta(m, 'checking'), state: 'checking', text: 'Chrome проверит в течение минуты', items: undefined });
    } else {
      R.writeMonitor(m.id, { ...this.meta(m, 'wait'), state: 'wait', text: 'Первая проверка…', items: undefined, news: undefined, alertAt: undefined, checkedAt: undefined });
      this.boot(m, true);
    }
    return m;
  }

  removeMonitor(id) {
    const i = this.cfg.monitors.findIndex(x => x.id === id);
    if (i >= 0) { this.cfg.monitors.splice(i, 1); this.save(); }
    clearTimeout(this.timers[id]);
    dropData(id);
    remove(id);
  }
}

module.exports = { Monitors, loadAll, normalize, parseApps, findClaude, findCodex, findCli, cachedCli, pickJson, newLines, cleanNews, aiPrompt };
