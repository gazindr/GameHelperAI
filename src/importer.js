'use strict';
// Подтягивает все сессии Claude Code из транскриптов (~/.claude/projects/*/<id>.jsonl),
// даже те, что были открыты до установки хуков. Сессии, которые уже ведут хуки, не трогает.
const fs = require('fs');
const path = require('path');
const os = require('os');
const R = require('../reporter/cgh');

const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const MAX_AGE = 14 * 24 * 3600 * 1000;
const WORKING_WINDOW = 3 * 60 * 1000;
const ENDED_AFTER = 48 * 3600 * 1000;

function readHead(file, bytes = 256 * 1024) {
  const out = [];
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    for (const line of buf.slice(0, n).toString('utf8').split('\n')) {
      try { out.push(JSON.parse(line)); } catch {}
    }
  } catch {}
  return out;
}

function findCwd(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type === 'relocated' && e.relocatedCwd) return e.relocatedCwd;
    if (e.cwd) return e.cwd;
  }
  return null;
}

function isRealPrompt(e) {
  if (e.type !== 'user' || e.isSidechain || e.isMeta) return false;
  const c = e.message && e.message.content;
  if (Array.isArray(c) && c.some(x => x && x.type === 'tool_result')) return false;
  const t = R.entryText(e).trim();
  return !!t && !t.startsWith('<');
}

function analyze(file, st) {
  const entries = R.readTail(file, 1536 * 1024);
  const cwd = findCwd(entries) || findCwd(readHead(file));
  if (!cwd || R.isIgnoredCwd(cwd)) return null;

  let prompt = '';
  for (let i = entries.length - 1; i >= 0 && !prompt; i--) {
    const e = entries[i];
    if (e.type === 'last-prompt' && e.lastPrompt) prompt = e.lastPrompt;
    else if (isRealPrompt(e)) prompt = R.entryText(e);
  }

  const conv = entries.filter(e => (e.type === 'user' || e.type === 'assistant') && !e.isSidechain);
  const last = conv[conv.length - 1];
  const lastIsFinal = last && last.type === 'assistant' &&
    Array.isArray(last.message && last.message.content) &&
    !last.message.content.some(x => x && x.type === 'tool_use') && R.entryText(last).trim();

  let status, text, reply = '';
  if (Date.now() - st.mtimeMs < WORKING_WINDOW && last && !lastIsFinal) {
    status = 'working';
    text = R.clean(prompt, 140) || 'В работе';
  } else {
    let lastText = '';
    for (let i = conv.length - 1; i >= 0 && !lastText; i--) if (conv[i].type === 'assistant') lastText = R.entryText(conv[i]).trim();
    if (lastText) { ({ status, text } = R.summarizeFinal(lastText)); reply = R.cleanAnswer(lastText); }
    else { status = 'idle'; text = 'Сессия открыта'; }
  }

  return { cwd, title: R.sessionTitle(entries), prompt: R.clean(prompt, 140), status, text, reply };
}

/** Один проход импорта. Возвращает число обновлённых сессий. */
function importAll() {
  let changed = 0;
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch { return 0; }
  const now = Date.now();
  for (const d of dirs) {
    const dp = path.join(PROJECTS, d);
    let files = [];
    try { files = fs.readdirSync(dp); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const file = path.join(dp, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (!st.isFile() || now - st.mtimeMs > MAX_AGE) continue;
      const id = f.slice(0, -6);
      const existing = R.loadSession(id);
      if (existing && existing.source !== 'import') {
        // сессию ведут хуки; один раз подтягиваем последний ответ, если его ещё нет
        if (!existing.reply && !existing.replyChecked) {
          const t = R.cleanAnswer(R.lastAssistantText(file));
          if (t) existing.reply = { text: t, t: existing.updatedAt };
          existing.replyChecked = true;
          R.saveSession(existing); changed++;
        }
        continue;
      }
      if (existing && existing.importedMtime === st.mtimeMs) {
        const ended = now - st.mtimeMs > ENDED_AFTER;
        if (existing.ended !== ended) { existing.ended = ended; R.saveSession(existing); changed++; }
        continue;
      }
      const a = analyze(file, st);
      if (!a) continue;
      const rec = existing || R.newSession(id, a.cwd);
      Object.assign(rec, R.projectInfo(a.cwd), { cwd: a.cwd });
      const statusChanged = rec.status !== a.status || rec.text !== a.text;
      rec.title = a.title || rec.title || '';
      if (a.prompt) {
        if (rec.prompt && rec.prompt === a.prompt && rec.status !== a.status) rec.recurring = true;
        rec.prompt = a.prompt;
      }
      rec.status = a.status;
      if (a.reply) rec.reply = { text: a.reply, t: Math.round(st.mtimeMs) };
      rec.text = a.text;
      rec.source = 'import';
      rec.transcript = file;
      rec.importedMtime = st.mtimeMs;
      rec.updatedAt = Math.round(st.mtimeMs);
      rec.startedAt = Math.round(Math.min(st.birthtimeMs || st.mtimeMs, rec.startedAt || Infinity));
      rec.ended = now - st.mtimeMs > ENDED_AFTER;
      rec.quiet = !existing; // впервые найденные — без «НОВОЕ» и без уведомлений
      if (statusChanged) {
        rec.history = (rec.history || []).concat({ t: rec.updatedAt, status: a.status, text: a.text }).slice(-40);
      }
      R.saveSession(rec);
      changed++;
    }
  }
  return changed;
}

module.exports = { importAll };
