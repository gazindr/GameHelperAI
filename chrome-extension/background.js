// GameHelperAI — мост в Chrome.
// Раз в минуту спрашивает у программы (127.0.0.1), какие проверки пора сделать, выполняет их
// под входом пользователя в Chrome и отправляет результат обратно. Ничего не меняет на сайтах:
// читает /console/api/application/<id> и проверяет, есть ли вход в кабинет площадки
// (открывает его в свёрнутом окне, смотрит, куда перенаправило, и закрывает).
importScripts('config.js'); // создаётся программой: self.CGH = { port, key }

const base = () => `http://127.0.0.1:${self.CGH.port}`;

const MY_VERSION = chrome.runtime.getManifest().version;

/** 1.10.0 > 1.9.3 */
function newer(a, b) {
  const x = String(a || '').split('.').map(Number), y = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

async function app(path, body) {
  const r = await fetch(base() + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-cgh-key': self.CGH.key, 'x-cgh-ext-version': MY_VERSION },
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
chrome.runtime.onStartup.addListener(tick);
chrome.runtime.onInstalled.addListener(tick);
