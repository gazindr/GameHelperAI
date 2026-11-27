'use strict';
/*
 * Яндекс Игры: архив билда — в черновик игры или в A/B-тест версий. На модерацию не отправляет.
 *
 * Те же запросы, что делает консоль games.yandex.ru/console (подсмотрено в её коде):
 *   файл:      POST  /console/api/files/sources?size-limit-type=custom&size-limit=<байт>
 *              multipart: file, orientation, app-id → 201 { data: { id } }
 *   черновик:  PATCH /console/api/application-draft/<игра>        { sources: <id файла> }
 *              GET   /console/api/application-draft-sources-status/<игра> — ждём state = checked | rejected
 *   A/B-тест:  GET   /console/api/build-exp/<игра>                — список; активный — первый не rejected/closed/published
 *              POST  /console/api/build-exp/<игра>                → { data: { id } } (новая заявка)
 *              PATCH /console/api/build-exp/<игра>/<заявка>       { title, file_id, description?, percent, duration_days }
 *              ждём статус source_ready (архив проверен) | source_rejected
 * Изменяющие запросы несут x-csrf-token (GET /console/api/csrf-token → { token }); если токен устарел,
 * консоль отвечает 403 с x-console-csrf-error: EBADCSRFTOKEN — берём новый и повторяем.
 *
 * На модерацию консоль отправляет другими запросами: черновик — PATCH application-draft { status: checking }
 * (с капчей), A/B-тест — PATCH build-exp/<игра>/<заявка> { status: pre_checking }. Их рецепт не делает
 * никогда: любой запрос с полем status или с полями сверх нужных отсекается до отправки (assertSafe).
 *
 * Вход — как у аккаунта в «Площадках»:
 *   • app    — хранилище входа программы (partition persist:yandex), запросы идут из программы;
 *   • chrome — профиль Chrome через расширение-мост (задача yandex-api): запросы делает расширение
 *              под входом пользователя, архив оно берёт у программы по одноразовой ссылке на 127.0.0.1.
 */
const fs = require('fs');
const path = require('path');
const { session } = require('electron');
const zip = require('./zip');

const ORIGIN = 'https://games.yandex.ru';
const API = ORIGIN + '/console/api/';
const CONSOLE = ORIGIN + '/console/application/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const PROCESS_MS = 15 * 60 * 1000;   // сколько ждём проверки архива на стороне Яндекса
const UPLOAD_MS = 15 * 60 * 1000;    // сколько ждём загрузки самого файла
const MIN_LIMIT_MB = 100;            // как в консоли: лимит архива — не меньше 100 МБ
// черновик на модерации или уже одобрен — новый архив сбросил бы это, такой черновик не трогаем
const DRAFT_BUSY = {
  checking: 'на модерации', auto_checking: 'на автопроверке', headless_checking: 'на автопроверке',
  prepared: 'прошёл модерацию и ждёт публикации',
};
// активная заявка A/B-теста, в которой можно заменить архив
const AB_EDITABLE = ['created', 'source_preparing', 'source_rejected', 'source_ready'];
const AB_STATE = {
  pre_checking: 'на модерации', checking: 'на модерации', checked: 'одобрен и ждёт запуска', starting: 'запускается',
  running: 'идёт', finished: 'закончился и ждёт решения (опубликовать или нет)',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/g, '');
const projectName = job => path.basename(String(job.cwd || job.projectKey || '').replace(/[\\/]+$/, ''));

// ───────── защита: только нужные запросы ─────────
const SAFE = [
  { method: 'GET', re: /^applications\?[\w%=&:.-]*$/ },
  { method: 'GET', re: /^application\/\d+$/ },
  { method: 'GET', re: /^application-draft-sources-status\/\d+$/ },
  { method: 'GET', re: /^build-exp\/\d+$/ },
  { method: 'POST', re: /^files\/sources\?size-limit-type=custom&size-limit=\d+$/ },
  { method: 'PATCH', re: /^application-draft\/\d+$/, keys: ['sources'] },
  { method: 'POST', re: /^build-exp\/\d+$/, keys: [] },
  { method: 'PATCH', re: /^build-exp\/\d+\/\d+$/, keys: ['title', 'description', 'file_id', 'percent', 'duration_days'] },
];

