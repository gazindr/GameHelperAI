#!/usr/bin/env node
/*
 * GameHelperAI — репортёр статуса сессий Claude Code.
 *
 *   node cgh.js hook [--agent codex|cursor] — вызывается хуками Claude Code / Codex / Cursor (JSON на stdin)
 *   node cgh.js set <status> "<текст>"    — Claude сам сообщает статус (скилл game-status)
 *        status: needs | done | working | error | idle
 *        опции:  --session <id>  --cwd <path>
 *                --answer "<короткий ответ пользователю, 1–3 предложения>"
 *                --upload "<площадка>" [--build <папка билда>]  — билд готов, его надо загрузить
 *   node cgh.js upload <площадка> "<билд>" — загрузить билд в черновик (делает программа)
 *   node cgh.js list                      — показать все сессии (отладка)
 *
 * Состояние хранится в ~/.claude-game-helper/sessions/<session>.json,
 * трей-программа следит за этой папкой.
 *
 * ВАЖНО: в режиме hook скрипт ничего не печатает в stdout (вывод SessionStart и
 * UserPromptSubmit попадает в контекст Claude) и всегда завершается с кодом 0.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = process.env.CGH_HOME || path.join(os.homedir(), '.claude-game-helper');
const SESS_DIR = path.join(ROOT, 'sessions');
const HISTORY_MAX = 40;
const STATUSES = ['needs', 'done', 'working', 'error', 'idle'];

// ───────────────────────── helpers ─────────────────────────

function ensureDir() {
  fs.mkdirSync(SESS_DIR, { recursive: true });
}

function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || 'unknown';
}

function sessFile(id) {
  return path.join(SESS_DIR, safeId(id) + '.json');
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      // Windows: файл может быть на мгновение занят читающей программой
      const until = Date.now() + 30; while (Date.now() < until) { /* spin */ }
    }
  }
  try { fs.copyFileSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch {} }
}

