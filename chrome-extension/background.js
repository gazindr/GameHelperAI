// GameHelperAI — мост в Chrome.
// Раз в минуту спрашивает у программы (127.0.0.1), какие проверки пора сделать, выполняет их
// под входом пользователя в Chrome и отправляет результат обратно. Сам по себе ничего не меняет
// на сайтах: читает черновики в консоли Яндекс Игр (games/<id>/draft) и проверяет, есть ли вход в кабинет площадки
// (открывает его в свёрнутом окне, смотрит, куда перенаправило, и закрывает). Единственное
// изменение — загрузка билда в консоль Яндекс Игр (черновик или A/B-тест), когда её поставил
// пользователь через программу (задача yandex-api); на модерацию мост ничего не отправляет.
importScripts('config.js'); // создаётся программой: self.CGH = { port, key }

const base = () => `http://127.0.0.1:${self.CGH.port}`;

const MY_VERSION = chrome.runtime.getManifest().version;

// В каком профиле Chrome стоит это расширение (узнаём один раз, см. «привязка» ниже).
let myProfile = null;
async function getProfile() {
  if (myProfile == null) myProfile = (await chrome.storage.local.get('profile')).profile || '';
  return myProfile;
}

/** 1.10.0 > 1.9.3 */
function newer(a, b) {
  const x = String(a || '').split('.').map(Number), y = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

async function app(path, body) {
  const r = await fetch(base() + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json', 'x-cgh-key': self.CGH.key, 'x-cgh-ext-version': MY_VERSION,
      'x-cgh-ext-profile': await getProfile(),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error('app HTTP ' + r.status);
  return r.json();
}

// Консоль Яндекс Игр (с декабря 2026): сначала session → epoch (заголовок X-Console-Session),
// потом у каждой организации свой contextKey (bootstrap?organization=…), список игр и черновик
// games/<id>/draft. Можно ли отправить — moderation.submit.availability. Только чтение.
// Та же логика есть в src/monitors.js (YA_DRAFTS) для проверки из окна программы.
async function yaDrafts(ids) {
  const api = async (path, params, epoch) => {
    const u = new URL('https://games.yandex.ru/console/api/' + path);
    for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, v);
    const headers = { accept: 'application/json' };
    if (epoch) headers['X-Console-Session'] = epoch;
    const r = await fetch(u, { credentials: 'include', cache: 'no-store', headers });
    const json = (r.headers.get('content-type') || '').includes('json') ? await r.json().catch(() => null) : null;
    return { status: r.status, json, login: (r.redirected && /passport\.yandex/.test(r.url)) || (r.ok && !json) };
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
      const d = await api(`games/${id}/draft`, { lang: 'ru', context: ctx, organization: org.id }, epoch);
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
}

async function checkYandex(task) {
  try {
    return await yaDrafts(task.apps);
  } catch (e) {
    return task.apps.map(id => ({ id, err: String(e) }));
  }
}

// ───────── загрузка билда в консоль Яндекс Игр ─────────
// Программа присылает по одному запросу к /console/api (что именно — решает рецепт
// src/uploaders/yandex.js, он же отсекает всё, кроме загрузки архива). Здесь — только
// повторная проверка адреса, CSRF-токен консоли и архив, который берём у программы.
const YA_API = 'https://games.yandex.ru/console/api/';
const YA_SAFE = [
  /^GET applications\?[\w%=&:.-]*$/, /^GET application\/\d+$/, /^GET application-draft-sources-status\/\d+$/,
  /^GET build-exp\/\d+$/, /^POST files\/sources\?size-limit-type=custom&size-limit=\d+$/,
  /^PATCH application-draft\/\d+$/, /^POST build-exp\/\d+$/, /^PATCH build-exp\/\d+\/\d+$/,
];
let yaCsrf = '';

async function yaToken(force) {
  if (yaCsrf && !force) return yaCsrf;
  const r = await fetch(YA_API + 'csrf-token', { credentials: 'include', cache: 'no-store' });
  const j = await r.json().catch(() => null);
  yaCsrf = j && typeof j.token === 'string' ? j.token : '';
  return yaCsrf;
}

async function yandexApi(t) {
  const line = `${t.method} ${t.path}`;
  if (!YA_SAFE.some(re => re.test(line))) return { id: t.id, error: 'запрос не разрешён: ' + line };
  if (t.json && typeof t.json === 'object' && 'status' in t.json) return { id: t.id, error: 'смена статуса не разрешена' };
  try {
    let blob = null;
    if (t.file) {
      const f = await fetch(`${base()}/ext/file/${encodeURIComponent(t.file.token)}`, { headers: { 'x-cgh-key': self.CGH.key } });
      if (!f.ok) return { id: t.id, error: 'программа не отдала архив (HTTP ' + f.status + ')' };
      blob = await f.blob();
    }
    for (let attempt = 0; ; attempt++) {
      const headers = { accept: 'application/json' };
      let body;
      if (t.method !== 'GET') { const k = await yaToken(attempt > 0); if (k) headers['x-csrf-token'] = k; }
      if (t.json !== undefined && t.json !== null) { headers['content-type'] = 'application/json'; body = JSON.stringify(t.json); }
      if (blob) {
        body = new FormData();
        body.append('file', new File([blob], t.file.name || 'build.zip', { type: t.file.type || 'application/zip' }));
        for (const [k, v] of t.form || []) body.append(k, v);
      }
      const r = await fetch(YA_API + t.path, {
        method: t.method, headers, body, credentials: 'include', cache: 'no-store',
        signal: AbortSignal.timeout(Math.min(Number(t.timeout) || 60000, 20 * 60 * 1000)),
      });
      const type = r.headers.get('content-type') || '';
      const text = await r.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) {}
      const csrfError = r.status === 403 && /EBADCSRFTOKEN/i.test(r.headers.get('x-console-csrf-error') || '');
      if (csrfError && attempt === 0) continue;
      return {
        id: t.id, status: r.status, url: r.url, csrfError,
        login: /passport\.yandex/.test(r.url) || (r.ok && !json && !type.includes('json')),
        json, text: json ? '' : text.slice(0, 300),
      };
    }
  } catch (e) {
    return { id: t.id, error: String(e && e.message || e) };
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function waitComplete(tabId, ms) {
  return new Promise(resolve => {
    const done = () => { chrome.tabs.onUpdated.removeListener(on); clearTimeout(t); resolve(); };
    const on = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const t = setTimeout(done, ms);
    chrome.tabs.onUpdated.addListener(on);
  });
}

/** Есть ли вход в кабинет: открыть в свёрнутом окне, подождать перенаправлений, посмотреть адрес. */
async function checkPlatform(task) {
  let win;
  try {
    win = await chrome.windows.create({ url: task.url, focused: false, state: 'minimized' });
    const tabId = win.tabs[0].id;
    await waitComplete(tabId, 30000);
    await sleep(3500);
    const tab = await chrome.tabs.get(tabId);
    const cookies = (await chrome.cookies.getAll({ url: task.url })).length;
    return { id: task.id, finalUrl: tab.url || tab.pendingUrl || '', cookies };
  } catch (e) {
    return { id: task.id, error: String(e && e.message || e) };
  } finally {
    if (win) chrome.windows.remove(win.id).catch(() => {});
  }
}

/** Cookies сайта площадки — чтобы программа перенесла вход к себе. */
async function exportCookies(task) {
  try {
    const list = await chrome.cookies.getAll({ domain: task.domain });
    const cookies = list.map(c => ({
      name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly,
      sameSite: c.sameSite, hostOnly: c.hostOnly, session: c.session, expirationDate: c.expirationDate,
    }));
    return { id: task.id, cookies };
  } catch (e) {
    return { id: task.id, error: String(e && e.message || e) };
  }
}

// ───────── вход в кабинет CrazyGames (для загрузки билда программой) ─────────
// Кабинет входит через Firebase, вход лежит в IndexedDB страницы, а не в cookies. Открываем
// кабинет в свёрнутом окне (страница сама обновит просроченный токен) и читаем оттуда только
// короткий ID-токен (живёт час) — долгий refresh-токен не трогаем. Только developer.crazygames.com.
const FIREBASE_SITES = /^https:\/\/developer\.crazygames\.com\//;

function readFirebaseAuth() {
  return new Promise(resolve => {
    const req = indexedDB.open('firebaseLocalStorageDb');
    req.onupgradeneeded = () => req.transaction.abort(); // базы нет — не создаём её
    req.onerror = () => resolve({ error: 'нет входа' });
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('firebaseLocalStorage')) { db.close(); resolve({ error: 'нет входа' }); return; }
      const q = db.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').getAll();
      q.onerror = () => { db.close(); resolve({ error: 'не читается вход' }); };
      q.onsuccess = () => {
        db.close();
        const row = (q.result || []).find(r => /^firebase:authUser:/.test(r.fbase_key || ''));
        const u = row && row.value, t = u && u.stsTokenManager;
        resolve(t && t.accessToken ? { accessToken: t.accessToken, expiresAt: Number(t.expirationTime) || 0, email: u.email || '' } : { error: 'нет входа' });
      };
    };
  });
}

async function firebaseAuth(task) {
  if (!FIREBASE_SITES.test(task.url || '')) return { id: task.id, error: 'сайт не разрешён' };
  let win;
  try {
    win = await chrome.windows.create({ url: task.url, focused: false, state: 'minimized' });
    const tabId = win.tabs[0].id;
    await waitComplete(tabId, 30000);
    let auth = { error: 'нет входа' };
    for (let i = 0; i < 12; i++) {
      await sleep(2500);
      const tab = await chrome.tabs.get(tabId);
      if (!FIREBASE_SITES.test(tab.url || '')) continue; // ещё перенаправляет
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: readFirebaseAuth });
      auth = (r && r.result) || auth;
      if (auth.accessToken && auth.expiresAt > Date.now() + 10 * 60 * 1000) break;
    }
    return { id: task.id, auth };
  } catch (e) {
    return { id: task.id, error: String(e && e.message || e) };
  } finally {
    if (win) chrome.windows.remove(win.id).catch(() => {});
  }
}

