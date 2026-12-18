'use strict';
// Telegram-бот: присылает сообщения, когда ИИ (Claude Code / Codex) что-то сделал или ждёт тебя.
// Токен вводит пользователь в окне программы; хранится зашифрованным (Windows DPAPI через safeStorage).
// Привязка чата — по одноразовому коду: ссылка t.me/<бот>?start=<код>, чужие чаты игнорируются.
// Обратно бот принимает задачи текстом и голосом (их разбирает src/remote.js) и нажатия кнопок.
const crypto = require('crypto');
const secrets = require('./secrets');
const { net, safeStorage, powerMonitor } = require('electron');

const API = process.env.CGH_TELEGRAM_API || 'https://api.telegram.org';
// commands — принимать задачи из чата (выключено, пока не включишь в окне программы)
const DEFAULT_PREFS = { done: true, needs: true, monitors: true, awayOnly: false, commands: false, confirm: false };
const MSG_MAP_MAX = 400; // сколько последних сообщений бота помнить «это про такую-то сессию»
const AWAY_SEC = 300;                    // «отошёл» = 5 минут без мыши и клавиатуры
const DEFER_MAX_MS = 24 * 3600 * 1000;   // отложенное старше суток уже не шлём
const SEEN_GRACE_MS = 3000;              // ввод в первые секунды после события — ещё «до него» (печатал, когда пришло)
const EMOJI = { needs: '🟠', done: '🟢', working: '🔵', error: '🔴', idle: '⚪' };
const LABEL = { needs: 'нужно твоё действие', done: 'готово', working: 'в работе', error: 'ошибка', idle: 'ожидает' };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const hhmm = t => new Date(t || Date.now()).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

/** Находки монитора «Спросить ИИ» со ссылками на источники. Одна находка уже есть в тексте — от неё только ссылка. */
function newsLines(news) {
  const list = Array.isArray(news) ? news.slice(0, 5) : [];
  const src = n => {
    try {
      const u = new URL(n.url);
      if (!/^https?:$/.test(u.protocol)) return '';
      return `<a href="${esc(u.href).replace(/"/g, '&quot;')}">${esc(u.hostname.replace(/^www\./, ''))}</a>`;
    } catch { return ''; }
  };
  if (list.length === 1) return src(list[0]) ? '\n' + src(list[0]) : '';
  const kind = n => n.kind === 'rumor' ? 'слух: ' : n.kind === 'official' ? 'официально: ' : '';
  return list.map(n => `\n• ${kind(n)}${esc(n.text)}${src(n) ? ' — ' + src(n) : ''}`).join('');
}

class Telegram {
  /**
   * @param cfg       общий конфиг программы (раздел cfg.telegram)
   * @param save      сохранить конфиг
   * @param onChange  перерисовать окно
   * @param summary   () => текст для /status
   * @param stillRelevant (ev) => true, если событие всё ещё актуально (статус тот же, ты его не открыл)
   */
  constructor(cfg, save, onChange, summary, stillRelevant) {
    this.cfg = cfg; this.save = save; this.onChange = onChange; this.summary = summary;
    this.stillRelevant = stillRelevant || (() => true);
    this.gen = 0;
    this.queue = [];
    this.deferred = new Map(); // ключ события → ev; ждут, пока ты отойдёшь от компьютера
    // отложенное переживает перезапуск программы (иначе всё накопленное за день пропадало бы)
    for (const ev of (this.t && Array.isArray(this.t.deferred) ? this.t.deferred : [])) {
      if (ev && ev.kind && Date.now() - (ev.deferredAt || 0) <= DEFER_MAX_MS) this.deferred.set(ev.kind + ':' + (ev.id || ev.project), ev);
    }
    this.deferTimer = null;
    this.sending = false;
    this.lastError = null;
    this.handler = null; // { onMessage(msg), onCallback(cb) } — задачи из чата (src/remote.js)
    this.presence = null; // src/presence.js: за работой ли ты
  }

  get t() { return this.cfg.telegram || null; }
  get prefs() { return Object.assign({}, DEFAULT_PREFS, (this.t && this.t.prefs) || {}); }