/** Отсекает всё, что не загрузка архива: в первую очередь любую смену статуса (отправку на модерацию). */
function assertSafe(method, p, json) {
  const rule = SAFE.find(r => r.method === method && r.re.test(p));
  if (!rule) throw new Error(`Яндекс Игры: запрос ${method} ${p} рецепту не разрешён`);
  if (json != null) {
    if (typeof json !== 'object' || Array.isArray(json)) throw new Error('Яндекс Игры: тело запроса — не объект');
    const extra = Object.keys(json).filter(k => !(rule.keys || []).includes(k));
    if (extra.length) throw new Error(`Яндекс Игры: поля ${extra.join(', ')} в ${method} ${p} рецепту не разрешены`);
  }
}

// ───────── транспорт: программа или Chrome ─────────
async function readResponse(r) {
  const type = r.headers.get('content-type') || '';
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return {
    status: r.status, url: r.url || '',
    csrfError: r.status === 403 && /EBADCSRFTOKEN/i.test(r.headers.get('x-console-csrf-error') || ''),
    login: /passport\.yandex|\/auth\b/.test(r.url || '') || (r.ok && !json && !/json/.test(type)),
    json, text: json ? '' : text.slice(0, 300),
  };
}

/** Запросы из программы, под входом в хранилище аккаунта. */
function appTransport(conf) {
  const ses = session.fromPartition(conf.partition);
  const base = () => ({ accept: 'application/json', origin: ORIGIN, referer: ORIGIN + '/console/', 'user-agent': UA });
  let token = '';
  const csrf = async force => {
    if (token && !force) return token;
    const r = await readResponse(await ses.fetch(API + 'csrf-token', {
      headers: base(), credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(30000),
    }));
    if (r.login || !r.json || typeof r.json.token !== 'string') return (token = '');
    return (token = r.json.token);
  };
  return async (method, p, { json, file, form, timeout = 60000 } = {}) => {
    for (let attempt = 0; ; attempt++) {
      const headers = base();
      let body;
      if (method !== 'GET') { const t = await csrf(attempt > 0); if (t) headers['x-csrf-token'] = t; }
      if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
      if (file) {
        body = new FormData();
        body.append('file', await fs.openAsBlob(file.path, { type: 'application/zip' }), file.name);
        for (const [k, v] of form || []) body.append(k, v);
      }
      const r = await readResponse(await ses.fetch(API + p, {
        method, headers, body, credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(timeout),
      }));
      if (r.csrfError && attempt === 0) continue;
      return r;
    }
  };
}

/** Запросы из Chrome пользователя через расширение-мост; архив оно скачивает у программы. */
function chromeTransport(conf, platforms) {
  return async (method, p, { json, file, form, timeout = 60000 } = {}) => {
    let token = '';
    try {
      if (file) token = platforms.shareFile(file.path);
      const r = await platforms.chromeTask({
        type: 'yandex-api', profile: conf.profile, method, path: p, json, form, timeout,
        once: method !== 'GET', // изменяющий запрос не повторяется, даже если расширение перезапустится
        file: file ? { token, name: file.name, type: 'application/zip' } : undefined,
      }, timeout + 90000);
      if (r.error) throw new Error('Chrome: ' + r.error);
      return r;
    } finally {
      if (token) platforms.unshareFile(token);
    }
  };
}

function errText(j) {
  if (!j || typeof j !== 'object') return '';
  const pick = o => o && (o.message_ru || o.message || (o.error && (o.error.text || o.error.message)) || (typeof o.error === 'string' && o.error) || o.text || o.code);
  return String(pick(j) || pick(j.data) || (Array.isArray(j.errors) && pick(j.errors[0])) || '').slice(0, 300);
}

/** Запрос к API консоли. Бросает Error с e.status; e.login — нет входа. */
async function api(call, method, p, opts = {}) {
  assertSafe(method, p, opts.json);
  const r = await call(method, p, opts);
  const where = `${method} ${p.split('?')[0]}`;
  if (r.login || r.status === 401) {
    const e = new Error('Нет входа в консоль Яндекс Игр — открой «Площадки» и войди');
    e.login = true; e.status = 401;
    throw e;
  }
  if (r.csrfError) {
    const e = new Error(`Консоль Яндекс Игр не приняла запрос ${where} (CSRF). Если аккаунт работает через Chrome — перенеси вход в программу («Площадки» → «Перенести в программу») и повтори`);
    e.status = 403; e.csrf = true;
    throw e;
  }
  if (r.status < 200 || r.status >= 300) {
    const detail = errText(r.json) || r.text;
    const e = new Error(`Яндекс Игры: ${where}: HTTP ${r.status}${detail ? ' — ' + detail : ''}`);
    e.status = r.status; e.json = r.json;
    throw e;
  }
  return r.json;
}

