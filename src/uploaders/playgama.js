'use strict';
/*
 * Playgama: загрузка билда в черновик игры (форма в кабинете) через официальный MCP-сервер
 * кабинета разработчика — https://developer.playgama.com/api/mcp (Streamable HTTP, OAuth 2.1).
 * Описание инструментов: https://github.com/Playgama/developer-cabinet-mcp
 *
 * Программа — MCP-клиент:
 *   start_archive_upload → PUT zip на uploadUrl → confirm_archive_upload → get_archive_status
 * Архив попадает в форму игры (черновик) и проверяется кабинетом (Bridge SDK и т.п.).
 * Ничего не публикуется: ни песочница (publish_sandbox — публичная ссылка без модерации),
 * ни обновление живой игры (send_playgama_catalog_update — без модерации всем игрокам),
 * ни отправка на модерацию (её MCP и не умеет — это делает пользователь в кабинете).
 * Рецепт может вызвать только инструменты из ALLOWED — остальные отклоняются ещё до сети.
 *
 * Вход — как у Claude Code / Cursor: динамическая регистрация клиента (DCR), PKCE S256,
 * scope mcp, ответ на локальный адрес http://127.0.0.1:<порт>/callback. Страницу согласия
 * («разрешить агенту») пользователь подтверждает сам, один раз на аккаунт — в профиле Chrome
 * аккаунта или в окне программы. Дальше вход живёт на refresh-токене. Токены и client_id —
 * только в src/secrets (зашифровано), по набору на аккаунт.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { BrowserWindow } = require('electron');
const secrets = require('../secrets');
const zip = require('./zip');

const BASE = 'https://developer.playgama.com';
const MCP = BASE + '/api/mcp';
const AUTHORIZE = BASE + '/api/oauth/authorize';
const TOKEN = BASE + '/api/oauth/token';
const REGISTER = BASE + '/api/oauth/register';
const PROTOCOL = '2025-06-18';
const UA = 'GameHelperAI (MCP client)';
const USER_MS = 15 * 60 * 1000;     // сколько ждём, пока пользователь разрешит доступ
const CHECK_MS = 20 * 60 * 1000;    // сколько ждём распаковки и проверки архива
const MAX_BYTES = 300 * 1024 * 1024;

// Только эти инструменты MCP: чтение и загрузка архива в форму. Публикаций здесь нет и не будет.
const ALLOWED = new Set([
  'list_applications', 'get_application',
  'start_archive_upload', 'confirm_archive_upload', 'get_archive_status', 'get_archive_qa_tool_link',
]);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const within = (p, ms) => Promise.race([p, sleep(ms).then(() => null)]);
const secretName = a => 'playgama-' + a.id;
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/g, '');
const b64url = buf => Buffer.from(buf).toString('base64url');

// ───────── OAuth ─────────
async function postForm(url, params) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': UA },
    body: new URLSearchParams(params).toString(), redirect: 'manual', signal: AbortSignal.timeout(30000),
  });
  let j = null;
  try { j = await r.json(); } catch {}
  if (r.status !== 200 || !j || typeof j.access_token !== 'string') {
    const e = new Error(`Playgama: вход не удался (HTTP ${r.status}${j && j.error ? ', ' + j.error : ''})`);
    e.status = r.status; e.oauth = j && j.error;
    throw e;
  }
  return j;
}

const tokenSet = (j, prev = {}) => ({
  client_id: prev.client_id,
  access_token: j.access_token,
  refresh_token: j.refresh_token || prev.refresh_token,
  expires_at: j.expires_in ? Date.now() + Number(j.expires_in) * 1000 : 0,
});

async function register(redirectUri) {
  const r = await fetch(REGISTER, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
    body: JSON.stringify({
      client_name: 'GameHelperAI', redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: 'none', scope: 'mcp',
    }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.client_id) throw new Error(`Playgama: не удалось зарегистрировать программу для входа (HTTP ${r.status})`);
  return j.client_id;
}

/** Локальный адрес, на который Playgama вернёт code. */
function callbackServer(expectState) {
  return new Promise((resolve, reject) => {
    let done;
    const got = new Promise(a => { done = a; });
    const page = text => `<meta charset="utf-8"><body style="font:16px system-ui;padding:40px">GameHelperAI: ${text}</body>`;
    const s = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (u.searchParams.get('state') !== expectState) { res.writeHead(400); res.end(page('неверный ответ входа, повтори «Войти» в программе.')); return; }
      const code = u.searchParams.get('code');
      const err = u.searchParams.get('error');
      res.writeHead(200);
      res.end(page(code ? 'доступ к Playgama получен, это окно можно закрыть.' : 'доступ не выдан' + (err ? ` (${err})` : '') + '.'));
      done({ code, error: err });
    });
    const close = () => { try { s.close(); s.closeAllConnections(); } catch {} };
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => resolve({ port: s.address().port, result: got, close }));
  });
}