  /**
   * Токен бота. Расшифрованный держим в памяти (ключ кэша — сама шифровка, так что новый токен его сбрасывает).
   * Не получилось — причина в this.tokenError, при следующем вызове пробуем снова.
   * Главный случай «не расшифровывается»: токен сохранила копия программы, запущенная из Claude Desktop.
   * Windows подсовывает такой копии свою папку AppData, а с ней и свой ключ шифрования Electron (Local State),
   * и обычная программа этот токен прочитать не может никогда — нужно вставить его заново (setToken).
   */
  token() {
    const t = this.t;
    if (!t) return null;
    if (t.tokenEnc) {
      if (this.tokenCache && this.tokenCache.enc === t.tokenEnc) return this.tokenCache.token;
      try {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('шифрование Windows недоступно');
        const token = safeStorage.decryptString(Buffer.from(t.tokenEnc, 'base64'));
        this.tokenCache = { enc: t.tokenEnc, token };
        this.tokenError = null;
        return token;
      } catch (e) {
        this.tokenError = (e && e.message) || String(e);
      }
    }
    return t.tokenPlain || null;
  }

  /** Токен есть, но прочитать его не выходит → текст для окна; всё в порядке → null. */
  tokenProblem() {
    if (!this.t || !this.t.tokenEnc || this.token()) return null;
    return 'Не могу расшифровать токен бота, поэтому сообщения не уходят: его сохранила другая копия программы ' +
      'со своим ключом шифрования. Вставь токен ещё раз — привязка к чату останется.';
  }

  publicState() {
    const t = this.t;
    if (!t) return { configured: false };
    return {
      configured: true,
      username: t.username,
      linked: !!t.chatId,
      chatName: t.chatName || '',
      pairLink: t.username && t.pairCode ? `https://t.me/${t.username}?start=${t.pairCode}` : null,
      prefs: this.prefs,
      tokenBroken: !!this.tokenProblem(),
      error: this.tokenProblem() || this.lastError,
      lastSentAt: t.lastSentAt || 0,
      deferred: this.deferred.size,
      presence: this.presence ? Object.assign(this.presence.publicState(), { away: !this.isActive() }) : null,
      remote: this.remoteState(),
    };
  }

