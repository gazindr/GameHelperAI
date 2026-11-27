'use strict';
// Закреплённые мониторы: периодические проверки, которые делает сама программа (без чата Claude),
// плюс внешние мониторы, которые пишет команда `cgh.js monitor ...`.
const fs = require('fs');
const path = require('path');
const { BrowserWindow } = require('electron');
const R = require('../reporter/cgh');

const YANDEX_PARTITION = 'persist:yandex';
const CONSOLE_URL = 'https://games.yandex.ru/console/';
const LOGIN_URL = 'https://passport.yandex.ru/auth?retpath=' + encodeURIComponent(CONSOLE_URL);

const DEFAULT_MONITORS = [{
  id: 'yandex-moderation',
  type: 'yandex-moderation',
  title: 'Модерация · Яндекс Игры',
  subtitle: 'Почисти Планету',
  apps: [{ id: 658412, account: 'daniel-gazin1' }, { id: 659117, account: 'kreizlandgames' }],
  everyMin: 30,
  enabled: true,
}];

const REASONS = {
  'ERROR.APP.MODERATION_SUBMISSIONS_LIMITED': 'лимит отправок',
};
const reasonText = r => REASONS[r] || String(r).replace(/^ERROR\.(APP\.)?/, '').toLowerCase().replace(/_/g, ' ');

function loadAll() {
  try {
    return fs.readdirSync(R.MON_DIR).filter(f => f.endsWith('.json'))
      .map(f => R.readJson(path.join(R.MON_DIR, f))).filter(Boolean);
  } catch { return []; }
}

function remove(id) {
  try { fs.unlinkSync(path.join(R.MON_DIR, String(id).replace(/[^a-zA-Z0-9_-]/g, '') + '.json')); } catch {}
}

const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ': нет ответа')), ms))]);

class Monitors {
  constructor(cfg, save) {
    this.cfg = cfg;
    this.save = save;
    if (!Array.isArray(cfg.monitors)) { cfg.monitors = DEFAULT_MONITORS.map(m => ({ ...m })); save(); }
    this.timers = {};
    this.running = {};
    this.checkNow = {};
  }

  builtins() { return this.cfg.monitors.filter(m => m.enabled !== false); }

  start() {
    for (const m of this.builtins()) {
      if (this.isChrome(m)) continue; // проверки делает расширение в Chrome
      const rec = R.readJson(path.join(R.MON_DIR, m.id + '.json'));
      const due = rec && rec.checkedAt ? rec.checkedAt + m.everyMin * 60000 - Date.now() : 0;
      R.writeMonitor(m.id, { title: m.title, subtitle: m.subtitle, builtin: true, actions: ['check', 'login'], everyMin: m.everyMin,
        state: rec && rec.state && rec.state !== 'checking' ? rec.state : 'wait', text: rec && rec.text || 'Первая проверка…' });
      this.schedule(m, Math.max(8000, due));
    }
  }

  schedule(m, delay) {
    clearTimeout(this.timers[m.id]);
    const nextAt = Date.now() + delay;
    R.writeMonitor(m.id, { nextAt });
    this.timers[m.id] = setTimeout(() => this.check(m.id), delay);
  }

  async check(id) {
    const m = this.builtins().find(x => x.id === id);
    if (!m || this.running[id] || this.isChrome(m)) return;
    this.running[id] = true;
    R.writeMonitor(id, { state: 'checking' });
    let result;
    try {
      result = m.type === 'yandex-moderation' ? await this.checkYandex(m) : { state: 'error', text: 'Неизвестный тип монитора' };
    } catch (e) {
      result = { state: 'error', text: 'Не удалось проверить: ' + (e && e.message || e) };
    }
    this.running[id] = false;
    R.writeMonitor(id, { ...result, checkedAt: Date.now() });
    this.schedule(m, m.everyMin * 60000);
  }

