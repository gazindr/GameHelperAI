'use strict';
// Чтение состояния сессий и сборка модели «проекты → сессии» для интерфейса.
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = process.env.CGH_HOME || path.join(os.homedir(), '.claude-game-helper');
const SESS_DIR = path.join(ROOT, 'sessions');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const PRUNE_AFTER_MS = 14 * 24 * 3600 * 1000;

const PRIORITY = { needs: 5, error: 4, working: 3, done: 2, idle: 1 };

const DEFAULT_CONFIG = {
  notifications: true,
  sound: true,
  autostart: true,
  notifyDone: true,
  seen: {},
  muted: {},
  bounds: null,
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
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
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

function pruneOld() {
  const now = Date.now();
  for (const s of loadSessions()) {
    if (now - (s.updatedAt || 0) > PRUNE_AFTER_MS) removeSession(s.id);
  }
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
  for (const s of sessions) {
    const key = s.projectKey || (s.projectPath || s.cwd || s.id).toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    const eff = effective(s);
    const unseen = eff.status === 'done' && !s.quiet && (cfg.seen[s.id] || 0) < s.updatedAt;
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
      startedAt: s.startedAt || 0,
      ended: !!s.ended,
      cwd: s.cwd,
      unseen,
      history: (s.history || []).slice(-25).reverse(),
      project: s.project,
      projectPath: s.projectPath,
    });
  }

  const projects = [];
  for (const [key, list] of groups) {
    list.sort((a, b) => (PRIORITY[b.status] - PRIORITY[a.status]) || (b.updatedAt - a.updatedAt));
    const primary = list[0];
    const latest = list.reduce((m, s) => (s.updatedAt > m.updatedAt ? s : m), list[0]);
    projects.push({
      key,
      name: primary.project || path.basename(primary.projectPath || key),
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
  counts.unseen = projects.filter(p => p.unseen && !p.muted).length;

  return { projects, counts, overall, generatedAt: Date.now() };
}

module.exports = {
  ROOT, SESS_DIR, ensureDirs, loadConfig, saveConfig, loadSessions,
  buildModel, removeSession, pruneOld,
};