  async api(method, params = {}, token = this.token(), timeoutMs = 20000) {
    if (!token) throw new Error('Бот не настроен');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await net.fetch(`${API}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: ctrl.signal,
      });
      const j = await r.json().catch(() => ({ ok: false, description: 'HTTP ' + r.status }));
      if (!j.ok) {
        const err = new Error(j.description || 'Ошибка Telegram');
        err.code = j.error_code;
        throw err;
      }
      return j.result;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('Telegram не отвечает');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  // ───────── настройка ─────────

  async setToken(raw) {
    const token = String(raw || '').trim();
    if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) return { ok: false, error: 'Это не похоже на токен бота. Он выглядит так: 1234567890:AAH…' };
    let me;
    try { me = await this.api('getMe', {}, token); } catch (e) {
      return { ok: false, error: e.code === 401 ? 'Telegram не принял токен — проверь, что скопировал его целиком' : 'Не удалось связаться с Telegram: ' + e.message };
    }
    const t = { username: me.username, botName: me.first_name, chatId: null, chatName: '', pairCode: crypto.randomInt(100000, 999999).toString(), prefs: this.prefs };
    const old = this.t;
    if (old && old.remote) t.remote = old.remote;
    // тот же бот, уже привязанный к чату (токен заново — например, старый не расшифровался): чат не теряем
    const kept = !!(old && old.chatId && old.username === me.username);
    if (kept) {
      Object.assign(t, { chatId: old.chatId, chatName: old.chatName || '', pairCode: null });
      for (const k of ['msgMap', 'deferred', 'lastSentAt']) if (old[k]) t[k] = old[k];
    }
    if (safeStorage.isEncryptionAvailable()) t.tokenEnc = safeStorage.encryptString(token).toString('base64');
    else t.tokenPlain = token;
    this.cfg.telegram = t;
    this.lastError = null;
    this.save();
    this.start();
    this.onChange();
    if (kept) this.sendNow('✅ <b>Токен обновлён</b> — снова на связи.').then(() => this.onChange(), e => { this.lastError = 'Не удалось отправить: ' + e.message; this.onChange(); });
    return { ok: true, kept };
  }

  setPref(key, value) {
    if (!this.t || !(key in DEFAULT_PREFS)) return;
    this.t.prefs = Object.assign({}, this.prefs, { [key]: !!value });
    this.save();
    if (key === 'awayOnly' && !value) this.flushDeferred(true); // выключил — отправляем, что накопилось
    this.onChange();
  }

  disconnect() {
    this.gen++;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    delete this.cfg.telegram;
    this.queue = [];
    this.deferred.clear();
    this.lastError = null;
    this.save(); this.onChange();
  }

  // ───────── приём сообщений (long polling) ─────────

  start() {
    clearTimeout(this.retryTimer); this.retryTimer = null;
    if (!this.token()) {
      // токен сохранён, но не расшифровался — пробуем ещё, пока не выйдет (окно тем временем показывает ошибку)
      if (this.t && this.t.tokenEnc) this.retryTimer = setTimeout(() => { this.start(); this.onChange(); }, 30000);
      return;
    }
    const gen = ++this.gen;
    this.loop(gen);
    if (this.deferred.size) this.armDeferTimer();
  }

  /** Записать отложенное в конфиг, чтобы не потерять при перезапуске. */
  saveDeferred() {
    if (!this.t) return;
    if (this.deferred.size) this.t.deferred = [...this.deferred.values()];
    else delete this.t.deferred;
    this.save();
  }

  async loop(gen) {
    let offset = 0;
    try { await this.api('deleteWebhook', {}); } catch {}
    // меню команд в чате (кнопка «/» рядом с полем ввода)
    this.api('setMyCommands', { commands: [
      { command: 'status', description: 'Что сейчас во всех проектах' },
      { command: 'projects', description: 'Выбрать проект для задачи' },
      { command: 'stop', description: 'Остановить идущие задачи' },
      { command: 'help', description: 'Что умеет бот' },
    ] }).catch(() => {});
    while (gen === this.gen) {
      try {
        const ups = await this.api('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, this.token(), 65000);
        if (gen !== this.gen) return;
        if (this.lastError) { this.lastError = null; this.onChange(); }
        for (const u of ups) {
          offset = u.update_id + 1;
          if (u.message) await this.handle(u.message).catch(e => console.error('tg message', e));
          if (u.callback_query) await this.handleCallback(u.callback_query).catch(e => console.error('tg callback', e));
        }
      } catch (e) {
        if (gen !== this.gen) return;
        if (e.code === 401) { this.lastError = 'Токен больше не действует — подключи бота заново'; this.onChange(); return; }
        if (e.code !== 409) { this.lastError = e.message; this.onChange(); }
        await sleep(e.code === 409 ? 3000 : 15000);
      }
    }
  }

  async handle(msg) {
    const t = this.t;
    if (!t || !msg.chat) return;
    const text = String(msg.text || '').trim();
    const chatId = msg.chat.id;

    if (!t.chatId) {
      const m = text.match(/^\/start(?:@\w+)?\s+(\d{6})$/);
      if (m && m[1] === t.pairCode) {
        t.chatId = chatId;
        t.chatName = [msg.from && msg.from.first_name, msg.from && msg.from.last_name].filter(Boolean).join(' ') || (msg.chat.title || '');
        t.pairCode = null;
        this.save(); this.onChange();
        await this.sendNow('✅ <b>Готово, бот подключён.</b>\nБуду писать сюда, когда ИИ (Claude Code или Codex) закончит задачу или что-то от тебя попросит.\n\n/status — что сейчас происходит во всех проектах');
      } else {
        await this.api('sendMessage', { chat_id: chatId, text: 'Чтобы подключить бота, открой ссылку из программы GameHelperAI.' }).catch(() => {});
      }
      return;
    }
    if (chatId !== t.chatId) return; // чужие чаты молча игнорируем

    if (/^\/(status|статус)\b/i.test(text) || text === 'Статус') {
      await this.sendNow(this.summary());
    } else if (/^\/start\b/.test(text) || /^\/help\b/.test(text)) {
      await this.sendNow(this.helpText());
    } else if (this.handler && (text || msg.voice || msg.audio || msg.video_note)) {
      await this.handler.onMessage(msg);
    }
  }

  helpText() {
    const lines = ['Я присылаю сюда статусы сессий Claude Code и Codex.', '', '/status — что сейчас происходит во всех проектах'];
    if (this.prefs.commands) {
      lines.push('/projects — проекты, в которые можно дать задачу', '/stop — остановить идущие задачи', '',
        '<b>Задачи:</b> напиши или скажи голосом, например «в проекте &lt;название&gt; исправь баг с кнопкой».',
        'Сам найду проект и отдам задачу ИИ: Claude или Codex — кто последним работал в проекте (или скажи «клод» / «кодекс»). Ответь на моё сообщение о сессии — текст уйдёт в эту же сессию.');
    } else {
      lines.push('', 'Задачи из Telegram выключены — включить: программа → значок самолётика → «Принимать задачи».');
    }
    return lines.join('\n');
  }

  async handleCallback(cb) {
    const t = this.t;
    if (!t || !t.chatId || !cb.message || !cb.message.chat || cb.message.chat.id !== t.chatId) {
      await this.api('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      return;
    }
    let reply = '';
    try { if (this.handler) reply = (await this.handler.onCallback(cb)) || ''; } catch (e) { reply = e.message; }
    await this.api('answerCallbackQuery', { callback_query_id: cb.id, text: String(reply).slice(0, 190) }).catch(() => {});
  }

  // ───────── задачи из чата: настройки, файлы, связь «сообщение → сессия» ─────────

  remoteState() {
    const r = (this.t && this.t.remote) || {};
    return {
      perm: r.perm || 'auto',
      agent: r.agent || 'auto',
      sttProvider: this.stt().provider || 'groq',
      sttKey: !!this.sttKey(),
    };
  }

  setRemote(patch) {
    if (patch.sttProvider && ['groq', 'openai'].includes(patch.sttProvider)) {
      this.stt().provider = patch.sttProvider; // распознавание речи — общее для программы, бот не нужен
    }
    if (this.t) {
      const r = Object.assign({}, this.t.remote || {});
      if (patch.perm && ['auto', 'edits', 'full'].includes(patch.perm)) r.perm = patch.perm;
      if (patch.agent && ['auto', 'claude', 'codex'].includes(patch.agent)) r.agent = patch.agent;
      this.t.remote = r;
    }
    this.save(); this.onChange();
  }

  /**
   * Ключ распознавания речи (Whisper) хранится отдельно от бота — в cfg.stt: им пользуются и голосовые
   * команды с компьютера, и ответ голосом с уведомления. Старые версии держали его в cfg.telegram.remote — переносим.
   */
  stt() {
    if (!this.cfg.stt) this.cfg.stt = {};
    const s = this.cfg.stt;
    const old = this.t && this.t.remote;
    if (old && (old.sttKeyEnc || old.sttKeyPlain || old.sttProvider)) {
      if (!s.keyEnc && !s.keyPlain) { if (old.sttKeyEnc) s.keyEnc = old.sttKeyEnc; if (old.sttKeyPlain) s.keyPlain = old.sttKeyPlain; }
      if (!s.provider && old.sttProvider) s.provider = old.sttProvider;
      delete old.sttKeyEnc; delete old.sttKeyPlain; delete old.sttProvider;
      this.save();
    }
    return s;
  }

  /**
   * Сам ключ лежит в secrets/stt-key.bin (зашифрован, пишется только когда меняешь ключ), а не в config.json:
   * config.json программа перезаписывает целиком по сто раз на дню, и ключ в нём однажды пропадал.
   * В config.json остаётся запасная копия; ключ, который был только там, переносится в secrets.
   */
  sttKey() {
    if (this.sttCache !== undefined) return this.sttCache;
    const fromSecrets = secrets.read('stt-key');
    if (fromSecrets && fromSecrets.key) return (this.sttCache = fromSecrets.key);
    if (!safeStorage.isEncryptionAvailable()) return this.stt().keyPlain || null; // до готовности Electron не кэшируем
    const s = this.stt();
    let key = s.keyPlain || null;
    try { if (s.keyEnc) key = safeStorage.decryptString(Buffer.from(s.keyEnc, 'base64')); } catch { key = null; }
    if (key) { try { secrets.write('stt-key', { key }); } catch (e) { console.error('stt-key', e.message); } }
    // не расшифровался — не запоминаем «ключа нет», иначе голос не заработал бы до перезапуска
    if (key || !s.keyEnc) this.sttCache = key;
    return key;
  }

  setSttKey(provider, key) {
    const s = this.stt();
    delete s.keyEnc; delete s.keyPlain;
    if (provider) s.provider = provider;
    if (key) {
      secrets.write('stt-key', { key }); // не получилось — ошибка уйдёт в окно, а не «сохранено» молча
      if (safeStorage.isEncryptionAvailable()) s.keyEnc = safeStorage.encryptString(key).toString('base64');
    } else {
      secrets.remove('stt-key');
    }
    this.sttCache = key || null;
    this.save(); this.onChange();
  }

  /** Скачать файл из Telegram (голосовое) → { buf, name } */
  async downloadFile(fileId) {
    const f = await this.api('getFile', { file_id: fileId });
    if (!f || !f.file_path) throw new Error('Telegram не отдал файл');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 60000);
    try {
      const r = await net.fetch(`${API}/file/bot${this.token()}/${f.file_path}`, { signal: ctrl.signal });
      if (!r.ok) throw new Error('не скачался файл: HTTP ' + r.status);
      return { buf: Buffer.from(await r.arrayBuffer()), name: f.file_path.split('/').pop() };
    } finally { clearTimeout(timer); }
  }

  /** Запомнить, что сообщение бота — про эту сессию: ответ на него уйдёт в неё. */
  remember(messageId, sessionId) {
    if (!this.t || !messageId || !sessionId) return;
    const m = this.t.msgMap || {};
    m[messageId] = sessionId;
    const keys = Object.keys(m);
    if (keys.length > MSG_MAP_MAX) for (const k of keys.sort((a, b) => a - b).slice(0, keys.length - MSG_MAP_MAX)) delete m[k];
    this.t.msgMap = m;
    this.save();
  }

  sessionOf(messageId) {
    return (this.t && this.t.msgMap && this.t.msgMap[messageId]) || null;
  }

  /** Отправить сразу, не через очередь; extra — reply_to_message_id, reply_markup. → сообщение Telegram */
  async send(html, extra = {}) {
    const t = this.t;
    if (!t || !t.chatId) return null;
    const params = Object.assign({ chat_id: t.chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }, extra);
    if (params.reply_to_message_id) {
      params.reply_parameters = { message_id: params.reply_to_message_id, allow_sending_without_reply: true };
      delete params.reply_to_message_id;
    }
    const m = await this.api('sendMessage', params);
    t.lastSentAt = Date.now();
    this.save();
    return m;
  }

  async edit(messageId, html, markup) {
    const t = this.t;
    if (!t || !t.chatId || !messageId) return;
    const params = { chat_id: t.chatId, message_id: messageId, text: html, parse_mode: 'HTML', disable_web_page_preview: true };
    if (markup !== undefined) params.reply_markup = markup || { inline_keyboard: [] };
    await this.api('editMessageText', params).catch(e => { if (!/not modified/i.test(e.message)) throw e; });
  }

  async typing() {
    if (this.t && this.t.chatId) await this.api('sendChatAction', { chat_id: this.t.chatId, action: 'typing' }).catch(() => {});
  }

  // ───────── отправка ─────────

  isLinked() { return !!(this.t && this.t.chatId && this.token()); }

  /** Событие от программы: { kind: 'session'|'monitor', id, status, project, text, title, at } */
  notify(ev) {
    if (!this.isLinked()) return;
    const p = this.prefs;
    if (ev.kind === 'monitor' ? !p.monitors : (ev.status === 'done' ? !p.done : !p.needs)) return;
    if (p.awayOnly && this.isActive()) {
      // ты за компьютером — не выбрасываем, а откладываем до момента, когда отойдёшь.
      // От одной сессии хранится только последнее событие.
      const key = ev.kind + ':' + (ev.id || ev.project);
      this.deferred.delete(key);
      this.deferred.set(key, Object.assign({ deferredAt: Date.now() }, ev));
      this.saveDeferred();
      this.armDeferTimer();
      this.onChange();
      return;
    }
    this.enqueue(ev);
  }

  enqueue(ev) {
    this.queue.push({ text: this.format(ev), tries: 0, sessionId: ev.kind === 'session' && ev.resumable ? ev.id : null });
    this.pump();
  }

  /** Ты за работой: в последние 5 минут трогал Unity, Claude или программу (src/presence.js). */
  isActive() {
    if (this.presence) return !this.presence.isAway(AWAY_SEC);
    try { return powerMonitor.getSystemIdleState(AWAY_SEC) === 'active'; } catch { return false; }
  }

  armDeferTimer() {
    if (this.deferTimer) return;
    this.deferTimer = setInterval(() => this.flushDeferred(false), 20000);
  }

  /** После события ты поработал в Unity / Claude / Codex / программе — значит, был у компьютера и видел его. */
  workedSince(t) {
    const after = (t || 0) + SEEN_GRACE_MS;
    if (this.presence) return this.presence.workedSince(after);
    try { return powerMonitor.getSystemIdleTime() * 1000 < Date.now() - after; } catch { return false; }
  }

  /**
   * Отправить отложенное, если ты отошёл (или force). Неактуальное молча выбрасываем:
   * сообщение уходит, только если с момента события ты ни разу не работал и не работаешь уже 5 минут.
   */
  flushDeferred(force) {
    if (!this.deferred.size) { clearInterval(this.deferTimer); this.deferTimer = null; return; }
    if (!force) {
      let changed = false;
      for (const [k, ev] of this.deferred) {
        if (Date.now() - ev.deferredAt > DEFER_MAX_MS || !this.safeRelevant(ev) || this.workedSince(ev.deferredAt)) {
          this.deferred.delete(k); changed = true;
        }
      }
      if (changed) { this.saveDeferred(); this.onChange(); }
      if (!this.deferred.size) { clearInterval(this.deferTimer); this.deferTimer = null; return; }
      if (this.prefs.awayOnly && this.isActive()) return;
    }
    const list = [...this.deferred.values()];
    this.deferred.clear();
    this.saveDeferred();
    clearInterval(this.deferTimer); this.deferTimer = null;
    if (this.isLinked()) {
      for (const ev of list) if (Date.now() - ev.deferredAt <= DEFER_MAX_MS && this.safeRelevant(ev)) this.enqueue(ev);
    }
    this.onChange();
  }

  safeRelevant(ev) {
    try { return !!this.stillRelevant(ev); } catch { return true; }
  }

  format(ev) {
    if (ev.kind === 'monitor') {
      const e = ev.state === 'ok' ? '🟢' : ev.state === 'error' ? '🔴' : '🟠';
      return `${e} <b>${esc(ev.project)}</b>\n${esc(ev.text)}${newsLines(ev.news)}\n<i>${hhmm(ev.at)}</i>`;
    }
    const lines = [`${EMOJI[ev.status] || '⚪'} <b>${esc(ev.project)}</b> · ${LABEL[ev.status] || ev.status}`];
    if (ev.text) lines.push(esc(ev.text));
    const reply = ev.resumable && this.prefs.commands ? ' · ↩️ ответь, чтобы написать в сессию' : '';
    lines.push(`<i>${ev.title ? '💬 ' + esc(ev.title) + ' · ' : ''}${hhmm(ev.at)}${reply}</i>`);
    return lines.join('\n');
  }

  async sendNow(html) {
    const t = this.t;
    if (!t || !t.chatId) return null;
    const m = await this.api('sendMessage', { chat_id: t.chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
    t.lastSentAt = Date.now();
    this.save();
    return m;
  }

  async pump() {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length) {
        const item = this.queue[0];
        try {
          const m = await this.sendNow(item.text);
          this.queue.shift();
          if (m && item.sessionId) this.remember(m.message_id, item.sessionId);
          if (this.lastError) { this.lastError = null; this.onChange(); }
          await sleep(400);
        } catch (e) {
          item.tries++;
          this.lastError = 'Не удалось отправить: ' + e.message;
          this.onChange();
          if (item.tries >= 4 || e.code === 400 || e.code === 403) this.queue.shift();
          else await sleep(10000 * item.tries);
        }
      }
    } finally {
      this.sending = false;
    }
  }

  async test() {
    if (!this.t || !this.t.chatId) return { ok: false, error: 'Бот ещё не привязан к чату' };
    if (!this.token()) return { ok: false, error: this.tokenProblem() || 'Токен бота не найден — подключи бота заново' };
    try {
      await this.sendNow('🔔 <b>Проверка связи</b>\nЕсли видишь это сообщение, всё работает.');
      this.onChange();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}

module.exports = { Telegram };
