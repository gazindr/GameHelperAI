'use strict';
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, screen, shell, clipboard } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const store = require('./src/store');
const icons = require('./src/icons');
const importer = require('./src/importer');
const { Monitors, loadAll: loadMonitors, findCli } = require('./src/monitors');
const R = require('./reporter/cgh');
const { Telegram } = require('./src/telegram');
const { Presence, DEFAULT_SITES, normSite } = require('./src/presence');
const { AfterWork } = require('./src/afterwork');
const { Bridge, PORT: BRIDGE_PORT } = require('./src/bridge');
const claudeApp = require('./src/claudeapp');
const { Updater } = require('./src/updater');
const setup = require('./src/setup');
const { Platforms } = require('./src/platforms');
const { Runner, resumable } = require('./src/runner');
const CONTINUE_TEXT = 'Продолжай';
const { Remote } = require('./src/remote');
const { Wake } = require('./src/wake');

/** Открыть адрес(а) именно в Chrome пользователя (а не в браузере по умолчанию), в нужном профиле. */
function openInChrome(url, profile) {
  const urls = Array.isArray(url) ? url : [url];
  const local = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  const exe = candidates.find(p => fs.existsSync(p));
  if (!exe) { if (/^https:/.test(urls[0])) shell.openExternal(urls[0]); return false; }
  const args = profile ? ['--profile-directory=' + profile, ...urls] : urls;
  spawn(exe, args, { detached: true, stdio: 'ignore' }).unref();
  return true;
}

const START_HIDDEN = process.argv.includes('--hidden');
const SCREENSHOT = (process.argv.find(a => a.startsWith('--screenshot=')) || '').split('=')[1];

