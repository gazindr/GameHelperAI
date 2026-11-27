'use strict';
/*
 * CrazyGames: билд — новой версией игры (Game Versions → «Submit new version» → Save), версия
 * остаётся черновиком (DRAFT). Публичного API нет; запросы — те же, что делает кабинет
 * developer.crazygames.com (подсмотрено в его коде):
 *
 *   вход:     Firebase Auth кабинета; ID-токен лежит в IndexedDB страницы (firebaseLocalStorageDb).
 *             Берём его из профиля Chrome (мост, задача pf-firebase) или из окна программы.
 *             Долгий refresh-токен не забираем и нигде не храним: ID-токена (час) хватает на загрузку.
 *   файлы:    по одному, как кнопка «Upload folder»:
 *             POST https://graph.crazygames.com/upload/request-presigned-url  [{ path, name }] → [{ presignedUrl, type, encoding }]
 *             PUT  <presignedUrl> (Content-Type, Content-Encoding, If-None-Match: *)
 *             POST https://graph.crazygames.com/upload/check-presigned-url-upload { filePath, uncompressedSize, presignedUrl }
 *                  → { fileName, size, uploadId }
 *   версия:   GraphQL mutation developerSubmissionUpdate(input: { …настройки текущей версии, gameFiles,
 *             updateStep: baseInfo }) — так кабинет сохраняет новую версию; она появляется черновиком.
 *
 * На модерацию кабинет отправляет другими запросами (QA tool → DeveloperSubmissionSubmitForApproval,
 * «Release Changes» → DeveloperSubmissionRelease). Рецепт их не делает никогда: GraphQL-запросы
 * здесь — только из списка OPS ниже.
 */
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Writable } = require('stream');
const { BrowserWindow } = require('electron');
const C = require('./common');

const PORTAL = 'https://developer.crazygames.com';
const GRAPH = 'https://graph.crazygames.com';
const PARALLEL = 6;
const MAX_FILES = 1500, MAX_BYTES = 250 * 1024 * 1024; // как проверяет кабинет
// файлы, которые кабинет не загружает (служебные), и варианты Unity, не входящие в лимит размера
const IGNORED = [/\.htaccess$/, /\.log$/, /node_modules/, /\.swp$/, /\.DS_STORE/i, /AppleDouble/, /LSOverride/, /\.Spotlight-V100(?:$|\/)/, /\.Trashes/, /__MACOSX/, /~$/, /Thumbs\.db/i, /ehthumbs\.db/i, /Desktop\.ini/i, /@eaDir/];
const NOT_COUNTED = [/^max_1024mb_.*\.wasm\.br$/, /^astc_.*\.data\.br$/, /^max_512mb_.*\.wasm\.br$/];

// ───────── GraphQL: только эти операции ─────────
const BUILD_FIELDS = 'id createdAt status loaderType fullscreen iosFriendly androidFriendly chromebookFriendly hasIap hasLeaderboard ' +
  'mobileOrientation allowEmbed platformAudioMuteSupported apsConfig { progressType } unityConfig { saveFileNames } files { fileName size }';
const OPS = {
  list: 'query GameHelperSubmissions { me { id submissions { id gameName slug status gameStatus } } }',
  get: `query GameHelperSubmission($id: String!) { me { id submission(id: $id) {
    id slug gameName status gameStatus isFullLaunch categoryId tagIds description controls marketingCreativesUrl
    steamStoreLink appStoreLink playStoreLink playStoreDownloads appStoreDownloads steamDownloads toolsUsed toolsUsedOther gameJamId
    multiplayerOptions { isMultiplayer supportsInstantJoin hasModeratedChat supportsPrivateLobby instantJoinLaunchesInPrivateLobby minLobbySize maxLobbySize }
    game { id rawLeaderboardOptions leaderboardGuide { locale text } }
    gameBuilds { ${BUILD_FIELDS} } } } }`,
  update: 'mutation developerSubmissionUpdate($input: DeveloperSubmissionUpdateInput!) { developerSubmissionUpdate(input: $input) { id gameBuilds { id status createdAt } } }',
};

// ───────── вход ─────────
/** Читает вход Firebase из IndexedDB открытой страницы кабинета. Та же функция — в мосте (background.js). */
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

