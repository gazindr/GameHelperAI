'use strict';
/*
 * «Выключить компьютер (или усыпить), когда эта сессия закончит» — оставить компьютер на ночь.
 *
 * Ждём, пока выбранная сессия перестанет работать И не останется других работающих сессий
 * (и задач, запущенных программой). Потом ещё 2 минуты тишины: агент часто сам продолжает
 * (фоновая задача закончилась, написала другая сессия). Потом минута обратного отсчёта
 * с уведомлением, которое можно нажать для отмены, и сообщением в Telegram. Пока выключение ждёт,
 * программа не даёт Windows уснуть по таймеру, иначе ночная работа остановилась бы на середине.
 */
const { spawn } = require('child_process');
const { powerSaveBlocker } = require('electron');

const SETTLE_MS = 2 * 60 * 1000;          // все затихли — ждём столько, не продолжат ли
const COUNTDOWN_MS = 60 * 1000;           // обратный отсчёт перед выключением
const STALE_WORK_MS = 45 * 60 * 1000;     // «в работе», но ни звука 45 минут — сессия, скорее всего, зависла или закрыта
const TARGET_STALE_MS = 3 * 3600 * 1000;  // выбранная сессия молчит 3 часа — считаем, что закончила
const MODE_TEXT = { shutdown: 'Выключу компьютер', sleep: 'Усыплю компьютер' };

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
    if (this.a) this.keepAwake(true);
  }

  get a() { return this.cfg.afterWork || null; }

  arm(sessionId, mode) {
    const s = this.session(sessionId);
    if (!s) return { ok: false, error: 'Сессия не найдена' };
    this.cfg.afterWork = { sessionId, mode: mode === 'sleep' ? 'sleep' : 'shutdown', armedAt: Date.now(),
      title: s.title || '', project: s.project || '' };
    this.reset();
    this.keepAwake(true);
    this.save();
    this.tick();
    return { ok: true };
  }

  setMode(mode) {
    if (!this.a) return;
    this.a.mode = mode === 'sleep' ? 'sleep' : 'shutdown';
    this.save(); this.tick();
  }

  cancel() {
    if (!this.a) return;
    delete this.cfg.afterWork;
    this.reset();
    this.keepAwake(false);
    this.view = null;
    this.save(); this.onChange();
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

  /** Что сейчас мешает: работающие сессии и задачи (кроме выбранной). */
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

  /** Вызывается при каждом обновлении списка сессий. */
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
        this.toast('Выключение отложено', 'ИИ снова работает — подожду, пока закончит');
      }
      this.reset();
    } else if (!this.quietSince) {
      this.quietSince = now;
    } else if (!this.deadline && now - this.quietSince >= SETTLE_MS) {
      this.startCountdown(s);
    }

    this.view = {
      sessionId: a.sessionId, mode: a.mode, title: a.title, project: a.project,
      phase: this.deadline ? 'countdown' : quiet ? 'settle' : targetDone ? 'others' : 'wait',
      deadline: this.deadline, settleUntil: this.quietSince ? this.quietSince + SETTLE_MS : 0,
      targetStatus: s ? s.status : 'gone', blockers: blockers.slice(0, 5), more: Math.max(0, blockers.length - 5),
    };
    if (push) this.onChange();
  }

  startCountdown(s) {
    const a = this.a;
    this.deadline = Date.now() + COUNTDOWN_MS;
    const what = a.mode === 'sleep' ? 'уснёт' : 'выключится';
    const who = a.title ? `«${a.title}»` : 'Сессия';
    this.toast(`Компьютер ${what} через минуту`, `${who} закончила, других задач нет. Нажми, чтобы отменить`);
    const status = s && s.text ? `\n${s.status === 'needs' ? '🟠' : s.status === 'error' ? '🔴' : '🟢'} ${s.text}` : '';
    this.telegram(`⏻ <b>Компьютер ${what} через минуту</b>\n${esc(who)}${a.project ? ' · ' + esc(a.project) : ''} закончила, других задач нет.${esc(status)}`);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fire(), COUNTDOWN_MS);
  }

  fire() {
    const a = this.a;
    if (!a || !this.deadline) return;
    this.tick(); // последняя проверка: вдруг кто-то только что начал работать
    if (!this.a || !this.deadline || Date.now() < this.deadline - 1000) return;
    const mode = a.mode;
    delete this.cfg.afterWork;
    this.reset();
    this.keepAwake(false);
    this.view = null;
    this.save(); this.onChange();
    power(mode);
  }

  publicState() {
    return this.view;
  }
}

const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Выключить или усыпить Windows. CGH_POWER_DRY=1 — только написать в лог (для проверки). */
function power(mode) {
  if (process.env.CGH_POWER_DRY) { console.log('[afterwork] DRY', mode); return; }
  const opts = { detached: true, stdio: 'ignore', windowsHide: true };
  if (mode === 'sleep') {
    spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)"], opts).unref();
  } else {
    // без /f: программы с несохранённым (Unity) успеют спросить; Windows сама закроет остальное
    spawn('shutdown.exe', ['/s', '/t', '0'], opts).unref();
  }
}

module.exports = { AfterWork, MODE_TEXT };