// ───────── игра ─────────
/** --game: номер игры или ссылка (консоль или страница игры). */
function parseGame(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/\/(?:application|app)\/(\d+)/);
  if (m) return m[1];
  throw new Error('Не понял, какая игра: ' + s + ' — укажи --game <номер игры в консоли Яндекс Игр>');
}

const titles = a => {
  const out = [];
  for (const v of [a.draft, a['published-version']]) {
    const t = v && v.title;
    if (t && typeof t === 'object') out.push(...Object.values(t).filter(x => typeof x === 'string'));
    else if (typeof t === 'string') out.push(t);
  }
  return [...new Set(out.filter(Boolean))];
};
// кабинет разработчика, которому принадлежит игра: под одним входом их может быть несколько
const ownerOf = a => (a.owner && (a.owner.title || a.owner.login)) || '';
// название для людей: русское, иначе английское; у черновика его может не быть — тогда из опубликованной версии
const titleOf = a => {
  for (const v of [a.draft, a['published-version']]) {
    const t = v && v.title;
    const s = typeof t === 'string' ? t : t && typeof t === 'object' ? t.ru || t.en || Object.values(t).find(x => typeof x === 'string' && x) : '';
    if (s) return s;
  }
  return '';
};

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

/**
 * Все игры всех кабинетов, к которым у входа есть доступ. relation_context (переключатель «Аккаунт»
 * в консоли) сужает список до одного кабинета, поэтому его не передаём. Запросы к самой игре
 * (черновик, A/B-тест, файлы) идут по её номеру и от выбранного в консоли кабинета не зависят.
 */
async function listGames(call) {
  const out = [];
  for (let page = 0; page < 20; page++) {
    const j = await api(call, 'GET', `applications?page-size=50&page-number=${page}&filter-field=hide-delete-drafts:true&filter-mode=and&order-by=version.changed:desc`);
    const list = j && Array.isArray(j.data) ? j.data : [];
    out.push(...list);
    if (!list.length || out.length >= Number(j['records-count'] || 0)) break;
  }
  return out.filter(a => !a.removed);
}

/** Какая игра: --game → запомненная для проекта → по названию проекта. Возвращает application. */
async function resolveGame(job, conf, call, platforms) {
  const a = conf.account;
  const key = String(job.projectKey || job.cwd || '').toLowerCase();
  a.games = a.games || {};
  const remember = id => { if (key && a.games[key] !== id) { a.games[key] = id; platforms.save(); } };
  const given = parseGame(job.game);
  const known = given || (key && a.games[key]);
  if (known) {
    let app;
    try { app = (await api(call, 'GET', `application/${known}`)).data; } catch (e) {
      if (e.status === 404 || e.status === 403) throw new Error(`В консоли Яндекс Игр (аккаунт ${a.name}) нет игры ${known}`);
      throw e;
    }
    if (!app || !app.id) throw new Error(`Консоль Яндекс Игр не отдала игру ${known}`);
    if (given) remember(String(app.id));
    return app;
  }
  const games = await listGames(call);
  const want = norm(projectName(job));
  let hits = want ? games.filter(g => titles(g).some(t => norm(t) === want)) : [];
  if (!hits.length && want) {
    // «BakeBillionBread» ↔ «Bake Millions Breads»: самое похожее название, если оно явно лучше остальных
    const scored = games.map(g => ({ g, s: Math.max(0, ...titles(g).map(t => similarity(want, norm(t)))) })).sort((x, y) => y.s - x.s);
    if (scored[0] && scored[0].s >= 0.7 && (!scored[1] || scored[0].s - scored[1].s >= 0.15)) hits = [scored[0].g];
  }
  if (hits.length === 1) {
    remember(String(hits[0].id));
    return (await api(call, 'GET', `application/${hits[0].id}`)).data; // полная карточка (черновик, опубликованная версия)
  }
  const list = (hits.length > 1 ? hits : games).slice(0, 15).map(g => `${titleOf(g) || '(без названия)'} — ${g.id}${ownerOf(g) ? ' (' + ownerOf(g) + ')' : ''}`).join('; ');
  throw new Error(`${hits.length > 1 ? 'Несколько игр подходят под' : 'Не нашёл игру'} «${projectName(job)}» в Яндекс Играх (аккаунт ${a.name}). ` +
    `Укажи --game <номер>. Игры: ${list || 'нет'}`);
}