/** Окно программы (вход сделан в нём): открыть кабинет невидимо и прочитать вход. */
async function appAuth(conf) {
  const w = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { partition: conf.partition, sandbox: true } });
  w.webContents.setUserAgent(C.UA);
  try {
    await Promise.race([w.loadURL(PORTAL + '/games').catch(() => {}), C.sleep(30000)]);
    let r = { error: 'нет входа' };
    for (let i = 0; i < 12; i++) { // страница при загрузке сама обновляет просроченный токен
      await C.sleep(2500);
      r = await w.webContents.executeJavaScript(`(${readFirebaseAuth.toString()})()`).catch(e => ({ error: e.message }));
      if (r.accessToken && r.expiresAt > Date.now() + 10 * 60 * 1000) break;
    }
    return r;
  } finally { if (!w.isDestroyed()) w.destroy(); }
}

async function getAuth(conf, platforms) {
  const r = conf.mode === 'chrome'
    ? await platforms.chromeTask({ type: 'pf-firebase', url: PORTAL + '/games', profile: conf.profile }, 120000).then(x => x.error ? x : (x.auth || { error: 'пустой ответ' }))
    : await appAuth(conf);
  const where = conf.mode === 'chrome' ? `Chrome (профиль «${platforms.profileTitle(conf.account.profile)}»)` : 'окне программы';
  if (r.error && /scripting|Cannot access|Unknown task/i.test(r.error)) throw new Error('CrazyGames: расширение-мост устарело — перезапусти Chrome или обнови расширение в chrome://extensions (нужна версия с доступом к странице кабинета)');
  if (!r.accessToken) throw new Error(`Нет входа в CrazyGames в ${where} (${r.error || 'нет токена'}). Войди в developer.crazygames.com и повтори`);
  if (r.expiresAt && r.expiresAt < Date.now() + 2 * 60 * 1000) throw new Error(`Вход в CrazyGames в ${where} просрочен: открой developer.crazygames.com, чтобы он обновился, и повтори`);
  return r;
}

