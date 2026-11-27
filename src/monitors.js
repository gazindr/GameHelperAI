'use strict';
// Закреплённые мониторы: периодические проверки, которые делает сама программа (без чата Claude),
// плюс внешние мониторы, которые пишет команда `cgh.js monitor ...`.
//
// Типы (cfg.monitors[i].type):
//   page              — страница сайта: «изменилась» / «появился текст» / «пропал текст»
//   ai                — вопрос Claude (claude -p с поиском в интернете), например «вышла ли новая версия ChatGPT»
//   yandex-moderation — можно ли отправить черновики Яндекс Игр на модерацию
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { BrowserWindow } = require('electron');
const R = require('../reporter/cgh');

const YANDEX_PARTITION = 'persist:yandex';
const PAGE_PARTITION = 'persist:monitors';
const CONSOLE_URL = 'https://games.yandex.ru/console/';
const LOGIN_URL = 'https://passport.yandex.ru/auth?retpath=' + encodeURIComponent(CONSOLE_URL);
const DATA_DIR = path.join(R.ROOT, 'monitor-data'); // прошлый текст страницы, прошлый ответ Claude
const AI_CWD = path.join(R.ROOT, 'monitor-ai');     // пустая папка: без правил проектов

const TYPES = ['page', 'ai', 'yandex-moderation'];
const MIN_EVERY = { page: 5, ai: 30, 'yandex-moderation': 10 };
const DEFAULT_EVERY = { page: 60, ai: 360, 'yandex-moderation': 30 };
const LABELS = {
  change: { wait: 'Без изменений', alert: 'Изменилось' },
  appear: { wait: 'Ждём', alert: 'Появилось' },
  disappear: { wait: 'Ждём', alert: 'Пропало' },
  ai: { wait: 'Ждём', alert: 'Сработало' },
};
const labelsFor = m => m.type === 'ai' ? LABELS.ai : m.type === 'page' ? LABELS[m.mode] || LABELS.change : undefined;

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

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ': нет ответа')), ms))]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────── проверка настроек из формы ─────────

/** Из адреса или строки «658412 подпись» — {id, account}. */
function parseApps(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n|;/)) {
    const l = line.trim();
    if (!l) continue;
    const tokens = l.split(/\s+/);
    const k = tokens.findIndex(t => /application\/\d+/.test(t) || /^\d{3,}$/.test(t));
    if (k < 0) throw new Error(`Не понял строку «${cut(l, 40)}»: нужен номер черновика или ссылка на него`);
    const id = Number((tokens[k].match(/application\/(\d+)/) || [])[1] || tokens[k]);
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
    m.model = ['haiku', 'sonnet', 'opus'].includes(input.model) ? input.model : 'sonnet';
    if (!m.title) m.title = cut(m.prompt, 40);
  } else {
    m.apps = parseApps(input.apps);
    if (!m.title) m.title = 'Модерация · Яндекс Игры';
    if (prev && prev.via) m.via = prev.via;
  }
  return m;
}

// ───────── Claude для монитора «Спросить Claude» ─────────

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

