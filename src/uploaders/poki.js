'use strict';
/*
 * Poki: загрузка билда как новой версии игры в Poki for Developers — без активации
 * (это и есть «черновик»: версия появляется в списке версий, на игроков не выходит).
 *
 * Тот же API, что у официальной утилиты @poki/cli (`poki versions upload`):
 *   POST https://devs-api.poki.io/games/<game>/versions  (multipart: file=build.zip, label)
 *   GET  https://devs-api.poki.io/versions/<id>           — ждём state = done | error
 *
 * Вход — как `poki auth login`: открываем https://app.poki.dev/signin/?cli=http://localhost:<порт>,
 * кабинет перенаправляет на наш локальный адрес с exchange_token, меняем его на OAuth-токены
 * (auth.poki.io/auth/exchange). Страница входа всегда просит нажать «Sign in with …» — это
 * делает пользователь, один раз на аккаунт: в профиле Chrome аккаунта, а без профиля — в окне
 * программы. Дальше вход живёт сам (refresh-токен долгий). Вход в кабинет app.poki.dev хранится
 * в localStorage, а не в cookies, поэтому «перенос входа из Chrome» для Poki не годится.
 * Токены хранятся зашифрованными (src/secrets), по одному набору на аккаунт.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const { BrowserWindow } = require('electron');
const secrets = require('../secrets');

const API = 'https://devs-api.poki.io';
const AUTH = 'https://auth.poki.io';
const SIGNIN = 'https://app.poki.dev/signin/';
const UA = 'gamehelperai (poki-cli compatible)';
const USER_MS = 15 * 60 * 1000;     // сколько ждём, пока пользователь войдёт (в Chrome или окне программы)
const PROCESS_MS = 15 * 60 * 1000;  // сколько ждём обработки версии на стороне Poki

const sleep = ms => new Promise(r => setTimeout(r, ms));
const secretName = a => 'poki-' + a.id;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/g, '');

// ───────── токены ─────────
function jwtExp(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')).exp * 1000 || 0; } catch { return 0; }
}

async function postAuth(p, body) {
  const r = await fetch(AUTH + p, {
    method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(30000),
  });
  if (r.status !== 200) { const e = new Error(`Poki: вход не удался (HTTP ${r.status})`); e.status = r.status; throw e; }
  const j = await r.json();
  if (!j || typeof j.access_token !== 'string') throw new Error('Poki: сервер входа вернул непонятный ответ');
  return { access_token: j.access_token, refresh_token: j.refresh_token, access_type: 'Bearer' };
}

/** Локальный адрес, на который кабинет Poki вернёт exchange_token. */
function callbackServer() {
  return new Promise((resolve, reject) => {
    let done, fail;
    const got = new Promise((a, b) => { done = a; fail = b; });
    got.catch(() => {});
    const handler = (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.writeHead(200); res.end(); return;
      }
      const u = new URL(req.url, 'http://localhost');
      const token = u.searchParams.get('exchange_token');
      if (!token) { res.writeHead(404); res.end(); return; }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.writeHead(200);
      res.end('<meta charset="utf-8"><body style="font:16px system-ui;padding:40px">GameHelperAI: вход в Poki получен, это окно можно закрыть.</body>');
      done(token);
    };
    const s4 = http.createServer(handler), s6 = http.createServer(handler);
    const close = () => { for (const s of [s4, s6]) { try { s.close(); s.closeAllConnections(); } catch {} } };
    s4.on('error', reject);
    s4.listen(0, '127.0.0.1', () => {
      const port = s4.address().port;
      s6.on('error', () => {}); // без IPv6 работает и один IPv4
      s6.listen(port, '::1', () => {});
      resolve({ port, token: got, close, fail });
    });
  });
}

const within = (p, ms) => Promise.race([p, sleep(ms).then(() => null)]);

/** Окно входа в программе — для аккаунта без профиля Chrome. */
function loginWindow(url, a) {
  const w = new BrowserWindow({
    width: 1000, height: 780, title: `Вход: Poki · ${a.name} — GameHelperAI`, autoHideMenuBar: true,
    webPreferences: { partition: a.partition, sandbox: true },
  });
  w.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36');
  w.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: a.partition, sandbox: true } } }));
  w.loadURL(url).catch(() => {});
  return () => { if (!w.isDestroyed()) w.destroy(); };
}

