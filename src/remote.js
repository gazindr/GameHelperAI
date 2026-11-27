'use strict';
// Задачи из Telegram: текст или голос → проект → Claude Code / Codex.
//   «в проекте спейс раннер исправь кнопку» → новая сессия Claude в SpaceRunner.
//   Ответ (reply) на сообщение бота о сессии → то же сообщение уходит в эту сессию.
// Пока идёт ход, сообщение «взялся» обновляется (что сейчас делает агент) и держит кнопку «Остановить»;
// в конце бот отвечает итогом и последним сообщением агента.
const fs = require('fs');
const { parseCommand } = require('./commands');
const { Runner, resumable } = require('./runner');
const stt = require('./stt');

const AGENT_NAME = { claude: 'Claude', codex: 'Codex' };
const PENDING_TTL = 30 * 60 * 1000;
const STICKY_TTL = 15 * 60 * 1000;
const EDIT_EVERY_MS = 12000;
const TG_MAX = 3600;

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const mins = ms => { const m = Math.round(ms / 60000); return m < 1 ? 'меньше минуты' : m + ' мин'; };

/** Markdown агента → HTML, который понимает Telegram (жирный, код, блоки кода). Теги всегда парные. */
function tgHtml(md, max = TG_MAX) {
  let src = String(md || '').replace(/\r/g, '').trim();
  let truncated = false;
  if (src.length > max) { src = src.slice(0, max).replace(/\s+\S*$/, ''); truncated = true; }
  const parts = src.split(/```[^\n]*\n?/);
  const out = parts.map((p, i) => {
    if (i % 2 === 1) return '<pre>' + esc(p.replace(/\n$/, '')) + '</pre>';
    return esc(p)
      .replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>')
      .replace(/^(\s*)[-*]\s+/gm, '$1• ');
  }).join('');
  return out + (truncated ? '\n…<i>(дальше — в программе)</i>' : '');
}

class Remote {
  /**
   * @param telegram     транспорт (src/telegram.js)
   * @param runner       запуск ходов (src/runner.js)
   * @param projects     () => [{ key, name, path, updatedAt, sessions: [{ id, agent, status, ended, updatedAt }] }]
   * @param loadSession  (id) => запись сессии
   * @param summary      () => текст /status
   */
  constructor({ telegram, runner, projects, loadSession, summary }) {
    this.tg = telegram;
    this.runner = runner;
    this.projects = projects;
    this.loadSession = loadSession;
    this.summary = summary;
    this.pending = new Map();
    this.sticky = null; // { key, until } — проект, выбранный в /projects: следующая задача без названия уйдёт туда
    this.seq = 0;
    telegram.handler = this;
  }

  enabled() { return !!this.tg.prefs.commands; }

  /** Проекты, в которые можно дать задачу: папка существует. */
  list() {
    return (this.projects() || []).filter(p => p.path && !/scratch-workspaces/i.test(p.path) && !/^local_/.test(p.name || '') && isDir(p.path));
  }

  // ───────── входящие ─────────

  async onMessage(msg) {
    const text0 = String(msg.text || msg.caption || '').trim();
    if (!this.enabled()) {
      await this.tg.send('Задачи из Telegram выключены. Включить: программа GameHelperAI → значок самолётика → «Принимать задачи из Telegram».', { reply_to_message_id: msg.message_id });
      return;
    }
    if (/^\/projects\b/i.test(text0)) return this.cmdProjects();
    if (/^\/stop\b/i.test(text0)) return this.cmdStop();
    if (/^\/\w+/.test(text0)) {
      await this.tg.send('Не знаю такой команды. /help — что я умею.');
      return;
    }

    let text = text0;
    let voice = false;
    const media = msg.voice || msg.audio || msg.video_note;
    if (media) {
      voice = true;
      text = await this.recognize(msg, media);
      if (!text) return;
    }
    if (!text) return;

    // ответ на сообщение бота о сессии → в эту же сессию
    const replyTo = msg.reply_to_message && msg.reply_to_message.message_id;
    const sid = replyTo && this.tg.sessionOf(replyTo);
    if (sid) return this.continueSession(sid, text, msg, voice);

    const projects = this.list();
    if (!projects.length) {
      await this.tg.send('Не знаю ни одного проекта: открой проект в Claude Code или Codex хотя бы раз, и он появится в программе.', { reply_to_message_id: msg.message_id });
      return;
    }
    const parsed = parseCommand(text, projects);
    const sticky = this.sticky && this.sticky.until > Date.now() && projects.find(p => p.key === this.sticky.key);
    const project = parsed.project || (!parsed.candidates.length && sticky) || null;
    const pend = this.addPending({ text, voice, agent: parsed.agent, mode: parsed.mode, msgId: msg.message_id });

    if (project && !this.tg.prefs.confirm) return this.launch(pend, project);
    if (project) return this.askConfirm(pend, project);
    return this.askProject(pend, parsed.candidates.length ? parsed.candidates : projects.slice(0, 8), !!parsed.candidates.length);
  }

  async recognize(msg, media) {
    const key = this.tg.sttKey();
    const provider = this.tg.remoteState().sttProvider;
    if (!key) {
      await this.tg.send('🎙 Чтобы я понимал голосовые, добавь ключ распознавания: программа → самолётик → «Голосовые сообщения» (Groq — бесплатно). Пока можно текстом.', { reply_to_message_id: msg.message_id });
      return '';
    }
    if ((media.file_size || 0) > 20 * 1024 * 1024) {
      await this.tg.send('🎙 Слишком длинное голосовое (больше 20 МБ).', { reply_to_message_id: msg.message_id });
      return '';
    }
    await this.tg.typing();
    try {
      const f = await this.tg.downloadFile(media.file_id);
      const hint = this.list().slice(0, 30).map(p => p.name).join(', ');
      const text = await stt.transcribe(f.buf, /\.\w+$/.test(f.name) ? f.name : 'voice.ogg', provider, key, hint);
      if (!text) {
        await this.tg.send('🎙 Не разобрал ни слова — попробуй ещё раз или напиши текстом.', { reply_to_message_id: msg.message_id });
        return '';
      }
      await this.tg.send('🎙 <i>' + esc(text) + '</i>', { reply_to_message_id: msg.message_id });
      return text;
    } catch (e) {
      await this.tg.send('🎙 Не получилось распознать: ' + esc(e.message), { reply_to_message_id: msg.message_id });
      return '';
    }
  }

  async onCallback(cb) {
    const [act, a, b] = String(cb.data || '').split(':');
    const msgId = cb.message.message_id;
    if (act === 'stop') {
      const ok = this.runner.stop(a);
      return ok ? 'Останавливаю…' : 'Уже закончилось';
    }
    if (act === 'use') {
      const p = this.list().find(x => x.key === (this.projectIndex || [])[+a]);
      if (!p) return 'Проект не найден';
      this.sticky = { key: p.key, until: Date.now() + STICKY_TTL };
      await this.tg.send(`📁 <b>${esc(p.name)}</b> — пиши задачу, она уйдёт сюда (если в ней не назван другой проект).`);
      return p.name;
    }
    const pend = this.pending.get(a);
    if (!pend) { await this.tg.edit(msgId, '⌛ Это предложение устарело — напиши задачу ещё раз.', null).catch(() => {}); return 'Устарело'; }
    if (act === 'x') {
      this.pending.delete(a);
      await this.tg.edit(msgId, '✖ Отменено', null).catch(() => {});
      return 'Отменено';
    }
    if (act === 'other') {
      await this.tg.edit(msgId, 'В какой проект?', this.projectButtons(pend, this.list().slice(0, 12))).catch(() => {});
      return '';
    }
    if (act === 'ag') { // переключить агента в подтверждении
      pend.agent = pend.agent === 'codex' ? 'claude' : 'codex';
      const p = this.list().find(x => x.key === pend.projectKey);
      if (p) await this.tg.edit(msgId, this.confirmText(pend, p), this.confirmButtons(pend)).catch(() => {});
      return AGENT_NAME[pend.agent];
    }
    if (act === 'p' || act === 'go') {
      const key = act === 'p' ? (pend.options || [])[+b] : pend.projectKey;
      const p = this.list().find(x => x.key === key);
      if (!p) return 'Проект не найден';
      this.pending.delete(a);
      await this.tg.edit(msgId, `📁 ${esc(p.name)}`, null).catch(() => {});
      await this.launch(pend, p);
      return '';
    }
    return '';
  }

  // ───────── выбор проекта ─────────

  addPending(p) {
    for (const [k, v] of this.pending) if (Date.now() - v.at > PENDING_TTL) this.pending.delete(k);
    const id = (++this.seq).toString(36);
    const rec = Object.assign({ id, at: Date.now() }, p);
    this.pending.set(id, rec);
    return rec;
  }

  projectButtons(pend, list) {
    pend.options = list.map(p => p.key);
    const rows = [];
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map((p, j) => ({ text: '📁 ' + cut(p.name, 28), callback_data: `p:${pend.id}:${i + j}` })));
    }
    rows.push([{ text: '✖ Отмена', callback_data: 'x:' + pend.id }]);
    return { inline_keyboard: rows };
  }

  async askProject(pend, list, guessed) {
    const head = guessed ? 'Не уверен, какой проект. Это какой?' : 'В какой проект отдать задачу?';
    await this.tg.send(`${head}\n<i>«${esc(cut(pend.text, 300))}»</i>`, { reply_to_message_id: pend.msgId, reply_markup: this.projectButtons(pend, list) });
  }

  confirmText(pend, p) {
    const agent = this.pickAgent(pend, p);
    return `Отдать <b>${esc(AGENT_NAME[agent])}</b> в <b>${esc(p.name)}</b>?\n<i>«${esc(cut(pend.text, 300))}»</i>`;
  }

  confirmButtons(pend) {
    const other = pend.agent === 'codex' ? 'Claude' : 'Codex';
    return { inline_keyboard: [
      [{ text: '▶️ Запустить', callback_data: 'go:' + pend.id }],
      [{ text: '📁 Другой проект', callback_data: 'other:' + pend.id }, { text: '🔁 ' + other, callback_data: 'ag:' + pend.id }],
      [{ text: '✖ Отмена', callback_data: 'x:' + pend.id }],
    ] };
  }

  async askConfirm(pend, p) {
    pend.projectKey = p.key;
    if (!pend.agent) pend.agent = this.pickAgent(pend, p);
    await this.tg.send(this.confirmText(pend, p), { reply_to_message_id: pend.msgId, reply_markup: this.confirmButtons(pend) });
  }

  /** Агент: названный в тексте → из настроек → тот, что последним работал в проекте → Claude. */
  pickAgent(pend, p) {
    if (pend.agent) return pend.agent;
    const pref = this.tg.remoteState().agent;
    if (pref === 'claude' || pref === 'codex') return pref;
    const last = (p.sessions || []).filter(s => s.agent === 'claude' || s.agent === 'codex' || !s.agent)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
    return last && last.agent === 'codex' ? 'codex' : 'claude';
  }

  // ───────── запуск ─────────

  async launch(pend, p) {
    const agent = this.pickAgent(pend, p);
    let resumeId = null;
    if (pend.mode === 'continue') {
      const s = (p.sessions || []).filter(x => (x.agent || 'claude') === agent && resumable(x) && !this.runner.busy(x.id))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (s) resumeId = s.id;
    }
    return this.start({ agent, cwd: p.path, prompt: pend.text, resumeId, voice: pend.voice, msgId: pend.msgId, projectName: p.name });
  }

  /**
   * Голосовая команда с компьютера (кодовое слово, src/wake.js). Кнопок тут нет: проект надо назвать,
   * иначе ничего не запускаем. → { ok, project, agent, error }
   */
  async voiceCommand(text) {
    const projects = this.list();
    if (!projects.length) return { ok: false, error: 'Нет ни одного проекта' };
    const parsed = parseCommand(text, projects);
    const sticky = this.sticky && this.sticky.until > Date.now() && projects.find(p => p.key === this.sticky.key);
    const p = parsed.project || (!parsed.candidates.length && sticky) || null;
    if (!p) {
      const names = parsed.candidates.slice(0, 3).map(x => x.name).join(', ');
      return { ok: false, error: names ? 'Не уверен, какой проект: ' + names + ' — назови точнее' : 'Не понял, в каком проекте — назови его' };
    }
    const agent = this.pickAgent({ agent: parsed.agent }, p);
    let resumeId = null;
    if (parsed.mode === 'continue') {
      const s = (p.sessions || []).filter(x => (x.agent || 'claude') === agent && resumable(x) && !this.runner.busy(x.id))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (s) resumeId = s.id;
    }
    try {
      await this.runner.start({ agent, cwd: p.path, prompt: text, resumeId, voice: true, origin: { kind: 'voice' } });
    } catch (e) { return { ok: false, error: e.message }; }
    return { ok: true, project: p.name, agent: AGENT_NAME[agent] };
  }

  async continueSession(sid, text, msg, voice) {
    let s = this.loadSession(sid);
    if (!s) {
      // карточки нет (убрали из списка или папка временная) — агента и папку знает прошлый запуск
      const run = [...this.runner.runs.values()].find(r => r.sessionId === sid);
      if (run) s = { id: sid, agent: run.agent, cwd: run.cwd, project: run.project };
    }
    if (!s || !resumable(s)) {
      await this.tg.send('Эту сессию нельзя продолжить отсюда (её нет или она не из Claude Code / Codex). Напиши задачу обычным сообщением — начну новую.', { reply_to_message_id: msg.message_id });
      return;
    }
    return this.start({ agent: s.agent || 'claude', cwd: s.cwd || s.projectPath, prompt: text, resumeId: sid, voice, msgId: msg.message_id, projectName: s.project, title: s.title });
  }

  async start({ agent, cwd, prompt, resumeId, voice, msgId, projectName, title }) {
    let run;
    try {
      run = await this.runner.start({ agent, cwd, prompt, resumeId, voice, origin: { kind: 'telegram', msgId } });
    } catch (e) {
      await this.tg.send('⚠️ Не запустил: ' + esc(e.message), { reply_to_message_id: msgId });
      return;
    }
    run.tg = { msgId, projectName: projectName || run.project, title: title || '', lastEdit: 0 };
    try {
      const m = await this.tg.send(this.progressText(run), { reply_to_message_id: msgId, reply_markup: this.stopButton(run) });
      run.tg.startMsg = m && m.message_id;
    } catch {}
  }

  stopButton(run) {
    return { inline_keyboard: [[{ text: '⏹ Остановить', callback_data: 'stop:' + run.id }]] };
  }

  progressText(run) {
    const where = run.resumeId ? (run.tg.title ? `сессия «${esc(cut(run.tg.title, 40))}»` : 'та же сессия') : 'новая сессия';
    const lines = [`▶️ <b>${esc(run.tg.projectName)}</b> · ${AGENT_NAME[run.agent]} · ${where}`];
    lines.push(`<i>«${esc(cut(run.prompt, 200))}»</i>`);
    if (run.activity) lines.push('🔧 ' + esc(run.activity) + ' · ' + mins(Date.now() - run.startedAt));
    else lines.push('⏳ взялся за работу');
    return lines.join('\n');
  }

  /** События хода (из Runner): обновляем сообщение «взялся», в конце — итог. */
  async onRunEvent(type, run) {
    if (!run.tg || !run.origin || run.origin.kind !== 'telegram') return;
    if (type === 'activity') {
      if (!run.tg.startMsg || Date.now() - run.tg.lastEdit < EDIT_EVERY_MS || run.tg.editing) return;
      run.tg.editing = true;
      run.tg.lastEdit = Date.now();
      try { await this.tg.edit(run.tg.startMsg, this.progressText(run), this.stopButton(run)); } catch {}
      run.tg.editing = false;
      return;
    }
    if (type !== 'finish') return;
    const o = Runner.outcome(run);
    const emoji = { done: '🟢', needs: '🟠', error: '🔴', stopped: '⏹' }[o.status] || '⚪';
    const label = { done: 'готово', needs: 'ждёт тебя', error: 'ошибка', stopped: 'остановлено' }[o.status];
    const took = mins(run.endedAt - run.startedAt);
    if (run.tg.startMsg) {
      if (run.sessionId) this.tg.remember(run.tg.startMsg, run.sessionId);
      await this.tg.edit(run.tg.startMsg,
        `${emoji} <b>${esc(run.tg.projectName)}</b> · ${AGENT_NAME[run.agent]} · ${label} · ${took}\n<i>«${esc(cut(run.prompt, 200))}»</i>`, null).catch(() => {});
    }
    const lines = [`${emoji} <b>${esc(run.tg.projectName)}</b> · ${label}`];
    if (o.status === 'error' || o.status === 'stopped') {
      if (o.short && o.status === 'error') lines.push(esc(o.short));
    } else {
      if (o.short) lines.push('<b>' + esc(o.short) + '</b>');
      const body = o.answer || o.text;
      if (body && body.trim() !== String(o.short || '').trim()) lines.push('', tgHtml(body));
    }
    if (run.sessionId) lines.push('', '<i>↩️ ответь на это сообщение — продолжу в этой же сессии</i>');
    try {
      const m = await this.tg.send(lines.join('\n'), { reply_to_message_id: run.tg.msgId });
      if (m && run.sessionId) this.tg.remember(m.message_id, run.sessionId);
    } catch (e) {
      // если сломалась разметка — шлём без неё
      try {
        const m = await this.tg.send(esc(`${label}: ${o.short || ''}\n\n${cut(o.answer || o.text, TG_MAX)}`), { reply_to_message_id: run.tg.msgId });
        if (m && run.sessionId) this.tg.remember(m.message_id, run.sessionId);
      } catch {}
    }
  }

  // ───────── команды ─────────

  async cmdProjects() {
    const list = this.list().slice(0, 14);
    if (!list.length) { await this.tg.send('Проектов пока нет.'); return; }
    this.projectIndex = list.map(p => p.key);
    const dot = { needs: '🟠', working: '🔵', done: '🟢', error: '🔴', idle: '⚪' };
    const rows = [];
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map((p, j) => ({ text: (dot[p.status] || '⚪') + ' ' + cut(p.name, 26), callback_data: 'use:' + (i + j) })));
    }
    await this.tg.send('Выбери проект — следующая задача уйдёт туда. Или просто назови его в задаче.', { reply_markup: { inline_keyboard: rows } });
  }

  async cmdStop() {
    const act = this.runner.active();
    if (!act.length) { await this.tg.send('Сейчас ничего не идёт.'); return; }
    const rows = act.map(r => [{ text: `⏹ ${cut(r.project, 20)} · ${cut(r.prompt, 24)}`, callback_data: 'stop:' + r.id }]);
    await this.tg.send('Что остановить?', { reply_markup: { inline_keyboard: rows } });
  }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

module.exports = { Remote, tgHtml };