/** claude -p: вопрос идёт через stdin (так не ломаются кавычки и переносы строк). */
function runClaude(exe, args, input, ms) {
  return new Promise(resolve => {
    fs.mkdirSync(AI_CWD, { recursive: true });
    const isCmd = /\.cmd$/i.test(exe); // npm-обёртка запускается только через оболочку
    const opts = {
      cwd: AI_CWD, windowsHide: true,
      env: { ...process.env, CGH_MONITOR: '1', ELECTRON_RUN_AS_NODE: undefined },
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    // аргументы — только наши слова без пробелов (модель из списка), поэтому склеивать их безопасно
    const child = isCmd ? spawn(`"${exe}" ${args.join(' ')}`, { ...opts, shell: true }) : spawn(exe, args, opts);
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

/** Строки нового текста, которых не было в старом, — чтобы показать, что именно изменилось. */
function newLines(oldText, newText) {
  const old = new Set(String(oldText || '').split('\n').map(l => l.trim()).filter(Boolean));
  return String(newText || '').split('\n').map(l => l.trim()).filter(l => l && !old.has(l));
}

class Monitors {
  constructor(cfg, save) {
    this.cfg = cfg;
    this.save = save;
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
      url: m.url, mode: m.mode, match: m.match, selector: m.selector, prompt: m.prompt, model: m.model,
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
    R.writeMonitor(id, { items: undefined, ...result, ...this.meta(m, result.state), checkedAt: Date.now() });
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

  // ───────── вопрос Claude ─────────

  async checkAi(m) {
    const exe = findClaude();
    if (!exe) return { state: 'error', text: 'Не нашёл Claude Code на этом компьютере — установи Claude Code (claude.ai/download)' };
    const d = loadData(m.id);
    const fresh = d.prompt !== m.prompt;
    const prev = !fresh && d.last ? d.last : null;
    const today = new Date().toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' });
    const prompt = [
      'Ты — фоновый монитор в программе GameHelperAI. Человека рядом нет: не задавай вопросов, ничего не меняй,',
      'только найди ответ (пользуйся WebSearch и WebFetch, проверяй свежие официальные источники).',
      'Правила про отчёт статуса и команды cgh к тебе не относятся.',
      `Сейчас: ${today}.`,
      '',
      'Что проверить:',
      m.prompt,
      '',
      prev
        ? `Прошлая проверка (${new Date(prev.at).toLocaleString('ru-RU')}): ${prev.alert ? 'сработало' : 'не сработало'} — ${prev.text}` +
          (prev.value ? `. Ключ: ${prev.value}` : '') + (d.ackedValue ? `. Пользователь уже видел: ${d.ackedValue}` : '')
        : 'Это первая проверка.',
      '',
      'Ответь одной строкой JSON, без markdown и пояснений:',
      '{"alert": true или false, "text": "главное по-русски, до 140 символов", "value": "короткий ключ найденного, например номер версии"}',
      'alert=true — только если сработало условие из задачи. Если условие не задано — когда появилось что-то новое по сравнению с прошлой проверкой.',
    ].join('\n');
    const args = ['-p', '--output-format', 'json', '--no-session-persistence', '--model', m.model || 'sonnet',
      '--tools', 'WebSearch,WebFetch', '--allowedTools', 'WebSearch,WebFetch', '--strict-mcp-config', '--setting-sources', 'project,local'];
    const r = await runClaude(exe, args, prompt, 6 * 60000);
    const env = pickJson(r.out) || {};
    const resText = String(env.result || '');
    if (/not logged in|\/login|invalid api key|authentication/i.test(resText + ' ' + r.err)) {
      this.claudeExe = exe;
      return { state: 'login', text: 'Claude Code не вошёл в аккаунт — нажми «Войти» (один раз)' };
    }
    if (env.is_error || r.code !== 0 && !resText) {
      return { state: 'error', text: 'Claude не ответил: ' + cut(resText || r.err || 'код ' + r.code, 140) };
    }
    const ans = pickJson(resText);
    if (!ans || typeof ans.alert !== 'boolean') return { state: 'error', text: 'Claude ответил не по формату: ' + cut(resText, 120) };
    const value = cut(ans.value, 80);
    const text = cut(ans.text, 160) || (ans.alert ? 'Сработало' : 'Пока ничего нового');
    const seen = ans.alert && value && d.ackedValue === value && !fresh;
    saveData(m.id, { prompt: m.prompt, ackedValue: fresh ? undefined : d.ackedValue, last: { at: Date.now(), alert: ans.alert, text, value } });
    if (seen) return { state: 'wait', text: text + ' (уже видел)' };
    return { state: ans.alert ? 'alert' : 'wait', text };
  }

  /** Окно терминала с `claude auth login` — вход один раз, дальше проверки идут сами. */
  loginClaude(id) {
    const exe = this.claudeExe || findClaude();
    if (!exe) return false;
    spawn('cmd.exe', ['/c', `start "Claude Code login" cmd.exe /k ""${exe}" auth login"`],
      { detached: true, stdio: 'ignore', cwd: os.homedir(), windowsVerbatimArguments: true }).unref();
    return true;
  }

  /** «Понятно»: сработавший монитор возвращается в «ждём», пока не случится что-то новое. */
  ack(id) {
    const m = this.find(id);
    if (!m) return;
    const d = loadData(id);
    if (m.type === 'ai') d.ackedValue = d.last && d.last.value || '(любое)';
    else d.acked = true;
    saveData(id, d);
    const rec = R.readJson(path.join(R.MON_DIR, id + '.json')) || {};
    R.writeMonitor(id, { state: 'wait', text: m.type === 'page' && m.mode === 'change' ? 'Без изменений (последнее изменение видел)' : (rec.text || '') + ' (уже видел)', ...this.meta(m, 'wait') });
  }

  // ───────── модерация Яндекс Игр ─────────

  async checkYandex(m) {
    const w = new BrowserWindow({ show: false, webPreferences: { partition: YANDEX_PARTITION, sandbox: true } });
    try {
      await withTimeout(w.loadURL(CONSOLE_URL).catch(() => {}), 45000, 'консоль');
      const url = w.webContents.getURL();
      if (/passport\.yandex|\/auth/i.test(url)) return { state: 'login', text: 'Нужно войти в Яндекс — нажми «Войти»', items: [] };
      const ids = JSON.stringify(m.apps.map(a => a.id));
      const code = `(async () => { const out = []; for (const id of ${ids}) { try {
          const r = await fetch('/console/api/application/' + id, { credentials: 'include' });
          if (!r.ok) { out.push({ id, http: r.status }); continue; }
          const a = (await r.json()).data || {};
          out.push({ id, block: a.moderation_submission_block_reason == null ? null : String(a.moderation_submission_block_reason),
                     contracts: a.can_send_to_moderation_by_contracts });
        } catch (e) { out.push({ id, err: String(e) }); } } return out; })()`;
      const res = await withTimeout(w.webContents.executeJavaScript(code, true), 30000, 'API');
      return this.evaluate(m, res);
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }

  /** Ответы API по черновикам → состояние монитора. Общая логика для окна программы и для Chrome. */
  evaluate(m, res) {
    const items = res.map(r => {
      const acc = (m.apps.find(a => a.id === r.id) || {}).account || String(r.id);
      if (r.http) return { label: acc, state: r.http === 401 || r.http === 403 ? 'login' : 'error', text: 'HTTP ' + r.http };
      if (r.err) return { label: acc, state: 'error', text: 'ошибка' };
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
    if (m.type === 'ai') return this.loginClaude(id);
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
      R.writeMonitor(m.id, { ...this.meta(m, 'wait'), state: 'wait', text: 'Первая проверка…', items: undefined, checkedAt: undefined });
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

module.exports = { Monitors, loadAll, normalize, parseApps, findClaude, pickJson, newLines };