const pending = new Map(); // accId → Promise: один вход на аккаунт за раз

/** Вход пользователя (один раз на аккаунт). waiting(text) — что попросить у пользователя. */
function signIn(conf, platforms, waiting) {
  const a = conf.account;
  if (pending.has(a.id)) return pending.get(a.id);
  const p = (async () => {
    const cb = await callbackServer();
    let close = () => {};
    try {
      const url = SIGNIN + '?cli=' + encodeURIComponent('http://localhost:' + cb.port);
      let where;
      if (a.profile && platforms.openInChrome) {
        where = `в Chrome (профиль «${platforms.profileTitle(a.profile)}»)`;
        platforms.openInChrome([url], a.profile);
      } else {
        where = 'в окне программы';
        close = loginWindow(url, a);
      }
      waiting(`Войди в Poki ${where} — аккаунт ${a.name}: нажми «Sign in with …» на открывшейся странице`);
      const token = await within(cb.token, USER_MS);
      if (!token) throw new Error(`Poki: вход не подтверждён за 15 минут (аккаунт ${a.name}). Нажми «Войти» у Poki в «Площадках» и повтори загрузку`);
      const creds = await postAuth('/auth/exchange', { exchange_token: token });
      secrets.write(secretName(a), creds);
      return creds;
    } finally {
      close();
      cb.close();
    }
  })();
  pending.set(a.id, p);
  p.finally(() => pending.delete(a.id)).catch(() => {});
  return p;
}

/** Состояние входа без сети: есть ли сохранённый вход. */
function loginState(a) {
  const c = secrets.read(secretName(a));
  if (c && (c.refresh_token || jwtExp(c.access_token) > Date.now())) return { state: 'ok', text: 'Вход для загрузки есть' };
  return { state: 'login', text: 'Нажми «Войти»: один раз войди в Poki — дальше билды грузятся сами' };
}

async function getCreds(conf, platforms, ui, { force = false } = {}) {
  const a = conf.account;
  let creds = secrets.read(secretName(a));
  // force — API отказал (401): access-токен не годится, пробуем обновить его
  if (!force && creds && jwtExp(creds.access_token) > Date.now() + 10 * 60 * 1000) return creds;
  if (creds && creds.refresh_token) {
    try {
      const fresh = await postAuth('/auth/refresh', { refresh_token: creds.refresh_token });
      creds = { ...creds, ...fresh, refresh_token: fresh.refresh_token || creds.refresh_token };
      secrets.write(secretName(a), creds);
      return creds;
    } catch (e) {
      if (!(e.status >= 400 && e.status < 500)) throw e; // сеть — не повод забывать вход
    }
  }
  secrets.remove(secretName(a));
  const signed = await signIn(conf, platforms, text => { ui.progress(text); ui.ask(text); });
  ui.resume();
  return signed;
}

// ───────── API ─────────
async function api(creds, method, p, { body, timeout = 60000 } = {}) {
  const r = await fetch(API + p, {
    method,
    headers: { accept: 'application/vnd.api+json', authorization: 'Bearer ' + creds.access_token, 'user-agent': UA },
    body, redirect: 'manual', signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (r.status < 200 || r.status >= 300) {
    const detail = json && Array.isArray(json.errors) && json.errors[0]
      ? (json.errors[0].detail || json.errors[0].title || json.errors[0].code) : (json && (json.error || json.message)) || text.slice(0, 200);
    const e = new Error(`Poki API ${method} ${p}: HTTP ${r.status}${detail ? ' — ' + detail : ''}`);
    e.status = r.status;
    throw e;
  }
  return json;
}

/** JSON:API ресурс или простой объект → плоский объект с id. */
const flat = d => (d && d.attributes ? { id: d.id, type: d.type, ...d.attributes } : d || {});

async function listGames(creds) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const j = await api(creds, 'GET', `/games?page%5Bnumber%5D=${page}&page%5Bsize%5D=100`);
    const list = (j && Array.isArray(j.data) ? j.data : []).map(flat);
    out.push(...list);
    const more = j && j.meta && (j.meta.has_next || (j.meta.total_pages && page < j.meta.total_pages));
    if (!more || !list.length) break;
  }
  return out.filter(g => !g.archived);
}