// Привязка к профилю: программа открывает в нужном профиле страницу
// http://127.0.0.1:<порт>/ext/hello?profile=<папка профиля>&nonce=<код>. Расширение видит её
// (сразу или, если его только что поставили, при запуске), подтверждает код программе
// и запоминает свой профиль.
async function claimFrom(tabId, url) {
  if (!url || !url.startsWith(base() + '/ext/hello?')) return;
  const q = new URL(url).searchParams;
  const profile = q.get('profile'), nonce = q.get('nonce');
  if (!profile || !nonce) return;
  try {
    const r = await app('/ext/claim', { profile, nonce });
    if (!r.ok) return;
    myProfile = profile;
    await chrome.storage.local.set({ profile });
    await chrome.tabs.update(tabId, { url: base() + '/ext/hello?done=1' });
    tick();
  } catch (e) {
    // программа не ответила или код уже использован — пользователь откроет страницу ещё раз
  }
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  claimFrom(tabId, info.url || (info.status === 'complete' ? tab.url : ''));
});

/** Расширение только что поставили или Chrome запустился — страница привязки уже может быть открыта. */
async function claimOpenTabs() {
  try {
    for (const t of await chrome.tabs.query({})) await claimFrom(t.id, t.url);
  } catch (e) {}
}

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  let had = false;
  try {
    const { tasks = [], ext = {} } = await app('/ext/tasks');
    // программа обновилась и привезла новую версию расширения — перечитать файлы с диска
    // (у распакованного расширения Chrome сам этого не делает; новые права выдаются без вопросов)
    if (newer(ext.version, MY_VERSION)) { chrome.runtime.reload(); return; }
    had = tasks.length > 0;
    for (const t of tasks) {
      if (t.type === 'pf-firebase') { await app('/ext/result', await firebaseAuth(t)); continue; }
      if (t.type === 'yandex-moderation') {
        const results = await checkYandex(t);
        await app('/ext/result', { id: t.id, results, at: Date.now() });
      } else if (t.type === 'pf-check') {
        await app('/ext/result', await checkPlatform(t));
      } else if (t.type === 'pf-cookies') {
        await app('/ext/result', await exportCookies(t));
      } else if (t.type === 'yandex-api') {
        await app('/ext/result', await yandexApi(t));
      }
    }
  } catch (e) {
    // программа не запущена — попробуем через минуту
  } finally {
    busy = false;
    // пока есть задачи (проверка входа, загрузка) — спрашиваем чаще, чем раз в минуту
    if (had) setTimeout(tick, 3000);
  }
}