// ───────── шаги ─────────
/** Архив → файл в консоли (ещё ни к чему не привязан). Возвращает id файла. */
async function sendArchive(call, app, build, orientation, progress) {
  const limit = Math.max(MIN_LIMIT_MB, Math.ceil(build.bytes / 1048576)) * 1048576;
  progress(`Загружаю архив в Яндекс Игры (${(build.bytes / 1048576).toFixed(1)} МБ)`);
  const j = await api(call, 'POST', `files/sources?size-limit-type=custom&size-limit=${limit}`, {
    file: { path: build.zip, name: path.basename(build.zip) },
    form: [['orientation', orientation], ['app-id', String(app.id)]],
    timeout: UPLOAD_MS,
  });
  const id = j && j.data && j.data.id;
  if (!id) throw new Error('Яндекс принял архив, но не вернул номер файла — проверь игру в консоли, повторно не загружай');
  return Number(id);
}

const stepsText = steps => Array.isArray(steps) && steps.length
  ? steps.map(s => `${s.title || s.key}: ${s.state}`).join(', ') : '';
const errorsText = st => {
  if (!st) return '';
  const e = st.errors || st.info || st.message;
  if (!e) return '';
  return typeof e === 'string' ? e : JSON.stringify(e).slice(0, 300);
};

async function toDraft({ call, app, build, label, progress }) {
  const fileId = await sendArchive(call, app, build, 'landscape', progress);
  await api(call, 'PATCH', `application-draft/${app.id}`, { json: { sources: fileId } });
  progress('Архив в черновике, Яндекс его проверяет');
  const until = Date.now() + PROCESS_MS;
  let state = 'checking', last = '', st = null;
  while (Date.now() < until) {
    await sleep(5000);
    try {
      st = (await api(call, 'GET', `application-draft-sources-status/${app.id}`)).data || {};
    } catch (e) {
      if (e.login) throw e;
      continue;
    }
    state = st.state || state;
    const text = stepsText(st.build_status_steps) || state;
    if (text !== last) { last = text; progress('Проверка архива: ' + text); }
    if (state === 'checked' || state === 'rejected') break;
  }
  const url = CONSOLE + app.id;
  if (state === 'rejected') {
    throw new Error(`Архив загружен в черновик, но Яндекс его отклонил${errorsText(st) ? ': ' + errorsText(st) : ''} — посмотри в консоли: ${url}`);
  }
  return { url, version: label + ' → черновик' + (state === 'checked' ? '' : ` (Яндекс ещё проверяет архив: ${state})`) };
}

async function toAb({ call, app, build, label, job, active, progress }) {
  const title = String(job.title || `${label} · ${new Date().toLocaleDateString('ru-RU')}`).slice(0, 100);
  const fileId = await sendArchive(call, app, build, '', progress);
  let expId;
  if (active) {
    expId = active.id;
    const patch = { file_id: fileId };
    if (job.title) patch.title = title;
    if (job.note) patch.description = String(job.note).slice(0, 1000);
    await api(call, 'PATCH', `build-exp/${app.id}/${expId}`, { json: patch });
    progress(`Архив заменён в заявке A/B-теста «${(active.info && active.info.ab_info && active.info.ab_info.title) || expId}»`);
  } else {
    // как кнопка «Отправить заявку» на шаге «Подготовка»: заявка создаётся, на модерацию не уходит
    const created = await api(call, 'POST', `build-exp/${app.id}`, { json: {} });
    expId = created && created.data && created.data.id;
    if (!expId) throw new Error('Яндекс не создал заявку A/B-теста — проверь раздел «А/В-тесты версий» в консоли');
    const data = { title, file_id: fileId, percent: 100, duration_days: 14 };
    if (job.note) data.description = String(job.note).slice(0, 1000);
    await api(call, 'PATCH', `build-exp/${app.id}/${expId}`, { json: data });
    progress(`Заявка A/B-теста «${title}» создана, Яндекс проверяет архив`);
  }
  const until = Date.now() + PROCESS_MS;
  let status = '', last = '', exp = null;
  while (Date.now() < until) {
    await sleep(5000);
    try {
      const list = (await api(call, 'GET', `build-exp/${app.id}`)).data || [];
      exp = list.find(x => x.id === expId) || exp;
    } catch (e) {
      if (e.login) throw e;
      continue;
    }
    if (!exp) continue;
    status = exp.status;
    const src = exp.info && exp.info.source && exp.info.source.status;
    const text = stepsText(src && src.build_status_steps) || (src && src.state) || status;
    if (text !== last) { last = text; progress('Проверка архива: ' + text); }
    if (status === 'source_ready' || status === 'source_rejected') break;
  }
  const url = CONSOLE + app.id + '#build-exp';
  if (status === 'source_rejected') {
    const src = exp && exp.info && exp.info.source && exp.info.source.status;
    throw new Error(`Архив загружен в заявку A/B-теста, но Яндекс его отклонил${errorsText(src) ? ': ' + errorsText(src) : ''} — посмотри в консоли: ${url}`);
  }
  return {
    url, version: `${label} → A/B-тест «${(exp && exp.info && exp.info.ab_info && exp.info.ab_info.title) || title}»` +
      (status === 'source_ready' ? ', готов к отправке на модерацию' : ` (Яндекс ещё проверяет архив: ${status || 'нет ответа'})`),
  };
}