  async checkYandex(m) {
    const w = new BrowserWindow({ show: false, webPreferences: { partition: YANDEX_PARTITION, sandbox: true } });
    try {
      await withTimeout(w.loadURL(CONSOLE_URL).catch(() => {}), 45000, 'консоль');
      const url = w.webContents.getURL();
      if (/passport\.yandex|\/auth/i.test(url)) return { state: 'login', text: 'Нужно войти в Яндекс — нажми «Войти»', items: [] };
      const ids = JSON.stringify(m.apps.map(a => a.id));
      const code = `(async () => { const out = []; for (const id of ${ids}) { try {
          const r = await fetch('/console/api/application/' + id, { credentials: 'include' });
          if (!r.ok) { out.push({ id, http: r.status }); continue; }
          const a = (await r.json()).data || {};
          out.push({ id, block: a.moderation_submission_block_reason == null ? null : String(a.moderation_submission_block_reason),
                     contracts: a.can_send_to_moderation_by_contracts });
        } catch (e) { out.push({ id, err: String(e) }); } } return out; })()`;
      const res = await withTimeout(w.webContents.executeJavaScript(code, true), 30000, 'API');
      return this.evaluate(m, res);
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }

  /** Ответы API по черновикам → состояние монитора. Общая логика для окна программы и для Chrome. */
  evaluate(m, res) {
    {
      const items = res.map(r => {
        const acc = (m.apps.find(a => a.id === r.id) || {}).account || String(r.id);
        if (r.http) return { label: acc, state: r.http === 401 || r.http === 403 ? 'login' : 'error', text: 'HTTP ' + r.http };
        if (r.err) return { label: acc, state: 'error', text: 'ошибка' };
        if (!r.block && r.contracts === true) return { label: acc, state: 'ok', text: 'можно отправлять' };
        return { label: acc, state: 'wait', text: r.block ? reasonText(r.block) : 'договор не подписан', reason: r.block };
      });
      const ok = items.filter(i => i.state === 'ok');
      if (ok.length) return { state: 'ok', text: `Можно отправлять на модерацию: ${ok.map(i => i.label).join(', ')}`, items };
      if (items.length && items.every(i => i.state === 'login')) return { state: 'login', text: 'Сессия Яндекса истекла — нажми «Войти»', items };
      const waits = items.filter(i => i.state === 'wait');
      if (waits.length) {
        const reasons = [...new Set(waits.map(i => i.text))].join(', ');
        return { state: 'wait', text: `Ещё недоступна — ${reasons}`, items };
      }
      return { state: 'error', text: 'Не удалось получить статус черновиков', items };
    }
  }

  // ───────── проверка через расширение в Chrome пользователя ─────────

  isChrome(m) { return m.via === 'chrome'; }

  /** Задачи для расширения: какие мониторы пора проверить прямо сейчас. */
  chromeTasks() {
    const now = Date.now();
    const out = [];
    for (const m of this.builtins()) {
      if (m.type !== 'yandex-moderation') continue;
      const rec = R.readJson(path.join(R.MON_DIR, m.id + '.json')) || {};
      const last = m.via === 'chrome' ? (m.chromeCheckedAt || 0) : 0; // первое подключение — проверить сразу
      if (this.checkNow[m.id] || now - last >= m.everyMin * 60000 || rec.state === 'paused' ||
          (rec.state === 'login' && now - last >= 60000)) {
        out.push({ id: m.id, type: m.type, apps: m.apps.map(a => a.id) });
      }
    }
    return out;
  }

  applyChromeResult(body) {
    const m = this.builtins().find(x => x.id === body.id);
    if (!m || !Array.isArray(body.results)) throw new Error('bad result');
    const switched = m.via !== 'chrome';
    m.via = 'chrome';
    m.chromeCheckedAt = Date.now();
    this.checkNow[m.id] = false;
    clearTimeout(this.timers[m.id]); // окно программы больше не нужно
    this.save();
    let result = this.evaluate(m, body.results);
    if (result.state === 'login') result = { ...result, text: 'В Chrome нет входа в Яндекс — нажми «Войти в Chrome»' };
    R.writeMonitor(m.id, {
      ...result, checkedAt: Date.now(), nextAt: Date.now() + m.everyMin * 60000,
      via: 'chrome', actions: ['check', 'login'],
    });
    return switched;
  }

  /** Если Chrome давно не выходил на связь — показать это, а не старый статус. */
  checkChromeAlive(bridgeSeenAt) {
    for (const m of this.builtins()) {
      if (m.via !== 'chrome') continue;
      const rec = R.readJson(path.join(R.MON_DIR, m.id + '.json')) || {};
      const silentMin = (Date.now() - Math.max(bridgeSeenAt || 0, m.chromeCheckedAt || 0)) / 60000;
      if (silentMin > 5 && rec.state !== 'paused') {
        R.writeMonitor(m.id, { state: 'paused', text: 'Chrome закрыт или расширение выключено — проверка на паузе', nextAt: null });
      }
    }
  }

  requestCheck(id) {
    const m = this.builtins().find(x => x.id === id);
    if (!m) return;
    if (this.isChrome(m)) {
      this.checkNow[id] = true;
      R.writeMonitor(id, { state: 'checking' });
    } else {
      this.check(id);
    }
  }

  login(id, parent) {
    const m = this.builtins().find(x => x.id === id);
    if (!m) return;
    const w = new BrowserWindow({
      width: 520, height: 760, title: 'Вход в Яндекс — GameHelperAI', autoHideMenuBar: true,
      parent: parent && !parent.isDestroyed() && parent.isVisible() ? parent : undefined,
      webPreferences: { partition: YANDEX_PARTITION, sandbox: true },
    });
    w.loadURL(LOGIN_URL);
    const onNav = (_e, url) => {
      if (/^https:\/\/games\.yandex\.ru\/console/i.test(url)) setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 1500);
    };
    w.webContents.on('did-navigate', onNav);
    w.webContents.on('did-navigate-in-page', onNav);
    w.on('closed', () => this.check(id));
  }

  removeMonitor(id) {
    const m = this.cfg.monitors.find(x => x.id === id);
    if (m) { m.enabled = false; clearTimeout(this.timers[id]); this.save(); }
    remove(id);
  }
}

module.exports = { Monitors, loadAll };