/** --game: id или ссылка на игру в кабинете. */
function parseGame(s) {
  s = String(s || '').trim();
  if (!s) return '';
  const uuid = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuid) return uuid[0];
  if (/^https?:/i.test(s)) {
    const seg = new URL(s).pathname.split('/').filter(Boolean);
    const i = seg.findIndex(x => /^games?$/i.test(x));
    if (i >= 0 && seg[i + 1]) return seg[i + 1];
    throw new Error('Не понял, какая игра в ссылке ' + s + ' — укажи --game <id игры в Poki>');
  }
  return s;
}

const projectName = job => path.basename(String(job.cwd || job.projectKey || '').replace(/[\\/]+$/, ''));

/** Похожесть строк 0…1 (по расстоянию Левенштейна). */
function similarity(a, b) {
  if (!a || !b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}

/** Какая игра Poki: --game → запомненная для проекта → по названию проекта. */
async function resolveGame(job, conf, creds, platforms) {
  const a = conf.account;
  const key = String(job.projectKey || job.cwd || '').toLowerCase();
  a.games = a.games || {};
  const remember = id => { if (key && a.games[key] !== id) { a.games[key] = id; platforms.save(); } };
  const known = parseGame(job.game) || (key && a.games[key]);
  if (known) {
    // заодно проверяем, что игра есть в этом аккаунте, — до загрузки, а не после
    let g;
    try { g = flat((await api(creds, 'GET', `/games/${encodeURIComponent(known)}`)).data); } catch (e) {
      if (e.status === 404 || e.status === 403) throw new Error(`В Poki (аккаунт ${a.name}) нет игры ${known}`);
      throw e;
    }
    if (parseGame(job.game)) remember(known);
    return { id: known, title: g.title };
  }
  const games = await listGames(creds);
  const want = norm(projectName(job));
  let hits = want ? games.filter(g => norm(g.title) === want) : [];
  if (!hits.length && want) {
    // «BakeBillionBread» ↔ «Bake Millions Breads»: берём самое похожее название, если оно явно лучше остальных
    const scored = games.map(g => ({ g, s: similarity(want, norm(g.title)) })).sort((x, y) => y.s - x.s);
    if (scored[0] && scored[0].s >= 0.7 && (!scored[1] || scored[0].s - scored[1].s >= 0.15)) hits = [scored[0].g];
  }
  if (hits.length === 1) {
    remember(hits[0].id);
    return hits[0];
  }
  const list = games.slice(0, 15).map(g => `${g.title} — ${g.id}`).join('; ');
  throw new Error(`Не нашёл игру «${projectName(job)}» в Poki (аккаунт ${a.name}). Укажи --game <id>. Игры аккаунта: ${list || 'нет'}`);
}

// ───────── билд ─────────
/** Имена файлов в zip (центральный каталог), без распаковки. */
function zipEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 66000);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('файл не похож на zip');
    let cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
    if (cdOff === 0xffffffff) throw new Error('zip64 не поддерживается');
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const names = [];
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50;) {
      const n = cd.readUInt16LE(p + 28), x = cd.readUInt16LE(p + 30), c = cd.readUInt16LE(p + 32);
      names.push(cd.slice(p + 46, p + 46 + n).toString('utf8').replace(/\\/g, '/'));
      p += 46 + n + x + c;
    }
    return names;
  } finally { fs.closeSync(fd); }
}

function zipDir(dir) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cgh-poki-')), 'build.zip');
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const items = fs.readdirSync(dir);
  return new Promise((resolve, reject) => {
    execFile(tar, ['-a', '-c', '-f', out, '-C', dir, ...items], { windowsHide: true, timeout: 10 * 60 * 1000 }, err => {
      if (err) reject(new Error('Не получилось упаковать папку билда в zip: ' + err.message));
      else resolve(out);
    });
  });
}