// ───────── активная вкладка → программа (учёт рабочего времени) ─────────
// Программа считает рабочим временем вкладки с рабочих сайтов (список — в окне «Статистика»).
// Уходит только сайт и путь активной вкладки окна, где ты сейчас (без параметров, заголовка и содержимого
// страницы), и только программе на этом компьютере (127.0.0.1). Инкогнито не передаётся.
let lastTab = '';
async function reportTab(force) {
  try {
    const win = await chrome.windows.getLastFocused({});
    const focused = !!(win && win.focused);
    let host = '', path = '';
    if (focused && !win.incognito) {
      const [tab] = await chrome.tabs.query({ active: true, windowId: win.id });
      try {
        const u = new URL((tab && (tab.url || tab.pendingUrl)) || '');
        if (u.protocol === 'https:' || u.protocol === 'http:') { host = u.hostname; path = u.pathname.slice(0, 200); }
      } catch {}
    }
    const key = `${focused}|${host}${path}`;
    if (key === lastTab && !force) return;
    lastTab = key;
    await app('/ext/tab', { focused, host, path });
  } catch (e) {
    lastTab = ''; // программа не ответила — пришлём ещё раз
  }
}
chrome.tabs.onActivated.addListener(() => reportTab());
chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (info.url && tab.active) reportTab(); });
chrome.windows.onFocusChanged.addListener(() => reportTab());

chrome.alarms.create('cgh-tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'cgh-tick') { tick(); reportTab(true); } });
chrome.runtime.onStartup.addListener(() => { claimOpenTabs(); tick(); });
chrome.runtime.onInstalled.addListener(() => { claimOpenTabs(); tick(); });