const APP_NAME = 'GameHelperAI';
const LEGACY_ID = 'ClaudeGameHelper'; // так программа называлась раньше
app.setName(APP_NAME);
// данные Electron (вход в Яндекс и т.п.) остаются в старой папке, если она уже есть
const LEGACY_USER_DATA = path.join(app.getPath('appData'), 'claude-game-helper');
if (fs.existsSync(LEGACY_USER_DATA)) app.setPath('userData', LEGACY_USER_DATA);
app.setAppUserModelId(APP_NAME);
if (!SCREENSHOT && !app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let tray = null;
let win = null;
let quitting = false;
let cfg = store.loadConfig();
let model = null;
let prevSessions = null; // id → {status,text}
let prevMonitors = null; // id → последнее состояние (без «checking»)
let monitors = null;
let telegram = null;
let presence = null;
let afterWork = null;
let bridge = null;
let bridgeWasConnected = false;
let updater = null;
let agents = []; // подключение к Claude Code / Codex / Cursor
let platforms = null; // вход на площадки и автозагрузка билдов
let runner = null;    // ходы агентов, запущенные программой (из окна или Telegram)
let remote = null;    // задачи из Telegram
let wake = null;      // голосовые команды с кодовым словом
const toasts = [];

const STATUS_LABEL = {
  needs: 'Нужно твоё действие', working: 'В работе', done: 'Готово', error: 'Ошибка', idle: 'Ожидает',
};

// ───────────────────────── icons ─────────────────────────

const trayImages = {};
function trayImage(status, badge = false) {
  const k = status + (badge ? '+badge' : '');
  if (!trayImages[k]) {
    const img = nativeImage.createEmpty();
    img.addRepresentation({ scaleFactor: 1, buffer: icons.trayIcon(status, 16, badge) });
    img.addRepresentation({ scaleFactor: 1.5, buffer: icons.trayIcon(status, 24, badge) });
    img.addRepresentation({ scaleFactor: 2, buffer: icons.trayIcon(status, 32, badge) });
    trayImages[k] = img;
  }
  return trayImages[k];
}

function ensureAppIcon() {
  const dir = path.join(__dirname, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const ico = path.join(dir, 'icon.ico');
  const png = path.join(dir, 'icon.png');
  if (!fs.existsSync(ico)) fs.writeFileSync(ico, icons.appIconICO());
  if (!fs.existsSync(png)) fs.writeFileSync(png, icons.appIconPNG(256));
  return png;
}

// ───────────────────────── state ─────────────────────────

/** Ссылка, которая открывает сессию в её программе: Claude (сессия), Codex (тред), Cursor (папка проекта). */
function openLink(s, force = false) {
  const agent = s.agent || 'claude';
  // id треда Codex бывает и UUID, и вида thr_…; cwd-… — наша запасная сессия без хуков, её не открыть
  if (agent === 'codex') return /^(?!cwd-)[A-Za-z0-9_-]{6,}$/.test(s.id || '') ? 'codex://threads/' + s.id : null;
  if (agent === 'cursor') {
    const p = String(s.projectPath || s.cwd || '').replace(/\\/g, '/');
    return /^[A-Za-z]:\//.test(p) || p.startsWith('/') ? 'cursor://file/' + encodeURI(p) : null;
  }
  return claudeApp.deepLink(force ? claudeApp.desktopId(s.id, { force: true }) : s.desktopId);
}
const AGENT_NAME = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor' };

function refresh() {
  let sessions;
  try { sessions = store.loadSessions(); } catch { return; }
  for (const s of sessions) {
    try { if ((s.agent || 'claude') === 'claude') s.desktopId = claudeApp.desktopId(s.id); } catch {}
    try { s.openable = !!openLink(s); } catch {}
    s.resumable = resumable(s);
  }
  model = store.buildModel(sessions, cfg);
  // своё название проекта — и в уведомлениях, и в Telegram
  for (const s of sessions) { const n = cfg.names && cfg.names[store.projectKeyOf(s)]; if (n) s.project = n; }
  model.monitors = loadMonitors().sort((a, b) => (b.builtin ? 1 : 0) - (a.builtin ? 1 : 0) || String(a.title).localeCompare(b.title));
  const monAttention = model.monitors.some(m => m.state === 'login' || m.state === 'alert');
  if (monAttention && model.overall !== 'needs') model.overall = 'needs';
  else if (model.monitors.some(m => m.state === 'ok') && (model.overall === 'idle' || model.overall === 'working')) model.overall = 'done';
  detectChanges(sessions);
  detectMonitorChanges(model.monitors);
  if (afterWork) afterWork.tick(false);
  updateTray();
  if (win && !win.isDestroyed()) win.webContents.send('state', publicState());
}

function publicState() {
  return {
    ...model,
    settings: { notifications: cfg.notifications, sound: cfg.sound, autostart: cfg.autostart, notifyDone: cfg.notifyDone, cleanupDays: cfg.cleanupDays },
    telegram: telegram ? telegram.publicState() : { configured: false },
    bridge: bridge ? bridge.publicState() : { connected: false },
    update: updater ? updater.publicState() : null,
    agents,
    platforms: platforms ? platforms.publicState() : [],
    monitorConfigs: monitors ? monitors.publicConfigs() : [],
    aiEngines: monitors ? monitors.engines() : [], // для монитора «Спросить ИИ»: Claude Code / Codex
    runs: runner ? runner.publicState() : [],       // ходы, запущенные программой
    wake: wake ? wake.publicState() : null,         // кодовое слово
    afterWork: afterWork ? afterWork.publicState() : null, // «выключить компьютер после сессии»
    worktime: presence ? { days: presence.stats(30), browser: presence.browserState() } : null, // сколько ты работал по дням
  };
}

/** Перерисовать окно без пересборки модели (прогресс обновления и т.п.). */
function pushState() {
  if (model && win && !win.isDestroyed()) win.webContents.send('state', publicState());
}

/** Текст для команды /status в Telegram. */
function statusSummary() {
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (!model) return 'Нет данных';
  const out = [];
  const block = (title, list) => {
    if (!list.length) return;
    out.push(`<b>${title}</b>`);
    for (const p of list.slice(0, 10)) out.push(`• <b>${esc(p.name)}</b> — ${esc(p.text)}`);
    out.push('');
  };
  block('🟠 Ждут тебя', model.projects.filter(p => p.status === 'needs' || p.status === 'error'));
  block('🔵 В работе', model.projects.filter(p => p.status === 'working'));
  block('🟢 Готово, ещё не смотрел', model.projects.filter(p => p.status === 'done' && p.unseen));
  for (const m of model.monitors || []) {
    const e = m.state === 'ok' ? '🟢' : m.state === 'wait' || m.state === 'checking' ? '📡' : '🟠';
    out.push(`${e} <b>${esc(m.title)}</b>: ${esc(m.text)}`);
  }
  return out.join('\n').trim() || 'Всё спокойно: никто ничего не ждёт и ничего не делает.';
}

function detectChanges(sessions) {
  const next = new Map(sessions.map(s => [s.id, { status: s.status, text: s.text, updatedAt: s.updatedAt, reportedAt: s.reportedAt }]));
  if (prevSessions) {
    for (const s of sessions) {
      const prev = prevSessions.get(s.id);
      if (s.ended || s.quiet || (cfg.muted && cfg.muted[s.projectKey])) continue;
      const becameNeeds = (s.status === 'needs' || s.status === 'error') &&
        (!prev || prev.status !== s.status || prev.text !== s.text);
      // «готово» от повторяющихся задач (cron) и из импорта не уведомляем — это шум
      // агент сам доложил «готово» (cgh set) — это новый результат, даже если и до этого было «готово»:
      // без работающих хуков (Codex их не запустил) статус «в работе» не ставится и иначе уведомления нет
      const agentReported = s.source === 'claude' && !!s.reportedAt && (!prev || prev.reportedAt !== s.reportedAt);
      const becameDone = s.status === 'done' && (agentReported || (prev && prev.status !== 'done')) &&
        !s.recurring && s.source !== 'import' && s.source !== 'user';
      if (becameNeeds || becameDone) {
        if (becameNeeds || cfg.notifyDone) notify(s);
        // задачу из Telegram сопровождает сам запуск (отвечает на твоё сообщение) — не дублируем
        if (telegram && !(runner && runner.ownsTelegram(s.id))) {
          telegram.notify({ kind: 'session', id: s.id, status: s.status, project: s.project, text: s.text, title: s.title, at: s.updatedAt, resumable: resumable(s) });
        }
      }
    }
  }
  prevSessions = next;
}

/** Отложенное сообщение ещё имеет смысл: статус не сменился и «готово» ты не открывал. */
function telegramStillRelevant(ev) {
  if (ev.kind === 'monitor') return prevMonitors ? prevMonitors.get(ev.id) === ev.state : true;
  const cur = prevSessions && prevSessions.get(ev.id);
  if (!cur) return false; // сессию убрали из списка
  if (cur.status !== ev.status || cur.text !== ev.text) return false;
  if (ev.status === 'done' && (cfg.seen[ev.id] || 0) >= (ev.at || 0)) return false;
  return true;
}

const MON_TOAST = {
  ok: { status: 'done', label: 'Доступно' },
  login: { status: 'needs', label: 'Нужен вход' },
  alert: { status: 'needs', label: 'Внимание' },
};

function detectMonitorChanges(list) {
  const next = new Map(prevMonitors || []);
  for (const m of list) {
    if (m.state === 'checking') continue;
    const prev = prevMonitors && prevMonitors.get(m.id);
    if (prevMonitors && prev !== m.state && MON_TOAST[m.state]) {
      const t = MON_TOAST[m.state];
      notify({ status: t.status, label: (m.labels && m.labels[m.state]) || t.label, text: m.text, project: m.title, projectKey: 'monitor:' + m.id,
        monitorId: m.id, monitorState: m.state });
      if (telegram) telegram.notify({ kind: 'monitor', id: m.id, state: m.state, project: m.title + (m.subtitle ? ' · ' + m.subtitle : ''), text: m.text, at: m.checkedAt });
    }
    next.set(m.id, m.state);
  }
  prevMonitors = next;
}

let watchTimer = null;
function scheduleRefresh() {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(refresh, 120);
}

function startWatching() {
  store.ensureDirs();
  fs.mkdirSync(R.MON_DIR, { recursive: true });
  for (const dir of [store.SESS_DIR, R.MON_DIR]) {
    try { fs.watch(dir, { persistent: true }, scheduleRefresh); } catch (e) { /* остаётся опрос */ }
  }
  setInterval(refresh, 5000);
  // сессии без хуков (открытые до установки) подтягиваем из транскриптов
  setInterval(runImport, 60000);
}

function runImport() {
  try { if (importer.importAll()) scheduleRefresh(); } catch (e) { console.error('import', e); }
}

// ───────────────────────── tray ─────────────────────────

function trayTooltip() {
  const c = model ? model.counts : {};
  const parts = [];
  if (c.needs) parts.push(`${c.needs} ждут тебя`);
  if (c.error) parts.push(`${c.error} с ошибкой`);
  if (c.working) parts.push(`${c.working} в работе`);
  if (c.done) parts.push(`${c.done} готово`);
  if (c.unseen) parts.push(`${c.unseen} ${c.unseen === 1 ? 'новое' : 'новых'} — не смотрел`);
  return APP_NAME + (parts.length ? '\n' + parts.join(' · ') : '\nВсё спокойно');
}

function unseenCount() { return model && model.counts ? model.counts.unseen || 0 : 0; }

function updateTray() {
  updateOverlay();
  if (!tray) return;
  const overall = model ? model.overall : 'idle';
  // зелёная точка в углу, если готовое не смотрел, а основной цвет уже занят другим статусом
  tray.setImage(trayImage(overall, unseenCount() > 0 && overall !== 'done'));
  tray.setToolTip(trayTooltip());
  tray.setContextMenu(buildTrayMenu());
}

function buildTrayMenu() {
  const items = [{ label: 'Открыть', click: () => showWindow() }];
  const up = updater && updater.publicState();
  if (up && up.status === 'available') items.push({ label: `⬆  Обновить до версии ${up.latest}`, click: () => { showWindow(); updater.install(); } });
  items.push({ type: 'separator' });
  const top = model ? model.projects.slice(0, 8) : [];
  for (const p of top) {
    const mark = { needs: '🟠', working: '🔵', done: '🟢', error: '🔴', idle: '⚪' }[p.status] || '⚪';
    const fresh = p.unseen && !p.muted ? '  • новое' : '';
    items.push({ label: `${mark}  ${p.name} — ${STATUS_LABEL[p.status]}${fresh}`, click: () => showWindow(p.key) });
  }
  if (top.length) items.push({ type: 'separator' });
  items.push(
    { label: 'Уведомления', type: 'checkbox', checked: cfg.notifications, click: m => setSetting('notifications', m.checked) },
    { label: 'Звук', type: 'checkbox', checked: cfg.sound, click: m => setSetting('sound', m.checked) },
    { label: 'Запускать вместе с Windows', type: 'checkbox', checked: cfg.autostart, click: m => setSetting('autostart', m.checked) },
    { type: 'separator' },
    { label: 'Выход', click: () => { quitting = true; app.quit(); } },
  );
  return Menu.buildFromTemplate(items);
}

// ───────────────────────── window ─────────────────────────

/** Значок на кнопке программы в панели задач: зелёная точка, пока есть непросмотренное «Готово». */
let overlayOn = null;
function updateOverlay() {
  if (!win || win.isDestroyed() || process.platform !== 'win32') return;
  const n = unseenCount();
  const on = n > 0;
  if (on === overlayOn) return;
  overlayOn = on;
  win.setOverlayIcon(on ? trayImage('done') : null, on ? `Готово, не смотрел: ${n}` : '');
}

function createWindow() {
  const b = cfg.bounds || {};
  win = new BrowserWindow({
    width: b.width || 500,
    height: b.height || 760,
    x: b.x, y: b.y,
    minWidth: 400,
    minHeight: 460,
    show: false,
    backgroundColor: '#0d0e12',
    icon: ensureAppIcon(),
    title: APP_NAME,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d0e12', symbolColor: '#8b90a0', height: 44 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', e => {
    if (!quitting && !SCREENSHOT) { e.preventDefault(); win.hide(); }
  });
  const saveBounds = () => {
    if (!win.isMinimized() && !win.isMaximized()) { cfg.bounds = win.getBounds(); persist(); }
  };
  win.on('resized', saveBounds);
  win.on('moved', saveBounds);
  win.webContents.on('did-finish-load', () => win.webContents.send('state', publicState()));
  overlayOn = null;
  win.on('show', () => { overlayOn = null; updateOverlay(); if (updater) updater.checkSoon(); });
  win.on('focus', () => { if (updater) updater.checkSoon(); }); // зашёл в программу — проверить обновление
}

function showWindow(focusKey) {
  if (!win || win.isDestroyed()) createWindow();
  const doShow = () => {
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
    if (focusKey) win.webContents.send('focus-project', focusKey);
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', doShow); else doShow();
}

// ───────────────────────── toasts ─────────────────────────

const TOAST_W = 384, TOAST_H = 112, TOAST_GAP = 10, TOAST_MAX = 4;

function notify(s) {
  // force — ответ на голосовую команду: показываем всегда, даже если окно программы открыто
  if (!cfg.notifications && !s.force) return;
  if (!s.force && win && win.isVisible() && win.isFocused()) return; // и так всё видно
  const payload = {
    status: s.status,
    label: s.label || STATUS_LABEL[s.status],
    project: s.project,
    text: s.text,
    key: s.projectKey,
    sound: cfg.sound,
    sessionId: s.monitorId ? undefined : s.id, // у сессий агентов: клик откроет её в Claude / Codex / Cursor
    monitorId: s.monitorId,
    monitorState: s.monitorState,
  };
  // удержание уведомления — ответить этой сессии голосом (если её можно продолжить)
  if (payload.sessionId) {
    let rec = null;
    try { rec = R.loadSession(payload.sessionId); } catch {}
    if (rec && resumable(rec)) payload.voice = telegram && telegram.sttKey() ? 'ok' : 'nokey';
  }
  payload.hint = toastHint(payload) + (payload.voice ? ' · удерживай — ответить голосом' : '');
  while (toasts.length >= TOAST_MAX) closeToast(toasts[0]);
  const t = new BrowserWindow({
    width: TOAST_W, height: TOAST_H,
    frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  t.setAlwaysOnTop(true, 'screen-saver');
  t.payload = payload;
  toasts.push(t);
  layoutToasts();
  t.loadFile(path.join(__dirname, 'renderer', 'toast.html'));
  t.webContents.once('did-finish-load', () => { t.webContents.send('toast', payload); t.showInactive(); });
  t.on('closed', () => {
    const i = toasts.indexOf(t);
    if (i >= 0) toasts.splice(i, 1);
    layoutToasts();
  });
  return t;
}

/** Уведомление о голосовой команде: одно, следующее заменяет предыдущее («Слушаю» → «Распознаю» → «Взялся»). */
let wakeToastWin = null;
function wakeToast(status, label, text) {
  if (wakeToastWin && !wakeToastWin.isDestroyed()) closeToast(wakeToastWin);
  wakeToastWin = notify({ force: true, status, label, text, project: 'Голосовая команда', projectKey: null, monitorId: 'wake' });
}

/** Что откроет клик по уведомлению — подсказка при наведении. */
function toastHint(p) {
  if (p.monitorId === 'afterwork') return 'Нажми — отменить';
  if (p.sessionId) {
    const s = R.loadSession(p.sessionId);
    let link = null;
    try { link = s && openLink(s); } catch {}
    if (link) return AGENT_NAME[s.agent] ? 'Открыть в ' + AGENT_NAME[s.agent] : 'Открыть сессию';
  }
  if (p.monitorId) {
    const m = cfg.monitors.find(x => x.id === p.monitorId);
    if (m && m.type === 'page' && p.monitorState === 'alert') return 'Открыть страницу';
  }
  return 'Открыть ' + APP_NAME;
}

/**
 * Клик по уведомлению: сессию агента — сразу в её программе (Claude / Codex / Cursor) и отметить
 * как просмотренную; сработавший монитор — отметить «Понятно» (страницу сайта — ещё и открыть).
 * Если открыть негде — показать окно программы.
 */
async function openFromToast(p) {
  if (p.monitorId === 'afterwork') { // уведомление «компьютер выключится» — нажатие отменяет
    if (afterWork && afterWork.publicState() && afterWork.publicState().phase === 'countdown') afterWork.cancel();
    return showWindow();
  }
  if (p.sessionId) {
    const s = R.loadSession(p.sessionId);
    let link = null;
    try { link = s && openLink(s, true); } catch {}
    markSeen([p.sessionId]);
    if (link) {
      try { await shell.openExternal(link); return; } catch (e) { console.error('toast open', e.message); }
    }
    return showWindow(p.key);
  }
  if (p.monitorId && monitors) {
    const m = cfg.monitors.find(x => x.id === p.monitorId);
    if (m && p.monitorState === 'alert' && (m.type === 'page' || m.type === 'ai')) {
      monitors.ack(m.id);
      refresh();
      if (m.type === 'page' && /^https?:\/\//.test(m.url || '')) { shell.openExternal(m.url); return; }
    }
  }
  showWindow(p.key);
}

function layoutToasts() {
  const wa = screen.getPrimaryDisplay().workArea;
  let y = wa.y + wa.height - 12;
  for (let i = toasts.length - 1; i >= 0; i--) {
    const t = toasts[i];
    if (t.isDestroyed()) continue;
    y -= TOAST_H;
    t.setBounds({ x: wa.x + wa.width - TOAST_W - 12, y, width: TOAST_W, height: TOAST_H });
    y -= TOAST_GAP;
  }
}

function closeToast(t) {
  if (t && !t.isDestroyed()) t.close();
  const i = toasts.indexOf(t);
  if (i >= 0) toasts.splice(i, 1);
}

// ───────────────────────── settings & actions ─────────────────────────

function persist() { try { store.saveConfig(cfg); } catch (e) { console.error('config не сохранён:', e.message); } }

function applyAutostart() {
  const args = app.isPackaged ? ['--hidden'] : [path.resolve(__dirname), '--hidden'];
  // убрать автозапуск под старым именем, чтобы не было двух записей
  app.setLoginItemSettings({ openAtLogin: false, name: LEGACY_ID, path: process.execPath, args });
  app.setLoginItemSettings({ openAtLogin: cfg.autostart, name: APP_NAME, path: process.execPath, args });
}

function setSetting(key, value) {
  cfg[key] = value;
  persist();
  if (key === 'autostart') applyAutostart();
  refresh();
}

function hideSessions(list) {
  cfg.hidden = cfg.hidden || {};
  for (const s of list) cfg.hidden[s.id] = s.updatedAt || Date.now();
  persist(); refresh();
}

function markSeen(ids) {
  const now = Date.now();
  for (const id of ids) cfg.seen[id] = now;
  // не копим ключи удалённых сессий
  const alive = new Set(store.loadSessions().map(s => s.id));
  for (const id of Object.keys(cfg.seen)) if (!alive.has(id)) delete cfg.seen[id];
  persist();
  refresh();
}

ipcMain.handle('state:get', () => (model ? publicState() : null));

ipcMain.handle('action', async (e, a) => {
  switch (a && a.type) {
    case 'tg-set-token':
      return telegram ? telegram.setToken(a.token) : { ok: false, error: 'Программа ещё запускается' };
    case 'tg-test':
      return telegram ? telegram.test() : { ok: false };
    case 'tg-disconnect':
      if (telegram) telegram.disconnect();
      return { ok: true };
    case 'tg-pref':
      if (telegram) telegram.setPref(a.key, a.value);
      return { ok: true };
    case 'tg-open-botfather':
      shell.openExternal('https://t.me/BotFather');
      return { ok: true };
    case 'tg-open-link': {
      const link = telegram && telegram.publicState().pairLink;
      if (link && /^https:\/\/t\.me\/\w+\?start=\d{6}$/.test(link)) shell.openExternal(link);
      return { ok: !!link };
    }
    case 'open-folder':
      if (a.path) shell.openPath(a.path.replace(/\//g, path.sep));
      break;
    case 'tg-remote':
      if (telegram) telegram.setRemote(a.patch || {});
      return { ok: true };
    case 'tg-stt-key': {
      if (!telegram) return { ok: false };
      const key = String(a.key || '').trim();
      if (key && !require('./src/stt').looksLikeKey(a.provider, key)) {
        return { ok: false, error: a.provider === 'groq' ? 'Ключ Groq начинается с gsk_ — скопируй его целиком' : 'Ключ OpenAI начинается с sk- — скопируй его целиком' };
      }
      try { telegram.setSttKey(a.provider, key); } catch (e) { return { ok: false, error: 'Не смог сохранить ключ: ' + e.message }; }
      return { ok: true };
    }
    case 'tg-stt-page': {
      const p = require('./src/stt').PROVIDERS[a.provider];
      if (p) shell.openExternal(p.keysPage);
      return { ok: !!p };
    }
    case 'task-start': {
      // задача из окна программы: новая сессия в проекте или сообщение в существующую
      if (!runner) return { ok: false, error: 'Программа ещё запускается' };
      let cwd = null, agent = a.agent === 'codex' ? 'codex' : 'claude', resumeId = null;
      if (a.sessionId) {
        const s = R.loadSession(a.sessionId);
        if (!s || !resumable(s)) return { ok: false, error: 'Эту сессию нельзя продолжить из программы' };
        cwd = s.cwd || s.projectPath; agent = s.agent || 'claude'; resumeId = s.id;
      } else {
        const p = model && model.projects.find(x => x.key === a.key);
        cwd = p && p.path;
      }
      try {
        await runner.start({ agent, cwd, prompt: a.text, resumeId, origin: { kind: 'app' } });
        return { ok: true };
      } catch (e) { return { ok: false, error: e.message }; }
    }
    case 'continue': {
      // «Продолжить»: отправить в сессию «Продолжай» (force — даже если программа считает, что она ещё работает)
      const s = R.loadSession(a.id);
      if (!s) return { ok: false, error: 'Сессия не найдена' };
      if (runner && resumable(s)) {
        try {
          await runner.start({ agent: s.agent || 'claude', cwd: s.cwd || s.projectPath, prompt: CONTINUE_TEXT, resumeId: s.id, origin: { kind: 'app' }, force: !!a.force });
          markSeen([s.id]);
          return { ok: true };
        } catch (e) { return { ok: false, error: e.message }; }
      }
      const link = openLink(s, true);
      if (!link) return { ok: false, error: 'Эту сессию нельзя продолжить из программы' };
      clipboard.writeText(CONTINUE_TEXT);
      markSeen([s.id]);
      await shell.openExternal(link);
      return { ok: true, clip: true };
    }
    case 'wake-enable':
      return wake ? wake.setEnabled(a.value) : { ok: false };
    case 'wake-word':
      return wake ? wake.setWord(a.word) : { ok: false };
    case 'wake-train':
      return wake ? wake.train() : { ok: false };
    case 'wake-forget':
      if (wake) wake.forgetVariants();
      return { ok: true };
    case 'run-stop':
      return { ok: !!(runner && runner.stop(a.id)) };
    case 'open-terminal': {
      // продолжить сессию в терминале: claude --resume <id> / codex resume <id>
      const s = R.loadSession(a.id);
      if (!s || !resumable(s)) return { ok: false, error: 'Эту сессию нельзя открыть в терминале' };
      const agent = s.agent || 'claude';
      const exe = await findCli(agent);
      if (!exe) return { ok: false, error: `Не нашёл ${AGENT_NAME[agent]} на этом компьютере` };
      const cwd = s.cwd || s.projectPath;
      const cmd = agent === 'codex' ? `"${exe}" resume ${s.id}` : `"${exe}" --resume ${s.id}`;
      spawn('cmd.exe', ['/c', `start "${(s.project || 'session').replace(/"/g, '')}" cmd.exe /k "${cmd}"`],
        { detached: true, stdio: 'ignore', cwd: fs.existsSync(cwd || '') ? cwd : undefined, windowsVerbatimArguments: true }).unref();
      return { ok: true };
    }
    case 'open-claude': {
      // открыть эту сессию в её программе (Claude / Codex / Cursor)
      const s = R.loadSession(a.id);
      const link = s && openLink(s, true);
      if (!link) return { ok: false, error: 'Эта сессия не найдена в приложении ИИ' };
      await shell.openExternal(link);
      return { ok: true };
    }
    case 'upload-done': {
      // пользователь загрузил билд на площадку → сессия «готово»
      const s = R.loadSession(a.id);
      if (s && s.action && s.action.type === 'upload') {
        const platform = s.action.platform;
        R.setStatus(s, 'done', platform ? `Билд загружен на ${platform}` : 'Билд загружен', 'user');
        s.action = null;
        R.saveSession(s);
        markSeen([s.id]);
      }
      break;
    }
    case 'user-done': {
      // пользователь сделал то, что просил ИИ → снимаем оранжевый.
      // tell: ещё и открыть сессию в Claude со словом «Сделал» в буфере обмена, чтобы Claude продолжил.
      const s = R.loadSession(a.id);
      if (!s || s.status !== 'needs') return { ok: false };
      const what = String(s.text || '').trim();
      let link = null;
      if (a.tell) {
        link = openLink(s, true);
        if (!link) return { ok: false, error: 'Эта сессия не найдена в приложении ИИ' };
        clipboard.writeText('Сделал');
      }
      R.setStatus(s, 'done', a.tell
        ? `Сделал — «Сделал» в буфере: вставь в ${AGENT_NAME[s.agent] || 'чат'} (Ctrl+V, Enter)`
        : (what ? `Сделал: ${what}` : 'Сделал'), 'user');
      R.saveSession(s);
      markSeen([s.id]);
      if (link) await shell.openExternal(link);
      return { ok: true };
    }
    // «Убрать» не удаляет файлы: сессия просто прячется, пока ИИ снова в ней что-то не сделает
    // (иначе импорт из транскриптов вернул бы её через минуту)
    case 'worksite-add': {
      const site = normSite(a.site);
      if (!site) return { ok: false, error: 'Это не похоже на адрес сайта. Пример: github.com или yandex.ru/games/console' };
      const list = (cfg.workSites || DEFAULT_SITES).slice();
      if (!list.includes(site)) { if (list.length >= 80) return { ok: false, error: 'Слишком много сайтов' }; list.push(site); }
      cfg.workSites = list; persist(); pushState();
      return { ok: true };
    }
    case 'worksite-remove':
      cfg.workSites = (cfg.workSites || DEFAULT_SITES).filter(x => x !== a.site);
      persist(); pushState();
      return { ok: true };
    case 'afterwork-arm':
      return afterWork ? afterWork.arm(a.id, a.mode) : { ok: false };
    case 'afterwork-mode':
      if (afterWork) afterWork.setMode(a.mode);
      break;
    case 'afterwork-cancel':
      if (afterWork) afterWork.cancel();
      break;
    case 'remove-session': {
      const s = model && model.projects.flatMap(p => p.sessions).find(x => x.id === a.id);
      if (s) hideSessions([s]);
      break;
    }
    case 'remove-project': {
      const p = model && model.projects.find(x => x.key === a.key);
      if (p) hideSessions(p.sessions);
      break;
    }
    case 'remove-seen-done': {
      const list = model ? model.projects.filter(p => p.status === 'done' && !p.unseen) : [];
      hideSessions(list.flatMap(p => p.sessions));
      return { ok: true, count: list.length };
    }
    case 'rename-project': {
      const name = String(a.name || '').replace(/s+/g, ' ').trim().slice(0, 80);
      cfg.names = cfg.names || {};
      const p = model && model.projects.find(x => x.key === a.key);
      if (!name || (p && name === p.defaultName)) delete cfg.names[a.key]; else cfg.names[a.key] = name;
      persist(); refresh();
      return { ok: true };
    }
    case 'set-cleanup': {
      const d = Number(a.days);
      if (!store.CLEANUP_CHOICES.includes(d)) return { ok: false };
      cfg.cleanupDays = d;
      persist(); refresh();
      return { ok: true };
    }
    case 'mark-seen':
      markSeen(a.ids || []);
      break;
    case 'mark-all-seen':
      markSeen(model ? model.projects.flatMap(p => p.sessions.map(s => s.id)) : []);
      break;
    case 'set-setting':
      setSetting(a.key, !!a.value);
      break;
    case 'toggle-mute':
      cfg.muted = cfg.muted || {};
      if (cfg.muted[a.key]) delete cfg.muted[a.key]; else cfg.muted[a.key] = true;
      persist(); refresh();
      break;
    case 'monitor-check':
      if (monitors) { monitors.requestCheck(a.id); refresh(); }
      break;
    case 'monitor-login': {
      // в режиме Chrome входить нужно в самом Chrome; иначе — в окне программы
      const m = monitors && cfg.monitors.find(x => x.id === a.id);
      if (m && m.via === 'chrome') openInChrome('https://passport.yandex.ru/auth?retpath=' + encodeURIComponent('https://games.yandex.ru/console/'));
      else if (monitors) monitors.login(a.id, win);
      break;
    }
    case 'chrome-open-extensions':
      // chrome://extensions снаружи не открыть — открываем свою страницу с инструкцией и привязкой профиля
      platforms.bindProfile(a.profile || 'Default');
      return { ok: true };
    case 'chrome-copy-path':
      if (bridge) clipboard.writeText(bridge.publicState().extDir);
      return { ok: true };
    case 'chrome-open-folder':
      if (bridge) shell.openPath(bridge.publicState().extDir);
      return { ok: true };
    case 'pf-set-url':
      try { platforms.setUrl(a.id, a.url); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-acc-add':
      try { return { ok: true, acc: platforms.addAccount(a.id) }; } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-acc-remove':
      try { await platforms.removeAccount(a.id, a.acc); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-acc-update':
      try { platforms.updateAccount(a.id, a.acc, a.patch || {}); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-login':
      try { platforms.openLogin(a.id, a.acc, win, a.via); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-check':
      try { return await platforms.check(a.id, a.acc); } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-import':
      try { return await platforms.importLogin(a.id, a.acc); } catch (e) { return { ok: false, error: e.message }; }
    case 'pf-bind':
      platforms.bindProfile(a.profile);
      return { ok: true };
    case 'agent-connect':
    case 'agent-disconnect': {
      try {
        if (a.type === 'agent-connect') setup.connect(a.id); else setup.disconnect(a.id);
        agents = setup.status();
        pushState();
        return { ok: true };
      } catch (e) {
        agents = setup.status();
        pushState();
        return { ok: false, error: e.message || String(e) };
      }
    }
    case 'update-check':
      if (updater) await updater.check(true);
      return { ok: true };
    case 'update-install':
      return updater ? updater.install() : { ok: false };
    case 'update-dismiss':
      if (updater) updater.dismiss();
      return { ok: true };
    case 'update-open-page': {
      const u = updater && updater.publicState().pageUrl;
      if (u && /^https:\/\/github\.com\//.test(u)) shell.openExternal(u);
      return { ok: !!u };
    }
    case 'monitor-save':
      try {
        const m = monitors.upsert(a.monitor || {});
        refresh();
        return { ok: true, id: m.id };
      } catch (e) { return { ok: false, error: e.message || String(e) }; }
    case 'monitor-ack':
      if (monitors) { monitors.ack(a.id); refresh(); }
      break;
    case 'monitor-open':
      if (monitors) monitors.openPage(a.id, win);
      break;
    case 'monitor-remove': {
      const builtin = monitors && cfg.monitors.some(m => m.id === a.id);
      if (builtin) monitors.removeMonitor(a.id);
      else fs.rmSync(path.join(R.MON_DIR, String(a.id).replace(/[^a-zA-Z0-9_-]/g, '') + '.json'), { force: true });
      refresh();
      break;
    }
  }
  return true;
});

ipcMain.on('toast:click', e => {
  const t = BrowserWindow.fromWebContents(e.sender);
  const p = (t && t.payload) || {};
  closeToast(t);
  openFromToast(p).catch(err => { console.error('toast click', err); showWindow(p.key); });
});

ipcMain.on('toast:close', e => closeToast(BrowserWindow.fromWebContents(e.sender)));

/** Голосовой ответ с уведомления: запись из окна уведомления → текст → в сессию этого уведомления. */
ipcMain.handle('toast:voice', async (e, a) => {
  const t = BrowserWindow.fromWebContents(e.sender);
  const p = (t && t.payload) || {};
  const s = p.sessionId && R.loadSession(p.sessionId);
  if (!s || !resumable(s)) return { ok: false, error: 'Эту сессию нельзя продолжить голосом' };
  const key = telegram && telegram.sttKey();
  if (!key) return { ok: false, error: 'Нет ключа распознавания — добавь его в панели Telegram (Groq бесплатно)' };
  let text = '';
  try {
    const hint = (model ? model.projects : []).slice(0, 30).map(x => x.name).join(', ');
    text = await require('./src/stt').transcribe(Buffer.from(a.buf), 'voice.' + (/ogg/.test(a.mime || '') ? 'ogg' : 'webm'),
      telegram.remoteState().sttProvider, key, hint);
  } catch (err) { return { ok: false, error: 'Не распознал: ' + err.message }; }
  if (!text) return { ok: false, error: 'Не разобрал ни слова — попробуй ещё раз' };
  try {
    await runner.start({ agent: s.agent || 'claude', cwd: s.cwd || s.projectPath, prompt: text, resumeId: s.id, voice: true, origin: { kind: 'app' } });
  } catch (err) { return { ok: false, error: err.message, text }; }
  markSeen([s.id]);
  return { ok: true, text };
});

// ───────────────────────── lifecycle ─────────────────────────

app.on('second-instance', () => showWindow());
app.on('before-quit', () => { quitting = true; if (runner) runner.stopAll(); if (wake) wake.stop(); if (presence) presence.stop(); });
app.on('window-all-closed', e => { /* живём в трее */ });

/**
 * Сразу после входа в Windows шифрование (DPAPI) бывает ещё не готово, и тогда процесс Electron порой так и не
 * может расшифровать сохранённое: токен бота, входы площадок. Снаружи это выглядело как «бот подключён», а
 * сообщения не уходили неделями. Если токен бота не читается и через минуту — перезапускаемся (не больше 2 раз подряд).
 */
const CRYPTO_RETRY = '--crypto-retry=';
function watchCrypto() {
  const tries = Number((process.argv.find(a => a.startsWith(CRYPTO_RETRY)) || '').slice(CRYPTO_RETRY.length)) || 0;
  if (!telegram.tokenProblem()) return;
  console.error('telegram: токен не расшифровывается:', telegram.tokenError);
  setTimeout(() => {
    if (!telegram.tokenProblem()) { scheduleRefresh(); return; } // само прошло
    if (tries >= 2) return; // не помогло — ошибка видна в окне бота
    app.relaunch({ args: process.argv.slice(1).filter(a => !a.startsWith(CRYPTO_RETRY)).concat(CRYPTO_RETRY + (tries + 1)) });
    quitting = true;
    app.exit(0);
  }, 60000);
}

app.whenReady().then(async () => {
  ensureAppIcon();
  if (!SCREENSHOT) {
    // свежий репортёр в ~/.claude-game-helper/bin и тексты у подключённых агентов
    try { setup.refresh(); } catch (e) { console.error('setup.refresh:', e.message); }
    // собранная версия: ярлыки на рабочем столе и в «Пуске» при первом запуске
    if (setup.IS_PACKAGED && !cfg.shortcutsDone) {
      try { setup.setShortcuts(true); cfg.shortcutsDone = true; persist(); } catch (e) { console.error('ярлыки:', e.message); }
    }
  }
  try { agents = setup.status(); } catch {}
  const prune = () => { try { if (store.pruneOld(cfg)) persist(); } catch (e) { console.error('prune', e.message); } };
  prune();
  setInterval(() => { prune(); refresh(); }, 3600 * 1000); // программа живёт в трее неделями — чистим не только при запуске
  monitors = new Monitors(cfg, persist, { connected: () => agents });
  platforms = new Platforms(cfg, persist, () => pushState(), {
    openInChrome,
    bridgeProfiles: () => (bridge ? bridge.liveProfiles() : {}),
    bridgeUrl: () => `http://127.0.0.1:${BRIDGE_PORT}`,
    bridgeAny: () => !!(bridge && bridge.connected()),
  });
  // «программа запущена» — для команды cgh.js upload
  const alive = () => { try { R.writeJsonAtomic(R.ALIVE_FILE, { t: Date.now(), pid: process.pid }); } catch {} };
  if (!SCREENSHOT) { alive(); setInterval(alive, 30000); platforms.start(); }
  telegram = new Telegram(cfg, persist, scheduleRefresh, statusSummary, telegramStillRelevant);
  presence = new Presence({ sites: () => cfg.workSites || DEFAULT_SITES });
  telegram.presence = presence;
  runner = new Runner({
    findCli,
    getPerm: () => telegram.remoteState().perm,
    onChange: scheduleRefresh,
    onEvent: (type, run) => { if (remote) remote.onRunEvent(type, run).catch(e => console.error('remote', e)); },
  });
  const allSessions = () => (model ? model.projects.flatMap(p => p.sessions.map(s => Object.assign({}, s, { project: p.name }))) : []);
  afterWork = new AfterWork({
    cfg, save: persist, onChange: pushState,
    sessions: allSessions,
    session: id => {
      const s = allSessions().find(x => x.id === id);
      if (s) return s;
      const r = R.loadSession(id);
      return r ? Object.assign({}, r, { activeAt: Math.max(r.updatedAt || 0, r.lastActivityAt || 0) }) : null;
    },
    runs: () => runner.publicState(),
    toast: (label, text) => notify({ force: true, status: 'needs', label, text, project: APP_NAME, projectKey: null, monitorId: 'afterwork' }),
    telegram: html => { if (telegram && telegram.isLinked()) telegram.sendNow(html).catch(e => console.error('afterwork tg', e.message)); },
  });
  remote = new Remote({ telegram, runner, projects: () => (model ? model.projects : []), loadSession: R.loadSession, summary: statusSummary });
  wake = new Wake({
    cfg, save: persist, onChange: pushState, toast: wakeToast,
    sttKey: () => telegram.sttKey(),
    sttProvider: () => telegram.remoteState().sttProvider,
    hint: () => (model ? model.projects : []).slice(0, 30).map(p => p.name).join(', '),
    runCommand: text => remote.voiceCommand(text),
  });
  runImport();
  refresh();

  if (SCREENSHOT) return takeScreenshot(SCREENSHOT);

  tray = new Tray(trayImage(model.overall));
  tray.on('click', () => (win && win.isVisible() && win.isFocused() ? win.hide() : showWindow()));
  updateTray();
  applyAutostart();
  startWatching();
  monitors.start();
  presence.start();
  telegram.start();
  watchCrypto();
  wake.boot();
  bridge = new Bridge(cfg, persist, {
    tasks: profile => [...monitors.chromeTasks(), ...platforms.chromeTasks(profile)],
    result: body => { if (!platforms.applyChromeResult(body)) monitors.applyChromeResult(body); scheduleRefresh(); },
    tab: (profile, body) => { if (presence) presence.setTab(profile, body); },
    claim: body => platforms.acceptClaim(body),
    file: token => platforms.chromeFile(token),
    seen: () => { if (!bridgeWasConnected) { bridgeWasConnected = true; scheduleRefresh(); } },
  });
  bridge.start();
  updater = new Updater({
    onChange: () => { pushState(); updateTray(); },
    // о новой версии говорим всегда — даже если окно открыто или уведомления о сессиях выключены
    onFound: version => notify({
      force: true,
      status: 'done', label: 'Есть обновление', project: APP_NAME,
      text: `Вышла версия ${version}. Нажми, чтобы открыть программу, и «Обновить».`, projectKey: null,
    }),
    relaunch: () => {
      // после обновления окно показываем, даже если программа стартовала скрытой
      app.relaunch({ args: process.argv.slice(1).filter(a => a !== '--hidden' && !a.startsWith(CRYPTO_RETRY)) });
      quitting = true;
      app.exit(0);
    },
  });
  updater.start();
  setInterval(() => {
    monitors.checkChromeAlive(bridge.lastSeenAt);
    if (bridgeWasConnected && !bridge.connected()) { bridgeWasConnected = false; scheduleRefresh(); }
  }, 60000);
  createWindow();
  // ни один агент не подключён — сразу показать «Подключения»
  const firstRun = !agents.some(x => x.connected);
  if (!START_HIDDEN || firstRun) {
    win.once('ready-to-show', () => {
      showWindow();
      if (firstRun) win.webContents.send('open-connections');
    });
  }
});

// Служебный режим: отрисовать окно и сохранить PNG (для проверки дизайна).
async function takeScreenshot(file) {
  createWindow();
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) console.log('[окно]', msg); }); // ошибки окна — в вывод
  win.showInactive();
  await new Promise(r => win.webContents.once('did-finish-load', r));
  await new Promise(r => setTimeout(r, 1200));
  const img = await win.webContents.capturePage();
  fs.writeFileSync(file, img.toPNG());
  const expand = (process.argv.find(a => a.startsWith('--expand=')) || '').split('=')[1];
  if (expand) {
    const p = model.projects.find(x => x.name === expand);
    if (p) win.webContents.send('focus-project', p.key);
    await new Promise(r => setTimeout(r, 900));
    fs.writeFileSync(file.replace(/\.png$/, '-expanded.png'), (await win.webContents.capturePage()).toPNG());
  }
  const pfArg = process.argv.find(a => a === '--platforms' || a.startsWith('--platforms='));
  if (pfArg) {
    await win.webContents.executeJavaScript("document.getElementById('btn-pf').click()");
    const pf = pfArg.split('=')[1]; // --platforms=poki — прокрутить к площадке
    if (pf) await win.webContents.executeJavaScript(`(document.querySelector('.pf-row[data-id="${pf.replace(/[^a-z]/g, '')}"]') || {}).scrollIntoView?.()`);
    await new Promise(r => setTimeout(r, 700));
    fs.writeFileSync(file.replace(/\.png$/, '-platforms.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.argv.includes('--scrolled')) {
    // список прокручен вниз — мониторы в сжатом виде
    await win.webContents.executeJavaScript("document.getElementById('list').scrollTop = 200; list.dispatchEvent(new Event('scroll'))"); // в скрытом окне событие прокрутки само не приходит
    await new Promise(r => setTimeout(r, 600));
    fs.writeFileSync(file.replace(/\.png$/, '-scrolled.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.argv.includes('--rename')) {
    // карандаш на первой карточке → ввод названия настоящими нажатиями → Enter
    const snap = async suffix => { await new Promise(r => setTimeout(r, 600)); fs.writeFileSync(file.replace(/\.png$/, suffix + '.png'), (await win.webContents.capturePage()).toPNG()); };
    await win.webContents.executeJavaScript("document.querySelector('.card [data-act=rename-start]').click()");
    await snap('-rename');
    await win.webContents.insertText('Работа с сервером');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
    await snap('-renamed');
    console.log('[rename]', JSON.stringify(cfg.names));
  }
  if (process.argv.includes('--monitors')) {
    await Promise.all([findCli('claude'), findCli('codex')]); // список ИИ для формы «Спросить ИИ»
    pushState();
    const shot = async (js, suffix) => {
      await win.webContents.executeJavaScript(js);
      await new Promise(r => setTimeout(r, 600));
      fs.writeFileSync(file.replace(/\.png$/, suffix + '.png'), (await win.webContents.capturePage()).toPNG());
    };
    await shot("document.getElementById('btn-mon').click()", '-monitors');
    await shot("document.querySelector('[data-mf-act=new]').click()", '-monitors-page');
    await shot("document.querySelector('[data-mf-type=ai]').click()", '-monitors-ai');
    await shot("document.querySelector('[data-mf-type=yandex-moderation]').click()", '-monitors-yandex');
  }
  if (process.argv.includes('--connections')) {
    win.webContents.send('open-connections');
    await new Promise(r => setTimeout(r, 700));
    fs.writeFileSync(file.replace(/\.png$/, '-connections.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.argv.includes('--telegram')) {
    // панель бота; задачи из Telegram показываем включёнными, чтобы видеть все настройки (в конфиг не пишется)
    await win.webContents.executeJavaScript("document.getElementById('btn-tg').click()");
    await new Promise(r => setTimeout(r, 1200));
    await win.webContents.executeJavaScript("if (state.telegram && state.telegram.prefs) { state.telegram.prefs.commands = true; tgHtml = ''; renderTelegram(); }");
    await new Promise(r => setTimeout(r, 700));
    fs.writeFileSync(file.replace(/\.png$/, '-telegram.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.argv.includes('--stats')) {
    // лист «Статистика» и подсказка над вчерашним днём; в Chrome «открыт» нерабочий сайт
    presence.setTab('', { focused: true, host: 'www.youtube.com', path: '/watch' });
    pushState();
    await win.webContents.executeJavaScript("document.getElementById('btn-stats').click()");
    await new Promise(r => setTimeout(r, 700));
    fs.writeFileSync(file.replace(/\.png$/, '-stats.png'), (await win.webContents.capturePage()).toPNG());
    await win.webContents.executeJavaScript("(() => { const h = [...document.querySelectorAll('[data-st-day]')].slice(-2)[0]; const r = h.getBoundingClientRect(); h.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.x + 2, clientY: r.y + 40 })); })()");
    await new Promise(r => setTimeout(r, 400));
    fs.writeFileSync(file.replace(/\.png$/, '-stats-hover.png'), (await win.webContents.capturePage()).toPNG());
    await win.webContents.executeJavaScript("document.querySelector('#stats-sheet .sheet').scrollTop = 99999");
    await new Promise(r => setTimeout(r, 400));
    fs.writeFileSync(file.replace(/\.png$/, '-stats-sites.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.argv.includes('--voice')) {
    // лист «Голосовые команды» в виде «слушаю» (подставное состояние, в конфиг не пишется)
    await win.webContents.executeJavaScript("closeTelegram && closeTelegram(); document.getElementById('btn-voice').click()");
    await new Promise(r => setTimeout(r, 900));
    await win.webContents.executeJavaScript("state.wake = Object.assign({}, state.wake, { enabled: true, state: 'listening', word: 'ГеймХелпер', variants: ['гейм хелпер', 'гейм хелпа'], device: 'Микрофон (Realtek)', " + (process.argv.includes('--nokey') ? 'hasKey: false, ' : '') + "last: { text: 'в проекте SpaceRunner собери билд', ok: true, msg: 'SpaceRunner · Claude' } }); vHtml = ''; renderVoice();");
    await new Promise(r => setTimeout(r, 500));
    fs.writeFileSync(file.replace(/\.png$/, '-voice.png'), (await win.webContents.capturePage()).toPNG());
  }
  if (process.argv.includes('--toast')) {
    notifyForce();
    await new Promise(r => setTimeout(r, 1500));
    const t = toasts[toasts.length - 1];
    if (t) fs.writeFileSync(file.replace(/\.png$/, '-toast.png'), (await t.webContents.capturePage()).toPNG());
  }
  quitting = true;
  app.exit(0);
}

function notifyForce() {
  const p = model.projects.find(x => x.status === 'needs') || model.projects[0];
  if (!p) return;
  cfg.notifications = true;
  const s = p.sessions[0];
  notify({ id: s.id, status: s.status, text: s.text, project: p.name, projectKey: p.key });
}