async function prepareBuild(build) {
  const st = fs.statSync(build);
  let zip = build, temp = null;
  if (st.isDirectory()) {
    if (!fs.existsSync(path.join(build, 'index.html'))) throw new Error('В папке билда нет index.html: ' + build);
    zip = temp = await zipDir(build);
  } else if (!/\.zip$/i.test(build)) {
    throw new Error('Билд для Poki — zip-архив или папка с index.html');
  }
  let names;
  try { names = zipEntries(zip); } catch (e) { throw new Error('Не читается архив билда: ' + e.message); }
  if (!names.includes('index.html')) {
    const nested = names.find(n => /(^|\/)index\.html$/i.test(n));
    throw new Error('В корне архива нет index.html' + (nested ? ` (есть ${nested} — упакуй содержимое папки, а не саму папку)` : ''));
  }
  return { zip, temp, bytes: fs.statSync(zip).size };
}

// ───────── загрузка ─────────
async function upload({ job, conf, platforms, progress, ask = () => {}, resume = () => {} }) {
  const build = await prepareBuild(job.build);
  const ui = { progress, ask, resume };
  try {
    let creds = await getCreds(conf, platforms, ui);
    let game;
    try {
      game = await resolveGame(job, conf, creds, platforms);
    } catch (e) {
      if (e.status !== 401) throw e;
      creds = await getCreds(conf, platforms, ui, { force: true });
      game = await resolveGame(job, conf, creds, platforms);
    }
    const label = path.basename(job.build).replace(/\.zip$/i, '').slice(0, 200);
    if (job.dryRun) return { dryRun: true, game: `${game.title || ''} (${game.id})`.trim(), version: label };
    progress(`Загружаю ${label} в Poki (${(build.bytes / 1048576).toFixed(1)} МБ)`);
    const send = async () => {
      const form = new FormData();
      form.append('file', await fs.openAsBlob(build.zip, { type: 'application/zip' }), 'build.zip');
      form.append('label', label);
      return api(creds, 'POST', `/games/${encodeURIComponent(game.id)}/versions`, { body: form, timeout: 15 * 60 * 1000 });
    };
    let created;
    try {
      created = await send();
    } catch (e) {
      // 401 до приёма файла — версия не создана, можно повторить с новым входом
      if (e.status !== 401) throw e;
      creds = await getCreds(conf, platforms, ui, { force: true });
      created = await send();
    }
    const v = flat(created && created.data ? created.data : created);
    if (!v.id) throw new Error('Poki принял файл, но не вернул номер версии — проверь список версий в кабинете, повторно не загружай');
    const preview = `https://poki.com/en/preview/${game.id}/${v.id}`;

    // ждём обработку (распаковка, проверки), как `poki versions upload --wait`
    const until = Date.now() + PROCESS_MS;
    let state = v.state || 'created', last = '';
    while (state !== 'done' && state !== 'error' && Date.now() < until) {
      await sleep(5000);
      try {
        const j = await api(creds, 'GET', `/versions/${encodeURIComponent(v.id)}`);
        const d = flat(j && j.data ? j.data : j);
        state = d.state || state;
        const pct = d.progress != null ? ` ${Math.round(Number(d.progress) <= 1 ? d.progress * 100 : d.progress)}%` : '';
        if (state + pct !== last) { last = state + pct; progress(`Poki обрабатывает версию: ${state}${pct}`); }
      } catch (e) {
        if (e.status === 401) creds = await getCreds(conf, platforms, ui);
      }
    }
    if (state === 'error') throw new Error(`Poki принял билд (версия ${label}), но обработка закончилась ошибкой — посмотри версию в кабинете: ${preview}`);
    return { url: preview, version: label + (state === 'done' ? '' : ` (Poki ещё обрабатывает: ${state})`), game: game.title || game.id };
  } finally {
    if (build.temp) fs.rm(path.dirname(build.temp), { recursive: true, force: true }, () => {});
  }
}

module.exports = { modes: ['app', 'chrome'], ownLogin: true, signIn, loginState, upload, _test: { zipEntries, parseGame, jwtExp, norm, similarity } };
