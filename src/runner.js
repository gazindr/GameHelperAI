'use strict';
// Управление сессиями агентов из программы: новая задача в проекте, сообщение в существующую сессию, остановка.
//   Claude Code: claude -p --output-format stream-json [--resume <id>] — тот же id сессии, хуки и правила работают как обычно.
//   Codex:       codex exec --json [resume <thread>] — тот же тред.
// Ход идёт в фоне без окна; ответ агента и его статус программа получает из потока событий,
// а хуки параллельно ведут карточку сессии, как у любой другой.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const R = require('../reporter/cgh');

const MAX_RUN_MS = 3 * 3600 * 1000;      // дольше трёх часов один ход не живёт
const KEEP_FINISHED_MS = 10 * 60 * 1000; // законченные ходы помним 10 минут (кнопки, ответ в Telegram)
const OUT_DIR = path.join(R.ROOT, 'runs');

// права для хода без человека рядом
const PERMS = ['auto', 'edits', 'full'];
const CLAUDE_PERM = { auto: ['--permission-mode', 'auto'], edits: ['--permission-mode', 'acceptEdits'], full: ['--permission-mode', 'bypassPermissions'] };
// --approve-for-me — аналог auto у Claude: запросы на выход из песочницы проверяет автоматический ревьюер
const CODEX_PERM_NEW = { auto: ['--approve-for-me'], edits: ['-s', 'workspace-write'], full: ['--dangerously-bypass-approvals-and-sandbox'] };
const CODEX_PERM_RESUME = { auto: ['-c', 'sandbox_mode="workspace-write"'], edits: ['-c', 'sandbox_mode="workspace-write"'], full: ['--dangerously-bypass-approvals-and-sandbox'] };

const REMOTE_NOTE = [
  'Эта задача пришла через программу GameHelperAI (из Telegram или из её окна): пользователь, скорее всего, не у компьютера',
  'и увидит только твоё последнее сообщение. Не задавай вопросы через инструменты выбора — их некому показать; если без',
  'решения пользователя дальше никак, закончи ход коротким вопросом текстом. Последнее сообщение пиши кратко и по делу:',
  'что сделано, что проверить, что нужно от пользователя. Если текст надиктован голосом, в нём могут быть ошибки распознавания.',
].join(' ');

const safeId = s => String(s || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
/** id, с которым сессию можно продолжить: UUID у Claude, id треда у Codex (наши запасные cwd-… — нельзя). */
function resumable(s) {
  if (!s || !s.id || /^cwd-/.test(s.id)) return false;
  const agent = s.agent || 'claude';
  if (agent === 'claude') return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.id);
  if (agent === 'codex') return /^[A-Za-z0-9_-]{6,}$/.test(s.id);
  return false;
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  else try { process.kill(pid, 'SIGTERM'); } catch {}
}

class Runner {
  /**
   * @param findCli   (engine) => Promise<путь к claude.exe / codex.exe>
   * @param getPerm   () => 'auto' | 'edits' | 'full'
   * @param onChange  () => void — перерисовать окно
   * @param onEvent   (type, run) => void — 'start' | 'activity' | 'finish'
   */
  constructor({ findCli, getPerm, onChange, onEvent }) {
    this.findCli = findCli;
    this.getPerm = getPerm || (() => 'auto');
    this.onChange = onChange || (() => {});
    this.onEvent = onEvent || (() => {});
    this.runs = new Map();
  }

  active() { return [...this.runs.values()].filter(r => !r.endedAt); }

  /** Ход, который сейчас идёт в этой сессии. */
  busy(sessionId) { return this.active().find(r => r.sessionId === sessionId) || null; }

  /** Сообщения о сессии в Telegram шлёт сам запуск (он отвечает на твоё сообщение), обычные уведомления не дублируем. */
  ownsTelegram(sessionId) {
    for (const r of this.runs.values()) {
      if (r.sessionId === sessionId && r.origin && r.origin.kind === 'telegram' && (!r.endedAt || Date.now() - r.endedAt < 60000)) return true;
    }
    return false;
  }

