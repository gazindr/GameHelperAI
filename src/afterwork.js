'use strict';
/*
 * «Выключить компьютер (или усыпить), когда эта сессия закончит» — оставить компьютер на ночь.
 *
 * Ждём, пока выбранная сессия перестанет работать И не останется других работающих сессий
 * (и задач, запущенных программой). «Ждёт тебя» и «ошибка» — это не работа: ночью отвечать некому,
 * такие сессии (и выбранная тоже) выключению не мешают. Потом ещё 2 минуты тишины: агент часто сам
 * продолжает (фоновая задача закончилась, написала другая сессия). Потом минута обратного отсчёта
 * с уведомлением, которое можно нажать для отмены, и сообщением в Telegram. Пока выключение ждёт,
 * программа не даёт Windows уснуть по таймеру, иначе ночная работа остановилась бы на середине.
 *
 * Надёжность (ночью никто не посмотрит, что пошло не так):
 * - выбор хранится в своём файле afterwork.json, а не в config.json: config.json перезаписывают
 *   и другие копии программы (запущенная из сессии Claude), и выбор пропадал;
 * - проверка идёт по своему таймеру, а не только когда обновился список сессий;
 * - каждый шаг пишется в afterwork.log — утром видно, кого ждали и что ответил Windows;
 * - если обычное выключение не прошло (программа с несохранённым не дала), через 3 минуты — принудительное.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { powerSaveBlocker } = require('electron');
const { ROOT } = require('./store');

const STATE_FILE = path.join(ROOT, 'afterwork.json');
const LOG_FILE = path.join(ROOT, 'afterwork.log');
const LOG_MAX = 256 * 1024;

const TICK_MS = 5000;                     // своя проверка, даже если список сессий не обновлялся
const SETTLE_MS = 2 * 60 * 1000;          // все затихли — ждём столько, не продолжат ли
const COUNTDOWN_MS = 60 * 1000;           // обратный отсчёт перед выключением
const FORCE_AFTER_MS = 3 * 60 * 1000;     // обычное выключение не прошло — столько ждём перед принудительным
const STALE_WORK_MS = 45 * 60 * 1000;     // «в работе», но ни звука 45 минут — сессия, скорее всего, зависла или закрыта
const TARGET_STALE_MS = 3 * 3600 * 1000;  // выбранная сессия молчит 3 часа — считаем, что закончила
const MODE_TEXT = { shutdown: 'Выключу компьютер', sleep: 'Усыплю компьютер' };

function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  try {
    try { if (fs.statSync(LOG_FILE).size > LOG_MAX) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch {}
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
  console.log('[afterwork]', ...a);
}

function readState() {
  try { const a = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); return a && a.sessionId ? a : null; } catch { return null; }
}

function writeState(a) {
  try {
    if (!a) { fs.rmSync(STATE_FILE, { force: true }); return; }
    fs.mkdirSync(ROOT, { recursive: true });
    const tmp = STATE_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(a, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { log('не сохранил выбор:', e.message); }
}

const who = b => `${b.id ? String(b.id).slice(0, 8) : '?'} «${String(b.title || '').slice(0, 40)}»${b.project ? ' · ' + b.project : ''}`;

class AfterWork {
  /**
   * @param o.cfg, o.save, o.onChange
   * @param o.sessions  () => все сессии из модели (с project — именем проекта)
   * @param o.session   (id) => сессия по id, даже если её нет в списке (убрана / старая)
   * @param o.runs      () => задачи, запущенные программой (runner.publicState())
   * @param o.toast     (label, text) => показать уведомление (нажатие — отмена)
   * @param o.telegram  (html) => отправить в Telegram, если бот подключён
   */
  constructor(o) {
    Object.assign(this, { cfg: o.cfg, save: o.save, onChange: o.onChange, sessions: o.sessions, session: o.session,
      runs: o.runs, toast: o.toast, telegram: o.telegram });
    this.quietSince = 0;
    this.deadline = 0;
    this.timer = null;
    this.blocker = null;
    this.view = null;
    this.lastNote = '';
    this.state = readState();
    if (this.cfg.afterWork) { // раньше выбор лежал в config.json — переносим
      if (!this.state) { this.state = this.cfg.afterWork; writeState(this.state); }
      delete this.cfg.afterWork;
      this.save();
    }
    if (this.state) { log('после перезапуска программы продолжаю ждать', who({ id: this.state.sessionId, title: this.state.title, project: this.state.project }), this.state.mode); this.keepAwake(true); }
    this.interval = setInterval(() => this.safeTick(true), TICK_MS);
  }

  get a() { return this.state; }

  arm(sessionId, mode) {
    const s = this.session(sessionId);
    if (!s) return { ok: false, error: 'Сессия не найдена' };
    this.state = { sessionId, mode: mode === 'sleep' ? 'sleep' : 'shutdown', armedAt: Date.now(),
      title: s.title || '', project: s.project || '' };
    writeState(this.state);
    log('включено:', this.state.mode, 'после', who(s), 'статус', s.status);
    this.lastNote = '';
    this.reset();
    this.keepAwake(true);
    this.tick();
    return { ok: true };
  }

  setMode(mode) {
    if (!this.a) return;
    this.a.mode = mode === 'sleep' ? 'sleep' : 'shutdown';
    writeState(this.a);
    log('режим:', this.a.mode);
    this.tick();
  }

  cancel(why = 'отменено') {
    if (!this.a) return;
    log(why);
    this.state = null;
    writeState(null);
    this.reset();
    this.keepAwake(false);
    this.view = null;
    this.onChange();
  }

  reset() {
    this.quietSince = 0;
    this.deadline = 0;
    clearTimeout(this.timer); this.timer = null;
  }

  keepAwake(on) {
    try {
      if (on && this.blocker == null) this.blocker = powerSaveBlocker.start('prevent-app-suspension');
      if (!on && this.blocker != null) { powerSaveBlocker.stop(this.blocker); this.blocker = null; }
    } catch {}
  }

  /** Что сейчас мешает: работающие сессии и задачи (кроме выбранной). «Ждёт тебя» — не мешает. */
  blockers(now) {
    const a = this.a;
    const out = [];
    for (const s of this.sessions()) {
      if (s.id === a.sessionId || s.ended || s.status !== 'working') continue;
      if (now - (s.activeAt || s.updatedAt || 0) > STALE_WORK_MS) continue;
      out.push({ id: s.id, title: s.title || '', project: s.project || '' });
    }
    for (const r of this.runs() || []) {
      if (r.endedAt || r.sessionId === a.sessionId || out.some(b => b.id === r.sessionId)) continue;
      out.push({ id: r.sessionId || r.id, title: r.prompt || '', project: r.project || '' });
    }
    return out;
  }

  /** Проверка не должна падать: исключение тут — и компьютер не выключится никогда. */
  safeTick(push) {
    try { this.tick(push); } catch (e) { log('ошибка проверки:', e && e.stack || e); }
  }

  /** Вызывается при каждом обновлении списка сессий и по своему таймеру. */
  tick(push = true) {
    const a = this.a;
    if (!a) { this.view = null; return; }
    const now = Date.now();
    const s = this.session(a.sessionId);
    if (s && s.title) a.title = s.title;
    const targetDone = !s || s.ended || s.status !== 'working' || now - (s.activeAt || s.updatedAt || 0) > TARGET_STALE_MS;
    const blockers = targetDone ? this.blockers(now) : [];
    const quiet = targetDone && !blockers.length;

    if (!quiet) {
      if (this.deadline) {
        // кто-то снова взялся за работу во время отсчёта — выключение откладывается
        try { this.toast('Выключение отложено', 'ИИ снова работает — подожду, пока закончит'); } catch {}
      }
      this.reset();
    } else if (!this.quietSince) {
      this.quietSince = now;
    } else if (!this.deadline && now - this.quietSince >= SETTLE_MS) {
      this.startCountdown(s);
    }

    const phase = this.deadline ? 'countdown' : quiet ? 'settle' : targetDone ? 'others' : 'wait';
    // в журнал — только когда что-то поменялось, иначе он вырастет за ночь
    const note = phase === 'wait' ? `жду выбранную (${s ? s.status : 'нет'})`
      : phase === 'others' ? `выбранная закончила (${s ? s.status : 'нет'}), жду других: ${blockers.map(who).join(', ')}`
      : phase === 'settle' ? 'все закончили, 2 минуты проверяю, не продолжат ли'
      : 'обратный отсчёт';
    if (note !== this.lastNote) { this.lastNote = note; log(note); }

    this.view = {
      sessionId: a.sessionId, mode: a.mode, title: a.title, project: a.project,
      phase, deadline: this.deadline, settleUntil: this.quietSince ? this.quietSince + SETTLE_MS : 0,
      targetStatus: s ? s.status : 'gone', blockers: blockers.slice(0, 5), more: Math.max(0, blockers.length - 5),
    };
    if (push) this.onChange();
  }

  startCountdown(s) {
    const a = this.a;
    this.deadline = Date.now() + COUNTDOWN_MS;
    // таймер — первым: если уведомление или Telegram упадут, выключение всё равно случится
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), COUNTDOWN_MS);
    const what = a.mode === 'sleep' ? 'уснёт' : 'выключится';
    const name = a.title ? `«${a.title}»` : 'Сессия';
    try { this.toast(`Компьютер ${what} через минуту`, `${name} закончила, других задач нет. Нажми, чтобы отменить`); }
    catch (e) { log('уведомление не показалось:', e.message); }
    try {
      const status = s && s.text ? `\n${s.status === 'needs' ? '🟠' : s.status === 'error' ? '🔴' : '🟢'} ${s.text}` : '';
      this.telegram(`⏻ <b>Компьютер ${what} через минуту</b>\n${esc(name)}${a.project ? ' · ' + esc(a.project) : ''} закончила, других задач нет.${esc(status)}`);
    } catch (e) { log('Telegram не отправился:', e.message); }
  }

  fire() {
    const a = this.a;
    if (!a || !this.deadline) return;
    this.safeTick(true); // последняя проверка: вдруг кто-то только что начал работать
    if (!this.a || !this.deadline || Date.now() < this.deadline - 1000) return;
    const mode = a.mode;
    this.state = null;
    writeState(null);
    this.reset();
    this.keepAwake(false);
    this.view = null;
    this.onChange();
    power(mode);
  }

  publicState() {
    return this.view;
  }
}

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Запустить команду и записать в журнал, чем она кончилась. */
function run(exe, args, label) {
  try {
    const c = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', e => log(label, 'не запустилось:', e.message));
    c.on('exit', code => log(label, 'код', code));
    c.unref();
  } catch (e) { log(label, 'не запустилось:', e.message); }
}

/** Выключить или усыпить Windows. CGH_POWER_DRY=1 — только написать в лог (для проверки). */
function power(mode) {
  log(mode === 'sleep' ? 'усыпляю компьютер' : 'выключаю компьютер');
  if (process.env.CGH_POWER_DRY) { log('DRY — по-настоящему не', mode); return; }
  if (mode === 'sleep') {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"], 'сон');
    return;
  }
  // сначала без /f: программы с несохранённым (Unity) успеют спросить и сохраниться
  run('shutdown.exe', ['/s', '/t', '0'], 'shutdown');
  // если мы всё ещё живы — кто-то не дал выключиться, а ночью нажать «Всё равно выключить» некому
  setTimeout(() => {
    log('обычное выключение не прошло за 3 минуты — выключаю принудительно');
    run('shutdown.exe', ['/s', '/f', '/t', '0'], 'shutdown /f');
  }, FORCE_AFTER_MS);
}

module.exports = { AfterWork, MODE_TEXT };