// ───────── запросы ─────────
async function http(auth, method, url, { json, timeout = 60000 } = {}) {
  const r = await fetch(url, {
    method,
    headers: { authorization: 'Bearer ' + auth.accessToken, 'content-type': 'application/json', origin: PORTAL, referer: PORTAL + '/', 'user-agent': C.UA },
    body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(timeout),
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (r.status === 401 || r.status === 403) { const e = new Error('CrazyGames: вход не принят (HTTP ' + r.status + ') — открой developer.crazygames.com и повтори'); e.status = r.status; throw e; }
  if (!r.ok) throw new Error(`CrazyGames ${url.replace(GRAPH, '')}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return data;
}

async function gql(auth, op, variables) {
  if (!OPS[op]) throw new Error('запрос не разрешён');
  const j = await http(auth, 'POST', GRAPH + '/', { json: { query: OPS[op], variables }, timeout: 120000 });
  if (j && Array.isArray(j.errors) && j.errors.length) {
    const msg = j.errors.map(e => e.message).join('; ');
    if (/auth|login|unauthenticated|not logged/i.test(msg)) { const e = new Error('CrazyGames: вход не принят — ' + msg); e.status = 401; throw e; }
    throw new Error('CrazyGames: ' + msg);
  }
  return j && j.data;
}

// ───────── игра ─────────
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function resolveGame(job, conf, auth, platforms) {
  const a = conf.account;
  const list = ((await gql(auth, 'list')) || {}).me;
  const subs = (list && list.submissions) || [];
  const want = String(job.game || '').trim();
  let hit = null;
  if (want) {
    const id = (want.match(UUID) || [])[0];
    hit = subs.find(s => s.id === id) || subs.find(s => s.slug === want || C.norm(s.gameName) === C.norm(want)) ||
      (/^\d+$/.test(want) ? null : C.matchByName(subs, want, s => [s.gameName, s.slug]));
    if (!hit) throw new Error(`В CrazyGames (аккаунт ${a.name}) нет игры «${want}». Игры: ${subs.map(s => `${s.gameName} — ${s.id}`).join('; ') || 'нет'}`);
  } else {
    const known = C.remembered(job, a);
    hit = (known && subs.find(s => s.id === known)) || C.matchByName(subs, C.projectName(job), s => [s.gameName, s.slug]);
    if (!hit) throw new Error(`Не нашёл игру «${C.projectName(job)}» в CrazyGames (аккаунт ${a.name}). Укажи --game <id или ссылка>. Игры: ${subs.map(s => `${s.gameName} — ${s.id}`).join('; ') || 'нет'}`);
  }
  C.remember(job, a, platforms, hit.id);
  const sub = ((await gql(auth, 'get', { id: hit.id })) || {}).me.submission;
  if (!sub) throw new Error('CrazyGames не отдал игру ' + hit.id);
  return sub;
}

const latest = builds => [...(builds || [])].sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt)))[0];

/** Вход мутации — как собирает кабинет (Kr/qr в его коде) из текущей версии и деталей игры. */
function updateInput(sub, b, gameFiles) {
  const mobile = !!b.iosFriendly || !!b.androidFriendly;
  const save = (b.unityConfig && b.unityConfig.saveFileNames) || [];
  const guide = ((sub.game && sub.game.leaderboardGuide) || []).find(x => x.locale === 'en_US');
  const input = {
    id: sub.id, updateStep: 'baseInfo',
    gameName: String(sub.gameName || '').trim(), hasIAP: !!b.hasIap, hasLeaderboard: !!b.hasLeaderboard,
    leaderboardOptions: (sub.game && sub.game.rawLeaderboardOptions) ?? null, leaderboardGuide: guide ? guide.text : null,
    isChromebookFriendly: !!b.chromebookFriendly, platformAudioMuteSupported: !!b.platformAudioMuteSupported,
    gameLoaderType: b.loaderType, fullscreen: b.fullscreen, isIOSFriendly: !!b.iosFriendly, isAndroidFriendly: !!b.androidFriendly,
    orientation: mobile && b.mobileOrientation ? b.mobileOrientation : null,
    gameFiles, apsDetail: { progressType: (b.apsConfig && b.apsConfig.progressType) || 'NO' },
    allowEmbed: !!b.allowEmbed,
  };
  if (save.length) input.unitySaveFileNames = save.slice(0, 1);
  if (sub.multiplayerOptions) input.multiplayerOptions = sub.multiplayerOptions;
  if (sub.gameJamId) input.gameJamId = sub.gameJamId;
  if (sub.categoryId) {
    // кабинет присылает детали игры вместе с файлами, когда категория уже выбрана — иначе они бы сбросились
    Object.assign(input, {
      description: sub.description ?? undefined, controls: sub.controls ?? undefined, marketingCreativesUrl: sub.marketingCreativesUrl ?? undefined,
      playStoreLink: sub.playStoreLink ?? undefined, appStoreLink: sub.appStoreLink ?? undefined, steamStoreLink: sub.steamStoreLink ?? undefined,
      categoryId: sub.categoryId, tagIds: sub.tagIds ?? undefined, toolsUsed: sub.toolsUsed ?? undefined, toolsUsedOther: sub.toolsUsedOther ?? undefined,
      playStoreDownloads: sub.playStoreDownloads || undefined, appStoreDownloads: sub.appStoreDownloads || undefined, steamDownloads: sub.steamDownloads || undefined,
    });
  }
  return input;
}

// ───────── файлы ─────────
async function uncompressedSize(file, encoding, size) {
  const dec = encoding === 'gzip' ? zlib.createGunzip() : encoding === 'br' ? zlib.createBrotliDecompress() : null;
  if (!dec) return size;
  let n = 0;
  await pipeline(fs.createReadStream(file), dec, new Writable({ write(chunk, _e, cb) { n += chunk.length; cb(); } }));
  return n;
}

async function uploadFiles(auth, files, progress) {
  const out = new Array(files.length);
  let next = 0, done = 0, bytes = 0;
  const total = files.reduce((s, f) => s + f.size, 0);
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const f = files[i];
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const [p] = await http(auth, 'POST', GRAPH + '/upload/request-presigned-url', { json: [{ path: f.path, name: f.path.split('/').pop() }] });
          if (!p || !p.presignedUrl) throw new Error('CrazyGames не выдал адрес для ' + f.path);
          const headers = { 'If-None-Match': '*' };
          if (p.type) headers['Content-Type'] = p.type;
          if (p.encoding) headers['Content-Encoding'] = p.encoding;
          const put = await fetch(p.presignedUrl, { method: 'PUT', headers, body: await fs.openAsBlob(f.file), signal: AbortSignal.timeout(15 * 60 * 1000) });
          if (!put.ok) throw new Error(`хранилище CrazyGames не приняло ${f.path}: HTTP ${put.status} ${(await put.text()).slice(0, 150)}`);
          const real = await uncompressedSize(f.file, p.encoding, f.size);
          const ok = await http(auth, 'POST', GRAPH + '/upload/check-presigned-url-upload', { json: { filePath: f.path, uncompressedSize: real, presignedUrl: p.presignedUrl } });
          if (!ok || !ok.uploadId) throw new Error('CrazyGames не подтвердил файл ' + f.path);
          out[i] = { path: ok.fileName || f.path, size: ok.size ?? f.size, uploadId: ok.uploadId };
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          if (e.status === 401 || e.status === 403) throw e;
          await C.sleep(2000 * (attempt + 1));
        }
      }
      if (lastErr) throw lastErr;
      done++; bytes += f.size;
      progress(`CrazyGames: загружено ${done} из ${files.length} файлов (${C.mb(bytes)} из ${C.mb(total)})`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, files.length) }, worker));
  return out;
}

// ───────── загрузка ─────────
async function upload({ job, conf, platforms, progress }) {
  const build = await C.prepareDir(job.build, 'CrazyGames', 'cgh-crazygames-');
  try {
    const files = C.listFiles(build.dir).filter(f => !IGNORED.some(re => re.test(f.path)));
    const counted = files.filter(f => !NOT_COUNTED.some(re => re.test(f.path.split('/').pop()))).reduce((s, f) => s + f.size, 0);
    if (files.length > MAX_FILES) throw new Error(`CrazyGames: в билде ${files.length} файлов, можно не больше ${MAX_FILES}`);
    if (counted > MAX_BYTES) throw new Error(`CrazyGames: билд ${C.mb(counted)}, можно не больше 250 МБ`);

    progress('CrazyGames: беру вход');
    const auth = await getAuth(conf, platforms);
    const sub = await resolveGame(job, conf, auth, platforms);
    const base = latest(sub.gameBuilds);
    const title = `${sub.gameName} (${sub.id})`;
    if (!base) throw new Error(`CrazyGames: у игры ${title} ещё нет ни одной версии — первую загрузи в кабинете`);
    if (base.loaderType === 'iframe') throw new Error(`CrazyGames: игра ${sub.gameName} подключена ссылкой (iframe), а не файлами`);
    updateInput(sub, base, []); // настройки последней версии читаются — до загрузки, а не после
    const checked = `вход, игра и билд в порядке: ${files.length} файлов, ${C.mb(files.reduce((s, f) => s + f.size, 0))}`;
    if (sub.status === 'REJECTED') throw new Error(`CrazyGames: игра ${sub.gameName} отклонена — кабинет не даёт загружать в неё новые версии (${checked})`);
    if (sub.status === 'DRAFT') throw new Error(`CrazyGames: игра ${sub.gameName} ещё не отправлена (черновик заявки) — файлы такой игры меняются в кабинете на шаге «Upload your game» (${checked})`);
    const page = `${PORTAL}/games/${sub.id}?tab=versions`;
    if (job.dryRun) {
      return {
        dryRun: true, game: title, url: page,
        version: `новая версия из ${files.length} файлов (${C.mb(files.reduce((s, f) => s + f.size, 0))}), настройки как у версии ${base.id} (${base.loaderType}, ${base.status})`,
      };
    }

    const before = new Set((sub.gameBuilds || []).map(b => b.id));
    const gameFiles = await uploadFiles(auth, files, progress);
    progress('CrazyGames: сохраняю новую версию');
    const res = await gql(auth, 'update', { input: updateInput(sub, base, gameFiles) });
    const builds = (res && res.developerSubmissionUpdate && res.developerSubmissionUpdate.gameBuilds) || [];
    const made = latest(builds.filter(b => !before.has(b.id)));
    if (!made) throw new Error(`CrazyGames принял файлы, но новой версии не видно — проверь вкладку Game Versions: ${page}`);
    return { url: page, version: `${made.id} (${made.status})`, game: sub.gameName };
  } finally {
    C.removeDir(build.temp);
  }
}

module.exports = { modes: ['chrome', 'app'], upload, _test: { updateInput, readFirebaseAuth, OPS } };