  publicState() {
    this.prune();
    return [...this.runs.values()].map(r => ({
      id: r.id, agent: r.agent, project: r.project, projectKey: r.projectKey, sessionId: r.sessionId,
      prompt: R.clean(r.prompt, 140), status: r.status, activity: r.activity, startedAt: r.startedAt, endedAt: r.endedAt || 0,
      origin: r.origin ? r.origin.kind : 'app', error: r.error || '',
    }));
  }

  prune() {
    for (const [id, r] of this.runs) if (r.endedAt && Date.now() - r.endedAt > KEEP_FINISHED_MS) this.runs.delete(id);
  }

  /**
   * Запустить ход.
   * @param agent     'claude' | 'codex'
   * @param cwd       папка проекта
   * @param prompt    текст задачи
   * @param resumeId  продолжить эту сессию (иначе новая)
   * @param origin    { kind: 'telegram', chatId, msgId } | { kind: 'app' }
   */
  async start({ agent, cwd, prompt, resumeId, origin, voice, force }) {
    agent = agent === 'codex' ? 'codex' : 'claude';
    prompt = String(prompt || '').trim();
    if (!prompt) throw new Error('Пустая задача');
    if (!cwd || !fs.existsSync(cwd)) throw new Error('Папка проекта не найдена: ' + (cwd || '—'));
    if (resumeId && this.busy(resumeId)) throw new Error('В этой сессии уже идёт работа — дождись ответа или останови её');
    if (resumeId && !force) {
      const s = R.loadSession(resumeId);
      if (s && s.status === 'working' && !s.ended && Date.now() - (s.updatedAt || 0) < 15 * 60000) {
        throw new Error('Эта сессия сейчас работает (в приложении или терминале) — дождись, пока она закончит');
      }
    }
    const exe = (await this.findCli(agent)) || (await this.findCli(agent, true));
    if (!exe) throw new Error(`Не нашёл ${agent === 'codex' ? 'Codex' : 'Claude Code'} на этом компьютере`);

    const info = R.projectInfo(cwd);
    const run = {
      id: Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
      agent, cwd, prompt, resumeId: resumeId || null, sessionId: resumeId || null, origin: origin || { kind: 'app' },
      project: info.project, projectKey: info.projectKey, voice: !!voice,
      status: 'working', activity: null, startedAt: Date.now(), endedAt: 0, result: '', error: '',
    };
    this.runs.set(run.id, run);
    const perm = PERMS.includes(this.getPerm()) ? this.getPerm() : 'auto';
    try {
      if (agent === 'codex') this.spawnCodex(run, exe, perm); else this.spawnClaude(run, exe, perm);
    } catch (e) {
      this.runs.delete(run.id);
      throw e;
    }
    this.onEvent('start', run);
    this.onChange();
    return run;
  }