/** Проверка без загрузки: можно ли сюда грузить. Возвращает { active } для A/B или бросает Error. */
async function precheck(call, app, target, name) {
  if (target === 'ab') {
    if (!(app['published-version'] && app['published-version'].sources && app['published-version'].sources.file)) {
      throw new Error(`«${name}» ещё не опубликована — A/B-тест версий есть только у опубликованных игр. Загрузи в черновик (--target draft)`);
    }
    const list = (await api(call, 'GET', `build-exp/${app.id}`)).data || [];
    const active = list.find(x => !['rejected', 'closed', 'published'].includes(x.status)) || null;
    if (active && !AB_EDITABLE.includes(active.status)) {
      const t = (active.info && active.info.ab_info && active.info.ab_info.title) || active.id;
      throw new Error(`У «${name}» уже есть A/B-тест «${t}», он ${AB_STATE[active.status] || active.status} — новый архив туда не загрузить, пока он не закончится. ` +
        `Посмотри в консоли: ${CONSOLE}${app.id}#build-exp`);
    }
    return { active };
  }
  const draft = app.draft;
  if (!draft) throw new Error(`У «${name}» нет черновика в консоли — создай его в консоли и повтори`);
  const state = draft.status && draft.status.state;
  if (DRAFT_BUSY[state]) {
    throw new Error(`Черновик «${name}» ${DRAFT_BUSY[state]} — новый архив его сбросит, поэтому не загружаю. Посмотри в консоли: ${CONSOLE}${app.id}`);
  }
  return { active: null, draftState: state };
}

/**
 * Пробный изменяющий запрос, который ничего не меняет (пустой PATCH несуществующего черновика):
 * консоль должна ответить «нет такой игры», а не «нет входа» или «плохой CSRF».
 */
async function probeWrite(call) {
  try {
    await api(call, 'PATCH', 'application-draft/0', { json: {} });
    return 'ok';
  } catch (e) {
    if (e.login || e.csrf) throw e;
    return 'ok (' + e.status + ')';
  }
}

// ───────── загрузка ─────────
async function upload({ job, conf, platforms, progress }) {
  const target = String(job.target || '').toLowerCase();
  if (!['ab', 'draft'].includes(target)) throw new Error('Для Яндекс Игр нужен --target ab (A/B-тест версий) или --target draft (черновик)');
  const build = await zip.prepareBuild(job.build, 'Яндекс Игр', 'cgh-yandex-');
  try {
    const call = conf.mode === 'chrome' ? chromeTransport(conf, platforms) : appTransport(conf);
    progress('Ищу игру в консоли Яндекс Игр');
    const app = await resolveGame(job, conf, call, platforms);
    const name = titleOf(app) || String(app.id);
    const owner = ownerOf(app) ? `, кабинет ${ownerOf(app)}` : '';
    const { active, draftState } = await precheck(call, app, target, name);
    const label = path.basename(job.build).replace(/\.zip$/i, '').slice(0, 200);
    if (job.dryRun) {
      const write = await probeWrite(call);
      const where = target === 'ab'
        ? (active ? `A/B-тест: замена архива в заявке «${(active.info && active.info.ab_info && active.info.ab_info.title) || active.id}» (${active.status})` : 'A/B-тест: новая заявка')
        : `черновик (сейчас: ${draftState || '—'})`;
      return { dryRun: true, game: `${name} (${app.id}${owner})`, version: `${label} → ${where}, ${(build.bytes / 1048576).toFixed(1)} МБ, запись в консоль: ${write}` };
    }
    const r = target === 'ab'
      ? await toAb({ call, app, build, label, job, active, progress })
      : await toDraft({ call, app, build, label, progress });
    return { ...r, game: name + (ownerOf(app) ? ` (кабинет ${ownerOf(app)})` : '') };
  } finally {
    zip.cleanup(build);
  }
}

module.exports = { modes: ['app', 'chrome'], upload, _test: { assertSafe, parseGame, titles, similarity } };
