'use strict';
// Чтение состояния сессий и сборка модели «проекты → сессии» для интерфейса.
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = process.env.CGH_HOME || path.join(os.homedir(), '.claude-game-helper');
const SESS_DIR = path.join(ROOT, 'sessions');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const DAY = 24 * 3600 * 1000;
const MIN_PRUNE_DAYS = 14;   // раньше файлы не трогаем: импорт всё равно видит транскрипты за 14 дней
const NEVER_PRUNE_DAYS = 365; // «никогда не убирать» — файлы старше года всё же чистим
const CLEANUP_CHOICES = [7, 14, 30, 90, 0]; // 0 — не убирать

const PRIORITY = { needs: 5, error: 4, working: 3, done: 2, idle: 1 };
// «живая» сессия — видна на карточке проекта отдельной строкой: не закрыта и недавно что-то делала
// (Claude Desktop не присылает «сессия закрыта», поэтому без срока живыми остались бы все сессии проекта)
const LIVE_MS = 3 * 3600 * 1000;
const LIVE_WAIT_MS = DAY; // ждёт тебя или «готово», которое не открывал, — держим сутки

const DEFAULT_CONFIG = {
  notifications: true,
  sound: true,
  autostart: true,
  notifyDone: true,
  seen: {},
  muted: {},
  bounds: null,
  names: {},       // projectKey → своё название проекта
  hidden: {},      // sessionId → updatedAt на момент «Убрать из списка» (вернётся, когда ИИ снова что-то сделает)
  cleanupDays: 30, // проекты без активности дольше стольких дней пропадают из списка; 0 — не убирать
};

function ensureDirs() {
  fs.mkdirSync(SESS_DIR, { recursive: true });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function loadConfig() {
  return Object.assign({}, DEFAULT_CONFIG, readJson(CONFIG_FILE) || {});
}

function saveConfig(cfg) {
  ensureDirs();
  // у каждого процесса свой временный файл: два запуска программы не портят запись друг другу
  const tmp = CONFIG_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  // Windows не даёт заменить файл, пока его на миг держит антивирус или другой процесс, — пробуем ещё
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, CONFIG_FILE); return; } catch (e) {
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { try { fs.unlinkSync(tmp); } catch {} throw e; }
      const until = Date.now() + 25 * (i + 1);
      while (Date.now() < until) { /* короткая пауза без async: сохранение синхронное */ }
    }
  }
}

function loadSessions() {
  ensureDirs();
  const out = [];
  for (const f of fs.readdirSync(SESS_DIR)) {
    if (!f.endsWith('.json')) continue;
    const s = readJson(path.join(SESS_DIR, f));
    if (s && s.id) out.push(s);
  }
  return out;
}

/** Ключ проекта, по которому группируются сессии (и хранятся название, «без уведомлений»). */
function projectKeyOf(s) {
  return s.projectKey || String(s.projectPath || s.cwd || s.id).toLowerCase();
}

function cleanupDaysOf(cfg) {
  const d = Number(cfg && cfg.cleanupDays);
  return CLEANUP_CHOICES.includes(d) ? d : DEFAULT_CONFIG.cleanupDays;
}

/** Сессия не показывается: убрана вручную и с тех пор не менялась, или давно без активности. */
function isHidden(s, cfg, now = Date.now()) {
  const h = cfg.hidden && cfg.hidden[s.id];
  if (h && (s.updatedAt || 0) <= h) return true;
  const days = cleanupDaysOf(cfg);
  return !!days && now - (s.updatedAt || 0) > days * DAY;
}

/** Удаляет файлы давно неактивных сессий и забытые ключи в config. Возвращает true, если cfg изменился. */
function pruneOld(cfg) {
  const now = Date.now();
  const days = cleanupDaysOf(cfg || {});
  const after = (days ? Math.max(days, MIN_PRUNE_DAYS) : NEVER_PRUNE_DAYS) * DAY;
  const alive = new Set();
  for (const s of loadSessions()) {
    if (now - (s.updatedAt || 0) > after) removeSession(s.id); else alive.add(s.id);
  }
  let changed = false;
  if (cfg && cfg.hidden) {
    for (const id of Object.keys(cfg.hidden)) if (!alive.has(id)) { delete cfg.hidden[id]; changed = true; }
  }
  return changed;
}

function removeSession(id) {
  const safe = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
  try { fs.unlinkSync(path.join(SESS_DIR, safe + '.json')); } catch {}
}

/** Статус с учётом того, что сессия могла закрыться посреди работы. */
function effective(s) {
  if (s.ended && (s.status === 'working' || s.status === 'idle')) {
    return { status: 'idle', text: s.status === 'working' ? 'Сессия закрыта во время работы' : 'Сессия закрыта' };
  }
  return { status: s.status || 'idle', text: s.text || '' };
}