  spawnClaude(run, exe, perm) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', ...CLAUDE_PERM[perm], '--permission-prompts', 'none'];
    if (run.resumeId) args.push('--resume', run.resumeId);
    else args.push('--append-system-prompt', REMOTE_NOTE);
    const child = this.spawn(exe, args, run.cwd);
    run.child = child;
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line[0] === '{') { try { this.onClaudeLine(run, JSON.parse(line)); } catch {} }
      }
    });
    this.finishOnExit(run, child);
    child.stdin.end(run.prompt);
  }

  onClaudeLine(run, j) {
    if (j.session_id && !run.sessionId) { run.sessionId = j.session_id; this.markRemote(run); this.onChange(); }
    if (j.type === 'assistant' && j.message && Array.isArray(j.message.content)) {
      for (const c of j.message.content) {
        if (c.type === 'tool_use') this.setActivity(run, activityOf(c.name, c.input));
      }
    } else if (j.type === 'result') {
      run.result = String(j.result || '');
      if (j.is_error) run.error = run.result || j.subtype || 'ошибка';
      run.gotResult = true;
    }
  }

  spawnCodex(run, exe, perm) {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    run.outFile = path.join(OUT_DIR, 'codex-' + run.id + '.txt');
    const common = ['--json', '--skip-git-repo-check', '-o', run.outFile];
    const args = run.resumeId
      ? ['exec', 'resume', ...common, ...CODEX_PERM_RESUME[perm], run.resumeId, '-']
      : ['exec', ...common, ...CODEX_PERM_NEW[perm], '-C', run.cwd, '-'];
    const child = this.spawn(exe, args, run.cwd);
    run.child = child;
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line[0] === '{') { try { this.onCodexLine(run, JSON.parse(line)); } catch {} }
      }
    });
    this.finishOnExit(run, child);
    child.stdin.end(run.resumeId ? run.prompt : REMOTE_NOTE + '\n\nЗадача:\n' + run.prompt);
  }

  onCodexLine(run, j) {
    if (j.type === 'thread.started' && j.thread_id && !run.sessionId) { run.sessionId = j.thread_id; this.markRemote(run); this.onChange(); }
    const it = j.item || {};
    if (j.type === 'item.started' || j.type === 'item.completed') {
      if (it.type === 'command_execution') this.setActivity(run, 'Команда: ' + R.clean(it.command, 60));
      else if (it.type === 'file_change') this.setActivity(run, 'Правит файлы');
      else if (it.type === 'web_search') this.setActivity(run, 'Смотрит в интернете');
      else if (it.type === 'mcp_tool_call') this.setActivity(run, activityOf('mcp__' + (it.server || '') + '__' + (it.tool || ''), {}));
      else if (it.type === 'agent_message' && it.text) run.result = String(it.text);
    }
    if (j.type === 'turn.failed') run.error = (j.error && j.error.message) || 'ход не удался';
    if (j.type === 'error' && j.message && !/unrecognized configuration|reconnecting/i.test(j.message)) run.lastErr = j.message;
    if (j.type === 'turn.completed') run.gotResult = true;
  }

  spawn(exe, args, cwd) {
    const isCmd = /\.cmd$/i.test(exe); // npm-обёртка запускается только через оболочку
    const opts = {
      cwd, windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, CGH_MONITOR: undefined, CGH_REMOTE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    const q = a => /^[\w.,=:\\/-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '\\"')}"`;
    const child = isCmd ? spawn(`"${exe}" ${args.map(q).join(' ')}`, { ...opts, shell: true }) : spawn(exe, args, opts);
    child.stdin.on('error', () => {});
    child.stderrText = '';
    child.stderr.on('data', d => { child.stderrText = (child.stderrText + d).slice(-4000); });
    return child;
  }

  finishOnExit(run, child) {
    const timer = setTimeout(() => { run.timedOut = true; killTree(child.pid); }, MAX_RUN_MS);
    let done = false;
    const finish = code => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      run.child = null;
      run.endedAt = Date.now();
      if (run.outFile) {
        try { const t = fs.readFileSync(run.outFile, 'utf8').trim(); if (t) run.result = t; fs.unlinkSync(run.outFile); } catch {}
      }
      const err = String(child.stderrText || '');
      if (run.stopped) { run.status = 'stopped'; }
      else if (run.timedOut) { run.status = 'error'; run.error = 'Ход шёл дольше трёх часов — остановил'; }
      else if (run.error) { run.status = 'error'; }
      else if (!run.gotResult && !run.result) {
        run.status = 'error';
        run.error = loginHint(err + ' ' + (run.lastErr || '')) || lastLine(run.lastErr || err) || (code == null ? 'процесс завершился' : 'код выхода ' + code);
      } else run.status = 'done';
      this.syncSession(run);
      this.onEvent('finish', run);
      this.onChange();
    };
    child.on('error', e => { run.error = run.error || String(e.message || e); finish(-1); });
    child.on('close', finish);
  }

  setActivity(run, text) {
    if (!text || run.activity === text) return;
    run.activity = text;
    run.activityAt = Date.now();
    this.onEvent('activity', run);
    this.onChange();
  }

  /** Карточка сессии знает, что её ведёт программа (хуки создадут её чуть позже, если ещё нет). */
  markRemote(run) {
    if (R.isIgnoredCwd(run.cwd)) return; // временные папки в программе не показываем (как и хуки)
    try {
      const rec = R.loadSession(run.sessionId) || R.newSession(run.sessionId, run.cwd);
      rec.agent = run.agent;
      rec.remote = { origin: run.origin.kind, runId: run.id, at: run.startedAt };
      if (rec.status !== 'working') { R.setStatus(rec, 'working', R.clean(run.prompt, 140) || 'В работе', 'remote'); rec.prompt = R.clean(run.prompt, 140); rec.turnStartedAt = run.startedAt; }
      R.saveSession(rec);
    } catch {}
  }

  /** После хода: ответ в карточку; если хуки статус не выставили (или не сработали) — ставим сами. */
  syncSession(run) {
    if (!run.sessionId || R.isIgnoredCwd(run.cwd)) return;
    try {
      const rec = R.loadSession(run.sessionId) || R.newSession(run.sessionId, run.cwd);
      rec.agent = run.agent;
      rec.activity = null;
      if (run.result) rec.reply = { text: R.cleanAnswer(run.result), t: Date.now() };
      const hookDone = rec.updatedAt >= run.startedAt && rec.status !== 'working' && rec.source !== 'remote';
      if (run.status === 'error') R.setStatus(rec, 'error', R.clean(run.error, 160) || 'Ошибка', 'remote');
      else if (run.status === 'stopped') R.setStatus(rec, 'idle', 'Остановлено', 'remote');
      else if (!hookDone) { const s = R.summarizeFinal(run.result); R.setStatus(rec, s.status, s.text, 'remote'); }
      R.saveSession(rec);
    } catch {}
  }

  stop(runId) {
    const run = this.runs.get(runId) || this.active().find(r => r.sessionId === runId);
    if (!run || run.endedAt) return false;
    run.stopped = true;
    if (run.child) killTree(run.child.pid);
    return true;
  }

  stopAll() { for (const r of this.active()) this.stop(r.id); }

  /** Итог хода для пользователя: { status: done|needs|error|stopped, short, text } */
  static outcome(run) {
    if (run.status === 'stopped') return { status: 'stopped', short: 'Остановлено', text: '' };
    if (run.status === 'error') return { status: 'error', short: R.clean(run.error, 300) || 'Ошибка', text: '' };
    let rec = null;
    try { rec = run.sessionId && R.loadSession(run.sessionId); } catch {}
    const fresh = rec && rec.updatedAt >= run.startedAt && rec.status !== 'working';
    const s = fresh ? { status: rec.status, text: rec.text } : R.summarizeFinal(run.result);
    const answer = fresh && rec.answer && rec.answer.t >= run.startedAt ? rec.answer.text : '';
    return { status: s.status === 'needs' ? 'needs' : s.status === 'error' ? 'error' : 'done', short: s.text, answer, text: run.result };
  }
}