/** Окно входа в программе — для аккаунта без Chrome. */
function loginWindow(url, a) {
  const w = new BrowserWindow({
    width: 1000, height: 820, title: `Вход: Playgama · ${a.name} — GameHelperAI`, autoHideMenuBar: true,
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
    const state = b64url(crypto.randomBytes(16));
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const cb = await callbackServer(state);
    let close = () => {};
    try {
      const redirectUri = `http://127.0.0.1:${cb.port}/callback`;
      const clientId = await register(redirectUri);
      const url = AUTHORIZE + '?' + new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp', state, resource: MCP,
      });
      let where;
      if ((a.profile || a.mode === 'chrome') && platforms.openInChrome) {
        const prof = a.profile || 'Default';
        where = `в Chrome (профиль «${platforms.profileTitle(prof)}»)`;
        platforms.openInChrome([url], prof);
      } else {
        where = 'в окне программы';
        close = loginWindow(url, a);
      }
      waiting(`Войди в Playgama ${where} — аккаунт ${a.name}: проверь аккаунт и нажми «Разрешить» (Allow) для GameHelperAI`);
      const r = await within(cb.result, USER_MS);
      if (!r) throw new Error(`Playgama: доступ не подтверждён за 15 минут (аккаунт ${a.name}). Нажми «Войти» у Playgama в «Площадках» и повтори загрузку`);
      if (!r.code) throw new Error(`Playgama: доступ не выдан${r.error ? ' (' + r.error + ')' : ''}. Нажми «Войти» у Playgama в «Площадках» и разреши доступ`);
      const j = await postForm(TOKEN, {
        grant_type: 'authorization_code', code: r.code, redirect_uri: redirectUri,
        client_id: clientId, code_verifier: verifier, resource: MCP,
      });
      const creds = tokenSet(j, { client_id: clientId });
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
  if (c && c.client_id && (c.refresh_token || c.expires_at > Date.now())) return { state: 'ok', text: 'Вход для загрузки есть' };
  return { state: 'login', text: 'Нажми «Войти»: один раз разреши GameHelperAI доступ к Playgama — дальше билды грузятся сами' };
}

async function getCreds(conf, platforms, ui, { force = false } = {}) {
  const a = conf.account;
  let creds = secrets.read(secretName(a));
  // force — сервер ответил 401: access-токен не годится, пробуем обновить его
  if (!force && creds && creds.access_token && (!creds.expires_at || creds.expires_at > Date.now() + 5 * 60 * 1000)) return creds;
  if (creds && creds.refresh_token && creds.client_id) {
    try {
      const j = await postForm(TOKEN, { grant_type: 'refresh_token', refresh_token: creds.refresh_token, client_id: creds.client_id, resource: MCP });
      creds = tokenSet(j, creds);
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

// ───────── MCP (Streamable HTTP) ─────────
/** Ответ сервера: JSON или поток SSE — достаём JSON-RPC сообщение с нужным id. */
function pickMessage(text, contentType, id) {
  const msgs = [];
  if (/text\/event-stream/i.test(contentType || '')) {
    for (const ev of text.split(/\r?\n\r?\n/)) {
      const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { const m = JSON.parse(data); msgs.push(...(Array.isArray(m) ? m : [m])); } catch {}
    }
  } else if (text) {
    try { const m = JSON.parse(text); msgs.push(...(Array.isArray(m) ? m : [m])); } catch {}
  }
  return msgs.find(m => m && m.id === id && ('result' in m || 'error' in m)) || null;
}

class Mcp {
  constructor(creds, refresh) { this.creds = creds; this.refresh = refresh; this.session = null; this.seq = 0; this.ready = false; }

  async post(body, { retry = true } = {}) {
    const headers = {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + this.creds.access_token, 'user-agent': UA,
    };
    if (this.session) headers['mcp-session-id'] = this.session;
    if (this.ready) headers['mcp-protocol-version'] = PROTOCOL;
    const r = await fetch(MCP, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(120000) });
    if (r.status === 401 && retry) {
      this.creds = await this.refresh();
      return this.post(body, { retry: false });
    }
    const sid = r.headers.get('mcp-session-id');
    if (sid) this.session = sid;
    const text = await r.text();
    if (r.status === 202 || body.id == null) return null;
    if (r.status === 404 && this.session && retry) {
      // сессия MCP истекла — начинаем новую
      this.session = null; this.ready = false;
      await this.init();
      return this.post(body, { retry: false });
    }
    if (r.status < 200 || r.status >= 300) {
      let detail = '';
      try { const j = JSON.parse(text); detail = (j.error && (j.error.message || j.error)) || j.message || ''; } catch { detail = text.slice(0, 200); }
      const e = new Error(`Playgama MCP: HTTP ${r.status}${detail ? ' — ' + detail : ''}`);
      e.status = r.status;
      throw e;
    }
    const m = pickMessage(text, r.headers.get('content-type'), body.id);
    if (!m) throw new Error('Playgama MCP: непонятный ответ сервера');
    if (m.error) { const e = new Error('Playgama MCP: ' + (m.error.message || JSON.stringify(m.error))); e.rpc = m.error; throw e; }
    return m.result;
  }

  async init() {
    await this.post({
      jsonrpc: '2.0', id: ++this.seq, method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'GameHelperAI', version: '1' } },
    });
    this.ready = true;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  /** Вызов инструмента; ответ — структурированный JSON (structuredContent или JSON в тексте). */
  async call(name, args = {}) {
    if (!ALLOWED.has(name)) throw new Error(`GameHelperAI не вызывает инструмент Playgama «${name}»`);
    if (!this.ready) await this.init();
    const res = await this.post({ jsonrpc: '2.0', id: ++this.seq, method: 'tools/call', params: { name, arguments: args } });
    const text = (res && Array.isArray(res.content) ? res.content : []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    let data = res && res.structuredContent;
    if (data == null && text) { try { data = JSON.parse(text); } catch {} }
    if (res && res.isError) {
      const msg = (data && (data.message || data.error || data.code)) || text || 'ошибка';
      const e = new Error(`Playgama (${name}): ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
      e.tool = data;
      throw e;
    }
    return data != null ? data : { text };
  }
}

// ───────── игра ─────────
async function listGames(mcp) {
  const out = [];
  for (let skip = 0; skip < 1000; skip += 100) {
    const r = await mcp.call('list_applications', { limit: 100, skip });
    const list = Array.isArray(r.list) ? r.list : [];
    out.push(...list);
    if (!list.length || (r.total != null && out.length >= r.total) || list.length < 100) break;
  }
  return out;
}

/** --game: id или ссылка на игру в кабинете. */
function parseGame(s) {
  s = String(s || '').trim();
  if (!s) return '';
  const uuid = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuid) return uuid[0];
  if (/^https?:/i.test(s)) {
    const seg = new URL(s).pathname.split('/').filter(Boolean);
    const i = seg.findIndex(x => /^(games?|applications?|apps?)$/i.test(x));
    if (i >= 0 && seg[i + 1]) return seg[i + 1];
    throw new Error('Не понял, какая игра в ссылке ' + s + ' — укажи --game <id игры в Playgama>');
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

/** Из списка игр — та, что по названию соответствует проекту (точно или явно похожая). */
function matchGame(games, name) {
  const want = norm(name);
  if (!want) return [];
  const exact = games.filter(g => norm(g.title) === want);
  if (exact.length) return exact;
  const scored = games.map(g => ({ g, s: similarity(want, norm(g.title)) })).sort((x, y) => y.s - x.s);
  if (scored[0] && scored[0].s >= 0.7 && (!scored[1] || scored[0].s - scored[1].s >= 0.15)) return [scored[0].g];
  return [];
}

/** Какая игра Playgama: --game → запомненная для проекта → по названию проекта. */
async function resolveGame(job, conf, mcp, platforms) {
  const a = conf.account;
  const key = String(job.projectKey || job.cwd || '').toLowerCase();
  a.games = a.games || {};
  const remember = id => { if (key && a.games[key] !== id) { a.games[key] = id; platforms.save(); } };
  const known = parseGame(job.game) || (key && a.games[key]);
  if (known) {
    // заодно проверяем, что игра есть в этом аккаунте, — до загрузки, а не после
    let g;
    try { g = await mcp.call('get_application', { applicationId: known }); } catch (e) {
      if (e.tool || e.rpc) throw new Error(`В Playgama (аккаунт ${a.name}) нет игры ${known}: ${e.message}`);
      throw e;
    }
    if (parseGame(job.game)) remember(known);
    const app = g.application || g;
    return { id: known, title: app.title || (app.form && app.form.title) || '' };
  }
  const games = await listGames(mcp);
  const hits = matchGame(games, projectName(job));
  if (hits.length === 1) {
    remember(hits[0].id);
    return hits[0];
  }
  const list = games.slice(0, 15).map(g => `${g.title} — ${g.id}`).join('; ');
  throw new Error(`Не нашёл игру «${projectName(job)}» в Playgama (аккаунт ${a.name}). Укажи --game <id>. Игры аккаунта: ${list || 'нет'}`);
}

// ───────── загрузка ─────────
/** headers из start_archive_upload: объект или список { name, value }. */
function headerObject(h) {
  if (!h) return {};
  if (Array.isArray(h)) return Object.fromEntries(h.map(x => [x.name || x.key, String(x.value)]));
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v)]));
}

const archiveIdOf = r => r && (r.archiveId || r.gameArchiveId || (r.archive && (r.archive.archiveId || r.archive.id)) || r.id);

async function waitArchive(mcp, gameId, archiveId, progress) {
  const until = Date.now() + CHECK_MS;
  let last = '', st = null;
  while (Date.now() < until) {
    st = await mcp.call('get_archive_status', { applicationId: gameId, archiveId });
    const status = st.state && st.state.status;
    const line = `распаковка ${st.processing || '?'}, проверка ${status || '?'}${st.bridgeSdk ? ', Bridge SDK ' + st.bridgeSdk : ''}`;
    if (line !== last) { last = line; progress('Playgama: ' + line); }
    if (st.processing === 'FAILED') return st;
    if (st.processing === 'DONE' && status && status !== 'CHECKING') return st;
    await sleep(5000);
  }
  return st;
}

async function upload({ job, conf, platforms, progress, ask = () => {}, resume = () => {} }) {
  const build = await zip.prepareBuild(job.build, 'Playgama', 'cgh-playgama-');
  const ui = { progress, ask, resume };
  try {
    if (build.bytes > MAX_BYTES) throw new Error(`Архив ${(build.bytes / 1048576).toFixed(0)} МБ — Playgama принимает до 300 МБ`);
    const creds = await getCreds(conf, platforms, ui);
    const mcp = new Mcp(creds, () => getCreds(conf, platforms, ui, { force: true }));
    const game = await resolveGame(job, conf, mcp, platforms);
    const name = path.basename(job.build).replace(/\.zip$/i, '').slice(0, 200);
    if (job.dryRun) return { dryRun: true, game: `${game.title || ''} (${game.id})`.trim(), version: name };

    progress(`Загружаю ${name} в Playgama (${(build.bytes / 1048576).toFixed(1)} МБ)`);
    const start = await mcp.call('start_archive_upload', { applicationId: game.id, name, contentSize: build.bytes });
    const archiveId = archiveIdOf(start);
    const uploadUrl = start.uploadUrl || (start.upload && start.upload.url);
    if (!archiveId || !uploadUrl) throw new Error('Playgama не выдал адрес для загрузки архива (start_archive_upload)');
    // ссылка подписана под эти заголовки — шлём ровно их (тип по умолчанию, только если его там нет)
    const headers = headerObject(start.headers || (start.upload && start.upload.headers));
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/zip';
    const put = await fetch(uploadUrl, {
      method: 'PUT', headers, body: await fs.openAsBlob(build.zip), redirect: 'follow', signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    if (!put.ok) throw new Error(`Playgama: архив не принят хранилищем (HTTP ${put.status}) — повтори загрузку`);

    progress('Playgama: архив загружен, подтверждаю');
    await mcp.call('confirm_archive_upload', { applicationId: game.id, archiveId });
    const st = await waitArchive(mcp, game.id, archiveId, progress);
    let qa = '';
    try { qa = (await mcp.call('get_archive_qa_tool_link', { applicationId: game.id, archiveId })).url || ''; } catch {}
    const where = `игра ${game.title || game.id}, архив ${name}`;
    if (!st) throw new Error(`Playgama принял архив (${where}), но статус проверки не получен — посмотри игру в кабинете, повторно не загружай`);
    if (st.processing === 'FAILED') throw new Error(`Playgama не смог распаковать архив (${where}): ${st.errorMessage || st.failedAt || 'FAILED'} — исправь zip и загрузи заново`);
    const status = st.state && st.state.status;
    if (status === 'PROBLEM' || status === 'NOT_CHECKED') {
      throw new Error(`Архив загружен в черновик (${where}), но проверка Playgama: ${status} — ${st.state.message || st.state.reason || ''}`.trim() +
        '. Такой билд нельзя опубликовать — исправь и загрузи новый' + (qa ? `. QA: ${qa}` : ''));
    }
    if (status !== 'PASSED') {
      return { url: qa, version: `${name} (Playgama ещё проверяет: ${st.processing}/${status || '?'})`, game: game.title || game.id };
    }
    return { url: qa, version: name, game: game.title || game.id };
  } finally {
    zip.cleanup(build);
  }
}

module.exports = { modes: ['app', 'chrome'], ownLogin: true, signIn, loginState, upload, _test: { pickMessage, parseGame, matchGame, headerObject, archiveIdOf, ALLOWED } };