/** Корень проекта и его имя; worktree-папки (.claude/worktrees/x) сворачиваются в основной проект. */
function projectInfo(cwd) {
  let p = String(cwd || process.cwd()).replace(/\\/g, '/').replace(/\/+$/, '');
  const m = p.match(/^(.*?)\/\.claude[^/]*\/worktrees\/[^/]+/i);
  if (m && m[1]) p = m[1];
  // сессия, начатая внутри Unity-папки Assets/…, относится к самому проекту
  const um = p.match(/^(.*?)\/Assets(\/.*)?$/);
  if (um && um[1]) p = um[1];
  // «scratch»-чаты десктопного приложения без папки проекта — одной карточкой
  const sc = p.match(/^(.*\/scratch-workspaces)\//i);
  if (sc) return { projectPath: sc[1], project: 'Чаты без проекта', projectKey: sc[1].toLowerCase() };
  const name = p.split('/').filter(Boolean).pop() || p;
  return { projectPath: p, project: name, projectKey: p.toLowerCase() };
}

/** Временные папки (тестовые и служебные запуски Claude) в программе не показываем. */
function isIgnoredCwd(cwd) {
  // временные папки и служебные папки программы (там работают мониторы «Спросить ИИ»)
  return /[\\/]AppData[\\/]Local[\\/]Temp[\\/]|[\\/]\.claude-game-helper([\\/]|$)/i.test(String(cwd || ''));
}

function clean(text, max = 160) {
  let s = String(text || '')
    .replace(/<[^>]{1,200}>/g, ' ')                // теги вида <command-name>
    .replace(/```[\s\S]*?```/g, ' ')               // блоки кода
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')         // картинки
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')       // ссылки → текст
    .replace(/[*_`#>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > max) s = s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
  return s;
}

/** Текст ответа для окна программы: markdown оставляем, убираем только мусор и лишнюю длину. */
/**
 * Запрос, который прислал не пользователь, а сам агент или программа вокруг него: уведомление о фоновой задаче,
 * сообщение от другой сессии, отчёт сабагента… → короткое описание для статуса; обычный запрос → null.
 */
const AUTO_PROMPTS = [
  [/^<task-notification\b/, 'Фоновая задача закончилась — продолжает'],
  [/^<cross-session-message\b/, 'Сообщение от другой сессии'],
  [/^<side-sessions-event\b/, 'Отчёт от другой сессии'],
  [/^<ci-monitor-event\b/, 'Событие CI'],
  [/^\[Subagent hand-back\]/i, 'Отчёт сабагента — продолжает'],
  [/^<system-reminder\b[\s\S]*<\/system-reminder>\s*$/, 'Служебное сообщение'],
];
function autoPrompt(text) {
  const t = String(text || '').trimStart();
  for (const [re, label] of AUTO_PROMPTS) if (re.test(t)) return label;
  return null;
}

function cleanAnswer(text, max = 6000) {
  let s = String(text || '').replace(/\r/g, '').replace(/<[a-z_-]+[^>]{0,200}>/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length > max) s = s.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return s;
}

function loadSession(id) {
  return readJson(sessFile(id));
}

function saveSession(rec) {
  ensureDir();
  writeJsonAtomic(sessFile(rec.id), rec);
}

function newSession(id, cwd) {
  const now = Date.now();
  return {
    id, ...projectInfo(cwd), cwd: cwd || process.cwd(),
    status: 'idle', text: 'Сессия открыта', source: 'hook',
    startedAt: now, updatedAt: now, turnStartedAt: 0,
    activity: null, ended: false, history: [],
  };
}

/** Меняет статус/текст; в историю пишет только реальные изменения. */
function setStatus(rec, status, text, source) {
  const now = Date.now();
  const changed = rec.status !== status || rec.text !== text;
  rec.status = status;
  rec.text = text;
  rec.source = source;
  rec.updatedAt = now;
  rec.ended = false;
  rec.quiet = false;
  if (changed) {
    rec.history = rec.history || [];
    rec.history.push({ t: now, status, text, source });
    if (rec.history.length > HISTORY_MAX) rec.history = rec.history.slice(-HISTORY_MAX);
  }
}

// ───────────────────── transcript parsing ─────────────────────

/** Последние записи транскрипта (читается только хвост файла). */
function readTail(transcriptPath, maxBytes = 1024 * 1024) {
  const out = [];
  if (!transcriptPath) return out;
  try {
    const st = fs.statSync(transcriptPath);
    const size = Math.min(st.size, maxBytes);
    const fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, st.size - size);
    fs.closeSync(fd);
    for (const line of buf.toString('utf8').split('\n')) {
      const l = line.trim();
      if (!l || l[0] !== '{') continue;
      try { out.push(JSON.parse(l)); } catch {}
    }
  } catch {}
  return out;
}

function entryText(e) {
  const c = e && e.message && e.message.content;
  return typeof c === 'string' ? c
    : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '';
}

/** Название сессии, которое показывает приложение Claude (custom-title). */
function sessionTitle(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === 'custom-title' && e.customTitle) return clean(e.customTitle, 80);
    if (e.type === 'agent-name' && e.agentName) return clean(e.agentName, 80);
  }
  return '';
}

function lastAssistantText(transcriptPath, entries) {
  entries = entries || readTail(transcriptPath, 600 * 1024);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].type !== 'assistant') continue;
    const text = entryText(entries[i]);
    if (text.trim()) return text;
  }
  return '';
}

/** Из финального сообщения Claude делает короткое описание и угадывает, ждёт ли он ответа. */
function summarizeFinal(text) {
  const raw = String(text || '').trim();
  if (!raw) return { status: 'done', text: 'Готово' };
  const plain = raw.replace(/```[\s\S]*?```/g, ' ');
  const lines = plain.split('\n').map(l => clean(l, 400)).filter(Boolean);
  const tail = lines.slice(-3).join(' ');
  const qMatch = tail.match(/([^.!?…]*\?)\s*$/);
  if (qMatch && qMatch[1].trim().length > 3) {
    return { status: 'needs', text: clean('Ждёт ответа: ' + qMatch[1].trim(), 160) };
  }
  const first = lines.find(l => l.length > 12) || lines[0] || 'Готово';
  return { status: 'done', text: clean(first, 160) };
}

// ───────────────────────── hook mode ─────────────────────────

function toolActivity(name, input) {
  input = input || {};
  const base = f => (f ? String(f).replace(/\\/g, '/').split('/').pop() : '');
  switch (name) {
    case 'Edit': case 'MultiEdit': case 'Write': return 'Правит ' + base(input.file_path);
    case 'Read': return 'Читает ' + base(input.file_path || input.path);
    case 'Shell': return 'Команда: ' + clean(input.command, 60);
    case 'Delete': return 'Удаляет ' + base(input.file_path || input.path);
    case 'apply_patch': return 'Правит файлы';
    case 'Bash': case 'PowerShell': return 'Команда: ' + clean(input.description || input.command, 60);
    case 'Grep': case 'Glob': return 'Ищет в коде';
    case 'Agent': case 'Task': return 'Агент: ' + clean(input.description, 50);
    case 'WebFetch': case 'WebSearch': return 'Смотрит в интернете';
    default:
      if (/unity/i.test(name)) return 'Работает в Unity';
      if (/browser|chrome/i.test(name)) return 'Работает в браузере';
      if (/blender/i.test(name)) return 'Работает в Blender';
      return clean(name.replace(/^mcp__[^_]+__/, '').replace(/_/g, ' '), 40);
  }
}

function writeEnvFile(sessionId) {
  const envFile = process.env.CLAUDE_ENV_FILE;
  if (!envFile) return;
  try { fs.appendFileSync(envFile, `export CGH_SESSION_ID="${safeId(sessionId)}"\n`); } catch {}
}

// ───────────── Codex и Cursor → события в стиле Claude Code ─────────────
const CURSOR_EVENTS = {
  sessionStart: 'SessionStart', beforeSubmitPrompt: 'UserPromptSubmit', postToolUse: 'PostToolUse',
  afterAgentResponse: 'AgentResponse', stop: 'Stop', sessionEnd: 'SessionEnd',
};

/** Путь из Cursor вида "/c:/Users/..." → "c:/Users/..." */
function fixWinPath(p) {
  const s = String(p || '');
  return /^\/[a-zA-Z]:[\\/]/.test(s) ? s.slice(1) : s;
}

function normalizeHook(input, agent) {
  input = input || {};
  if (agent === 'cursor') {
    const roots = Array.isArray(input.workspace_roots) ? input.workspace_roots : [];
    const out = {
      ...input,
      agent,
      hook_event_name: CURSOR_EVENTS[input.hook_event_name] || input.hook_event_name,
      session_id: input.conversation_id || input.session_id,
      cwd: fixWinPath(input.cwd || roots[0] || process.env.CURSOR_PROJECT_DIR || ''),
    };
    if (out.hook_event_name === 'AgentResponse') out.text = input.text;
    if (out.hook_event_name === 'Stop') out.stop_status = input.status;
    return out;
  }
  if (agent === 'codex') {
    const out = { ...input, agent };
    if (input.hook_event_name === 'PermissionRequest') {
      const ti = input.tool_input || {};
      out.hook_event_name = 'Notification';
      out.notification_type = 'permission_prompt';
      out.message = ti.description || ti.command || input.tool_name || '';
    }
    return out;
  }
  return input;
}

function handleHook(input) {
  const ev = input.hook_event_name;
  const id = input.session_id;
  if (!ev || !id) return;
  if (process.env.CGH_MONITOR === '1') return; // фоновая проверка монитора — это не сессия
  if (isIgnoredCwd(input.cwd)) return;
  let rec = loadSession(id) || newSession(id, input.cwd);
  if (input.agent) rec.agent = input.agent;
  if (input.cwd && !rec.cwd) Object.assign(rec, projectInfo(input.cwd), { cwd: input.cwd });
  if (input.transcript_path) rec.transcript = input.transcript_path;
  const now = Date.now();
  const refreshTitle = entries => {
    const t = sessionTitle(entries || readTail(input.transcript_path, 400 * 1024));
    if (t) rec.title = t;
  };

  switch (ev) {
    case 'SessionStart': {
      writeEnvFile(id);
      if (rec.history.length === 0) setStatus(rec, 'idle', 'Сессия открыта', 'hook');
      rec.ended = false;
      rec.updatedAt = Math.max(rec.updatedAt, now);
      break;
    }
    case 'UserPromptSubmit': {
      const auto = autoPrompt(input.prompt);
      const p = auto || clean(input.prompt, 140) || 'Новая задача';
      if (!auto) {
        // одинаковый запрос раз за разом — это повторяющаяся задача (cron/loop): без уведомлений «готово».
        // Тот же запрос, пока прошлый ход с ним ещё идёт, — повтор того же запроса (двойной вызов хука, очередь), не цикл.
        const dup = rec.prompt === p && (rec.turnEndedAt || 0) < (rec.turnStartedAt || 0) && now - (rec.turnStartedAt || 0) < 60000;
        if (!dup) rec.recurring = rec.prompt === p;
        rec.prompt = p;
      }
      // служебное сообщение (фоновая задача закончилась, письмо от другой сессии) — не задача пользователя:
      // ни «Задачу», ни признак «повторяющаяся» не трогаем
      rec.turnStartedAt = now;
      rec.activity = null;
      rec.action = null;
      refreshTitle();
      setStatus(rec, 'working', p, 'hook');
      break;
    }
    case 'PreToolUse': {
      const ti = input.tool_input || {};
      if (input.tool_name === 'AskUserQuestion') {
        const q = ti.questions && ti.questions[0] && ti.questions[0].question;
        setStatus(rec, 'needs', clean('Вопрос: ' + (q || 'нужно выбрать вариант'), 160), 'hook-ask');
      } else if (input.tool_name === 'ExitPlanMode') {
        setStatus(rec, 'needs', 'Утверди план работы', 'hook-ask');
      } else {
        return;
      }
      break;
    }
    case 'PostToolUse': {
      rec.activity = { text: toolActivity(input.tool_name || '', input.tool_input), t: now };
      // после ответа на вопрос / выдачи разрешения работа продолжается
      if (rec.status === 'needs' && (rec.source === 'hook-ask' || rec.source === 'hook-perm')) {
        setStatus(rec, 'working', rec.prompt || 'В работе', 'hook');
      } else if (rec.status !== 'working' && rec.source !== 'claude' && rec.turnStartedAt) {
        setStatus(rec, 'working', rec.prompt || 'В работе', 'hook');
      }
      rec.lastActivityAt = now;
      break;
    }
    case 'Notification': {
      const type = input.notification_type || '';
      const msg = input.message || '';
      if (type === 'permission_prompt' || (!type && /permission/i.test(msg))) {
        setStatus(rec, 'needs', clean('Нужно разрешение: ' + msg.replace(/^Claude needs your permission to use\s*/i, ''), 160), 'hook-perm');
      } else if (type === 'elicitation_dialog') {
        setStatus(rec, 'needs', clean('Нужен ввод: ' + msg, 160), 'hook-ask');
      } else {
        return; // idle_prompt и прочее — статус уже выставлен Stop-хуком
      }
      break;
    }
    case 'Stop': {
      rec.activity = null;
      rec.turnEndedAt = now;
      const claudeReported = rec.source === 'claude' && rec.updatedAt >= (rec.turnStartedAt || 0);
      const entries = readTail(input.transcript_path, 600 * 1024);
      refreshTitle(entries);
      const text = input.last_assistant_message || rec.pendingReply || lastAssistantText(null, entries);
      delete rec.pendingReply;
      if (text) rec.reply = { text: cleanAnswer(text), t: now };
      // короткий ответ из прошлого хода к этому ответу уже не относится
      if (rec.answer && rec.answer.t < (rec.turnStartedAt || 0)) delete rec.answer;
      if (input.stop_status === 'error') {
        setStatus(rec, 'error', 'Агент остановился с ошибкой', 'hook-stop');
        rec.action = null;
      } else if (input.stop_status === 'aborted' && !claudeReported) {
        setStatus(rec, 'idle', 'Остановлено', 'hook-stop');
        rec.action = null;
      } else if (!claudeReported) {
        const s = summarizeFinal(text);
        setStatus(rec, s.status, s.text, 'hook-stop');
        rec.action = null;
      }
      break;
    }
    case 'AgentResponse': {
      if (input.text) rec.pendingReply = String(input.text);
      break;
    }
    case 'SessionEnd': {
      rec.ended = true;
      rec.endedAt = now;
      rec.activity = null;
      break;
    }
    default:
      return;
  }
  // Codex шлёт SessionEnd и для чата, который потом продолжают (30 мин без открытого окна,
  // закрытие Codex): любое событие, кроме самого SessionEnd, значит, что сессия снова жива,
  // иначе она так и остаётся «закрытой» и уведомлений по ней не будет
  if (ev !== 'SessionEnd') rec.ended = false;
  saveSession(rec);
}

// ───────────────────────── set mode ─────────────────────────

function parseArgs(argv) {
  const opts = {}; const rest = [];
  const keys = { '--session': 'session', '--cwd': 'cwd', '--answer': 'answer', '--upload': 'upload', '--build': 'build', '--game': 'game', '--wait': 'wait', '--account': 'account', '--target': 'target', '--title': 'title', '--note': 'note' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') opts.dryRun = true; // флаг без значения
    else if (keys[argv[i]]) opts[keys[argv[i]]] = argv[++i];
    else rest.push(argv[i]);
  }
  return { opts, rest };
}

function allSessions() {
  try {
    return fs.readdirSync(SESS_DIR).filter(f => f.endsWith('.json'))
      .map(f => readJson(path.join(SESS_DIR, f))).filter(Boolean);
  } catch { return []; }
}

/** Ищет сессию, из которой агент вызвал команду. */
function findCurrentSession(opts) {
  // Codex отдаёт id своего чата в CODEX_THREAD_ID — это тот же session_id, что приходит в хуки
  const codexThread = process.env.CODEX_THREAD_ID ? safeId(process.env.CODEX_THREAD_ID) : '';
  const explicit = opts.session || process.env.CGH_SESSION_ID || process.env.CLAUDE_SESSION_ID
    || process.env.CLAUDE_CODE_SESSION_ID || codexThread;
  if (explicit) {
    const rec = loadSession(explicit) || newSession(safeId(explicit), opts.cwd);
    // карточка должна знать, что она из Codex, даже если хук ещё ни разу не сработал
    if (codexThread && safeId(explicit) === codexThread && !rec.agent) rec.agent = 'codex';
    return rec;
  }
  const cwd = opts.cwd || process.cwd();
  const key = projectInfo(cwd).projectKey;
  const list = allSessions().filter(s => !s.ended).sort((a, b) => b.updatedAt - a.updatedAt);
  const sameProj = list.filter(s => s.projectKey === key);
  const pick = sameProj.find(s => s.status === 'working') || sameProj[0]
    || list.find(s => s.status === 'working');
  if (pick) return pick;
  const hash = crypto.createHash('md5').update(key).digest('hex').slice(0, 12);
  return loadSession('cwd-' + hash) || newSession('cwd-' + hash, cwd);
}

function cmdSet(argv) {
  const { opts, rest } = parseArgs(argv);
  let status = (rest[0] || '').toLowerCase();
  const alias = { need: 'needs', wait: 'needs', waiting: 'needs', ok: 'done', finished: 'done', work: 'working', fail: 'error', failed: 'error' };
  status = alias[status] || status;
  if (!STATUSES.includes(status)) {
    console.error('Статус должен быть одним из: ' + STATUSES.join(', '));
    process.exit(2);
  }
  const text = clean(rest.slice(1).join(' '), 200) || { needs: 'Нужно твоё действие', done: 'Готово', working: 'В работе', error: 'Ошибка', idle: 'Ожидает' }[status];
  const rec = findCurrentSession(opts);
  setStatus(rec, status, text, 'claude');
  rec.reportedAt = Date.now(); // программа уведомит о каждом таком отчёте, даже «готово» → «готово»
  if (opts.answer) rec.answer = { text: cleanAnswer(opts.answer, 1200), t: Date.now() };
  // «загрузи билд на площадку»: в программе появится кнопка «Загрузил»
  rec.action = opts.upload
    ? { type: 'upload', platform: clean(opts.upload, 60), build: opts.build ? String(opts.build).slice(0, 400) : '' }
    : null;
  saveSession(rec);
  console.log(`ok · ${rec.project} → ${status}`);
}

// ───────────────────────── upload mode ─────────────────────────
// Автозагрузка билда в черновик площадки — её делает программа GameHelperAI под своим входом.
//   node cgh.js upload <yandex|crazygames|poki|playgama|mcplay> "<архив или папка билда>" [--game <id или ссылка>] [--account <имя>] [--target ab|draft] [--title "<название A/B-теста>"] [--note "<что изменилось>"] [--dry-run] [--wait <сек>]
// --dry-run: только проверить вход, игру и архив — на площадку ничего не уходит.
// Яндекс Игры: --target обязателен — куда грузить (A/B-тест билдов или черновик), спроси пользователя.
//   Для A/B-теста --title и --note — название заявки и «что изменилось» (их видит модератор).
// Если на площадке несколько аккаунтов, берётся тот, к которому в «Площадках» привязан проект.
// Печатает результат и завершается с кодом 0 (загружено) или 1 (не вышло — загрузить вручную).
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const ALIVE_FILE = path.join(ROOT, 'app-alive.json');

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function cmdUpload(argv) {
  const { opts, rest } = parseArgs(argv);
  const [platform, build] = rest;
  const fail = msg => { console.log('НЕ ЗАГРУЖЕНО: ' + msg); process.exit(1); };
  if (!platform || !build) fail('нужно: cgh.js upload <площадка> "<билд>"');
  const alive = readJson(ALIVE_FILE);
  if (!alive || Date.now() - alive.t > 90 * 1000) fail('программа GameHelperAI не запущена');
  const buildPath = path.resolve(build);
  if (!fs.existsSync(buildPath)) fail('нет файла билда ' + buildPath);
  const target = String(opts.target || '').toLowerCase();
  if (target && !['ab', 'draft'].includes(target)) fail('--target бывает ab (A/B-тест билдов) или draft (черновик)');
  if (String(platform).toLowerCase() === 'yandex' && !target) {
    fail('для Яндекс Игр спроси пользователя, куда загрузить билд: в A/B-тест билдов или в черновик, и повтори с --target ab или --target draft');
  }

  const rec = findCurrentSession(opts);
  const job = {
    id: Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'),
    platform: String(platform).toLowerCase(), build: buildPath, game: opts.game || '',
    account: opts.account || '', // какой аккаунт площадки; без него — тот, к которому привязан проект
    target, // Яндекс: ab — в A/B-тест билдов, draft — в черновик
    title: opts.title ? String(opts.title).slice(0, 100) : '', // Яндекс, A/B-тест: название заявки
    note: opts.note ? String(opts.note).slice(0, 1000) : '',   // Яндекс, A/B-тест: что изменилось
    dryRun: !!opts.dryRun, // только проверить вход, игру и билд, ничего не загружать
    session: rec.id, cwd: opts.cwd || process.cwd(),
    // проект билда: явный --cwd важнее проекта сессии
    projectKey: opts.cwd ? projectInfo(opts.cwd).projectKey : rec.projectKey || projectInfo(process.cwd()).projectKey,
    state: 'queued', createdAt: Date.now(),
  };
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const file = path.join(UPLOADS_DIR, job.id + '.json');
  writeJsonAtomic(file, job);
  setStatus(rec, 'working', `Загружаю билд: ${job.platform}`, 'claude');
  saveSession(rec);

  const until = Date.now() + (Number(opts.wait) || 1200) * 1000;
  let last = '';
  for (;;) {
    sleepSync(2000);
    const j = readJson(file) || job;
    if (j.progress && j.progress !== last) { last = j.progress; console.log('… ' + j.progress); }
    if (j.state === 'done') {
      const r = j.result || {};
      if (r.dryRun) {
        console.log('ПРОВЕРЕНО, НЕ ЗАГРУЖАЛ: ' + job.platform + (r.account ? ' (аккаунт ' + r.account + ')' : '') + (r.game ? ', игра ' + r.game : '') + (r.version ? ', версия ' + r.version : '') + (r.url ? ' — ' + r.url : ''));
        if (r.note) console.log('ДАЛЬШЕ: ' + r.note);
        process.exit(0);
      }
      console.log('ЗАГРУЖЕНО в черновик: ' + job.platform + (r.account ? ' (аккаунт ' + r.account + ')' : '') + (r.version ? ', версия ' + r.version : '') + (r.url ? ' — ' + r.url : ''));
      if (r.note) console.log('ДАЛЬШЕ: ' + r.note); // что пользователю сделать в кабинете (не модерация)
      process.exit(0);
    }
    if (j.state === 'failed') fail(j.error || 'неизвестная ошибка');
    if (Date.now() > until) {
      j.state = 'failed'; j.error = 'не дождался конца загрузки'; j.finishedAt = Date.now();
      try { writeJsonAtomic(file, j); } catch {}
      fail('не дождался конца загрузки');
    }
  }
}

// ───────────────────────── monitor mode ─────────────────────────
// Закреплённые «мониторы» сверху окна: периодические проверки, которые не пишут в чат.
//   node cgh.js monitor <id> <ok|wait|alert|login|error> "<текст>" [--title "Название"]
//   node cgh.js monitor <id> remove
const MON_DIR = path.join(ROOT, 'monitors');
const MON_STATES = ['ok', 'wait', 'alert', 'login', 'error', 'checking'];

function writeMonitor(id, patch) {
  fs.mkdirSync(MON_DIR, { recursive: true });
  const file = path.join(MON_DIR, safeId(id) + '.json');
  const prev = readJson(file) || { id: safeId(id), title: id, history: [] };
  const rec = Object.assign({}, prev, patch, { id: safeId(id) });
  const lastH = (prev.history || [])[(prev.history || []).length - 1] || {};
  if (patch.state && patch.state !== 'checking' && (lastH.state !== patch.state || lastH.text !== patch.text)) {
    rec.history = (prev.history || []).concat({ t: Date.now(), state: patch.state, text: patch.text }).slice(-20);
    rec.changedAt = Date.now();
  }
  writeJsonAtomic(file, rec);
  return rec;
}

function cmdMonitor(argv) {
  const title = (() => { const i = argv.indexOf('--title'); if (i < 0) return null; const t = argv[i + 1]; argv.splice(i, 2); return t; })();
  const [id, state, ...rest] = argv;
  if (!id) { console.error('Нужен id монитора'); process.exit(2); }
  if (state === 'remove') {
    try { fs.unlinkSync(path.join(MON_DIR, safeId(id) + '.json')); } catch {}
    console.log('ok · монитор ' + id + ' убран');
    return;
  }
  if (!MON_STATES.includes(state)) { console.error('Состояние: ' + MON_STATES.join(', ')); process.exit(2); }
  const patch = { state, text: clean(rest.join(' '), 200), checkedAt: Date.now(), source: 'cli' };
  if (title) patch.title = clean(title, 80);
  writeMonitor(id, patch);
  console.log(`ok · монитор ${id} → ${state}`);
}

function cmdList() {
  for (const s of allSessions().sort((a, b) => b.updatedAt - a.updatedAt)) {
    console.log(`${new Date(s.updatedAt).toLocaleString()}  ${s.status.padEnd(7)} ${s.project.padEnd(20)} ${s.text}${s.ended ? '  (завершена)' : ''}`);
  }
}

// ───────────────────────── main ─────────────────────────

function main() {
  const [mode, ...argv] = process.argv.slice(2);
  if (mode === 'hook') {
    try {
      let raw = '';
      try { raw = fs.readFileSync(0, 'utf8'); } catch {}
      if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
      const ai = argv.indexOf('--agent');
      const agent = ai >= 0 ? argv[ai + 1] : '';
      const input = normalizeHook(JSON.parse(raw || '{}'), agent);
      // Cursor ждёт ответ на beforeSubmitPrompt; печатаем до записи, чтобы не задерживать
      if (agent === 'cursor' && input.hook_event_name === 'UserPromptSubmit') process.stdout.write('{"continue":true}');
      // у Cursor нет файла общих правил — правило GameHelperAI добавляем в контекст новой сессии
      if (agent === 'cursor' && input.hook_event_name === 'SessionStart') {
        let rules = '';
        try { rules = fs.readFileSync(path.join(__dirname, 'instructions.md'), 'utf8'); } catch {}
        if (rules) process.stdout.write(JSON.stringify({ additional_context: rules }));
      }
      handleHook(input);
    } catch (e) {
      try { ensureDir(); fs.appendFileSync(path.join(ROOT, 'reporter-errors.log'), new Date().toISOString() + ' ' + (e && e.stack || e) + '\n'); } catch {}
    }
    process.exit(0);
  } else if (mode === 'set') {
    cmdSet(argv);
  } else if (mode === 'upload') {
    cmdUpload(argv);
  } else if (mode === 'monitor') {
    cmdMonitor(argv);
  } else if (mode === 'list') {
    cmdList();
  } else {
    console.log('Использование: cgh.js set <needs|done|working|error|idle> "текст"  |  cgh.js monitor <id> <state> "текст"  |  cgh.js list');
  }
}

if (require.main === module) main();

module.exports = {
  ROOT, SESS_DIR, MON_DIR, normalizeHook, handleHook, projectInfo, isIgnoredCwd, clean, cleanAnswer, summarizeFinal, readTail, entryText,
  sessionTitle, lastAssistantText, loadSession, writeJsonAtomic, UPLOADS_DIR, ALIVE_FILE, saveSession, newSession, setStatus, writeMonitor, readJson,
};