function lastLine(s) {
  const lines = String(s || '').split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^\s*at /.test(l));
  return R.clean(lines.pop() || '', 200);
}

function loginHint(s) {
  if (/not logged in|\/login|invalid api key|please (log|sign) in|codex login|unauthorized/i.test(s)) return 'Агент не вошёл в аккаунт — войди в него на компьютере';
  return '';
}

/** То же описание действия, что пишут хуки (reporter/cgh.js). */
function activityOf(name, input) {
  input = input || {};
  const base = f => (f ? String(f).replace(/\\/g, '/').split('/').pop() : '');
  switch (name) {
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': return 'Правит ' + base(input.file_path || input.notebook_path);
    case 'Read': return 'Читает ' + base(input.file_path || input.path);
    case 'Bash': case 'PowerShell': return 'Команда: ' + R.clean(input.description || input.command, 60);
    case 'Grep': case 'Glob': return 'Ищет в коде';
    case 'Agent': case 'Task': return 'Агент: ' + R.clean(input.description, 50);
    case 'WebFetch': case 'WebSearch': return 'Смотрит в интернете';
    case 'TodoWrite': case 'ToolSearch': case 'Skill': return null;
    default:
      if (/unity/i.test(name)) return 'Работает в Unity';
      if (/browser|chrome/i.test(name)) return 'Работает в браузере';
      if (/blender/i.test(name)) return 'Работает в Blender';
      if (/^mcp__ccd_turn__|update_plan|wrap_up/.test(name)) return null;
      return R.clean(String(name || '').replace(/^mcp__[^_]+__/, '').replace(/_/g, ' '), 40);
  }
}

module.exports = { Runner, resumable, PERMS, safeId };
