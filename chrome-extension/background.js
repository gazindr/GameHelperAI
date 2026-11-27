// GameHelperAI — мост в Chrome.
// Раз в минуту спрашивает у программы (127.0.0.1), какие проверки пора сделать, выполняет их
// под входом пользователя в Chrome и отправляет результат обратно. Ничего не меняет на сайтах:
// читает /console/api/application/<id> и проверяет, есть ли вход в кабинет площадки
// (открывает его в свёрнутом окне, смотрит, куда перенаправило, и закрывает).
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

async function checkYandex(task) {
  const results = [];
  for (const id of task.apps) {
    try {
      const r = await fetch('https://games.yandex.ru/console/api/application/' + id, { credentials: 'include' });
      const type = r.headers.get('content-type') || '';
      if ((r.redirected && /passport\.yandex/.test(r.url)) || (r.ok && !type.includes('json'))) {
        results.push({ id, http: 401 });
        continue;
      }
      if (!r.ok) { results.push({ id, http: r.status }); continue; }
      const a = (await r.json()).data || {};
      results.push({
        id,
        block: a.moderation_submission_block_reason == null ? null : String(a.moderation_submission_block_reason),
        contracts: a.can_send_to_moderation_by_contracts,
      });
    } catch (e) {
      results.push({ id, err: String(e) });
    }
  }
  return results;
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
      if (t.type === 'yandex-moderation') {
        const results = await checkYandex(t);
        await app('/ext/result', { id: t.id, results, at: Date.now() });
      } else if (t.type === 'pf-check') {
        await app('/ext/result', await checkPlatform(t));
      } else if (t.type === 'pf-cookies') {
        await app('/ext/result', await exportCookies(t));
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

chrome.alarms.create('cgh-tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'cgh-tick') tick(); });
chrome.runtime.onStartup.addListener(() => { claimOpenTabs(); tick(); });
chrome.runtime.onInstalled.addListener(() => { claimOpenTabs(); tick(); });
