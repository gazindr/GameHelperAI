// GameHelperAI — мост в Chrome.
// Раз в минуту спрашивает у программы (127.0.0.1), какие проверки пора сделать, выполняет их
// под входом пользователя в Chrome и отправляет результат обратно. Ничего не меняет на сайтах,
// только читает /console/api/application/<id>.
importScripts('config.js'); // создаётся программой: self.CGH = { port, key }

const base = () => `http://127.0.0.1:${self.CGH.port}`;

async function app(path, body) {
  const r = await fetch(base() + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-cgh-key': self.CGH.key },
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

let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    const { tasks = [] } = await app('/ext/tasks');
    for (const t of tasks) {
      if (t.type === 'yandex-moderation') {
        const results = await checkYandex(t);
        await app('/ext/result', { id: t.id, results, at: Date.now() });
      }
    }
  } catch (e) {
    // программа не запущена — попробуем через минуту
  } finally {
    busy = false;
  }
}

chrome.alarms.create('cgh-tick', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'cgh-tick') tick(); });
chrome.runtime.onStartup.addListener(tick);
chrome.runtime.onInstalled.addListener(tick);