function buildModel(sessions, cfg) {
  const groups = new Map();
  const now = Date.now();
  let hiddenCount = 0;
  for (const s of sessions) {
    if (isHidden(s, cfg, now)) { hiddenCount++; continue; }
    const key = projectKeyOf(s);
    if (!groups.has(key)) groups.set(key, []);
    const eff = effective(s);
    // повторяющиеся задачи (плановые проверки, мониторинг по расписанию) «НОВОЕ» не ставят:
    // каждая проверка — не новый результат; если им что-то нужно от тебя, будет «ждёт тебя»
    const unseen = eff.status === 'done' && !s.quiet && !s.recurring && (cfg.seen[s.id] || 0) < s.updatedAt;
    const age = now - (s.updatedAt || 0);
    const live = !s.ended && (age < LIVE_MS ||
      ((eff.status === 'needs' || eff.status === 'error' || unseen) && age < LIVE_WAIT_MS));
    groups.get(key).push({
      id: s.id,
      title: s.title || '',
      imported: s.source === 'import',
      status: eff.status,
      text: eff.text,
      prompt: s.prompt || '',
      answer: (s.answer && s.answer.text) || '',
      reply: (s.reply && s.reply.text) || '',
      action: !s.ended && s.status === 'needs' && s.action ? s.action : null,
      desktopId: s.desktopId || null,
      openable: !!s.openable,
      resumable: !!s.resumable,
      agent: s.agent || 'claude',
      activity: s.status === 'working' && s.activity && !s.ended ? s.activity : null,
      updatedAt: s.updatedAt || 0,
      activeAt: Math.max(s.updatedAt || 0, s.lastActivityAt || 0),
      startedAt: s.startedAt || 0,
      ended: !!s.ended,
      cwd: s.cwd,
      unseen,
      live,
      history: (s.history || []).slice(-25).reverse(),
      project: s.project,
      projectPath: s.projectPath,
    });
  }

  const projects = [];
  for (const [key, list] of groups) {
    // закрытая сессия, которая так и осталась «ждёт тебя» / «ошибка», а после неё в проекте уже
    // работали в другой сессии, — устаревший статус: карточку проекта он больше не красит
    for (const s of list) {
      if (!s.ended || (s.status !== 'needs' && s.status !== 'error')) continue;
      if (!list.some(o => o !== s && o.activeAt > s.updatedAt)) continue;
      s.text = 'Сессия закрыта' + (s.text ? ` · ${s.status === 'error' ? 'была ошибка' : 'ждала'}: ${s.text}` : '');
      s.status = 'idle';
      s.action = null;
      s.live = false;
      s.superseded = true;
    }
    list.sort((a, b) => (PRIORITY[b.status] - PRIORITY[a.status]) || (b.updatedAt - a.updatedAt));
    const primary = list[0];
    const latest = list.reduce((m, s) => (s.updatedAt > m.updatedAt ? s : m), list[0]);
    const defaultName = primary.project || path.basename(primary.projectPath || key);
    const custom = cfg.names && cfg.names[key];
    projects.push({
      key,
      name: custom || defaultName,
      defaultName,
      renamed: !!custom,
      path: primary.projectPath || primary.cwd,
      status: primary.status,
      text: primary.text,
      activity: primary.activity,
      updatedAt: latest.updatedAt,
      unseen: list.some(s => s.unseen),
      unseenCount: list.filter(s => s.unseen).length,
      muted: !!(cfg.muted && cfg.muted[key]),
      title: primary.title,
      activeCount: list.filter(s => !s.ended).length,
      liveCount: list.filter(s => s.live).length,
      sessions: list,
    });
  }

  const rank = p => (p.status === 'needs' || p.status === 'error') ? 4
    : p.status === 'working' ? 3 : p.unseen ? 2 : 1;
  projects.sort((a, b) => (rank(b) - rank(a)) || (b.updatedAt - a.updatedAt));

  const counts = { needs: 0, working: 0, done: 0, error: 0, idle: 0 };
  for (const p of projects) counts[p.status] = (counts[p.status] || 0) + 1;

  let overall = 'idle';
  if (counts.needs) overall = 'needs';
  else if (counts.error) overall = 'error';
  else if (counts.working) overall = 'working';
  else if (projects.some(p => p.unseen)) overall = 'done';

  // сколько проектов с «готово», которое ещё не открывали
  // считаем только карточки в «Готово», иначе на плитке «0 готово» висел бы значок «1»
  // (проект «в работе», в котором другая сессия закончила и её не открывали)
  counts.unseen = projects.filter(p => p.status === 'done' && p.unseen && !p.muted).length;

  return { projects, counts, overall, hiddenCount, generatedAt: Date.now() };
}

module.exports = {
  ROOT, SESS_DIR, ensureDirs, loadConfig, saveConfig, loadSessions,
  buildModel, removeSession, pruneOld, projectKeyOf, isHidden, CLEANUP_CHOICES,
};
