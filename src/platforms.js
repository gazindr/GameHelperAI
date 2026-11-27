'use strict';
/*
 * Площадки (Яндекс Игры, CrazyGames, Poki, Playgama, MCPlay): вход и автозагрузка билдов.
 *
 * Вход — двумя способами, на выбор для каждой площадки:
 *   • app    — окно внутри программы со своим постоянным хранилищем входа (partition);
 *   • chrome — твой Chrome через расширение-мост: используется вход, который уже есть в Chrome.
 * Ключи и cookies остаются в программе / в Chrome. Claude их не видит: он только ставит задачу
 * `cgh.js upload <площадка> <билд>` и получает результат.
 *
 * Загрузка в черновик — по «рецептам» (src/uploaders). Если рецепта для площадки ещё нет или
 * загрузка не удалась, задача завершается ошибкой, и Claude просит загрузить билд вручную.
 */
const fs = require('fs');
const path = require('path');
const { BrowserWindow, session } = require('electron');
const R = require('../reporter/cgh');
const uploaders = require('./uploaders');

const UPLOADS_DIR = path.join(R.ROOT, 'uploads');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const LOGIN_RE = /(\/|\.|-)(login|signin|sign-in|signup|auth|passport|oauth)([/?#.-]|$)|accounts\.google\.com/i;

const DEFAULTS = [
  { id: 'yandex', title: 'Яндекс Игры', url: 'https://games.yandex.ru/console/', partition: 'persist:yandex' },
  { id: 'crazygames', title: 'CrazyGames', url: 'https://developer.crazygames.com/' },
  { id: 'poki', title: 'Poki', url: 'https://developers.poki.com/' },
  { id: 'playgama', title: 'Playgama', url: '' },
  { id: 'mcplay', title: 'MCPlay', url: '' },
];

const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const sameSite = (a, b) => { const x = host(a), y = host(b); return !!x && !!y && (x === y || x.endsWith('.' + y) || y.endsWith('.' + x)); };

/** По адресу, на котором оказались после загрузки кабинета, — есть ли вход. */
function judge(startUrl, finalUrl) {
  if (!finalUrl) return { state: 'error', text: 'Страница не открылась' };
  if (LOGIN_RE.test(finalUrl) || !sameSite(startUrl, finalUrl)) return { state: 'login', text: 'Нужен вход' };
  return { state: 'ok', text: 'Вход есть' };
}

class Platforms {
  constructor(cfg, save, onChange, { openInChrome } = {}) {
    this.cfg = cfg;
    this.save = save;
    this.onChange = onChange || (() => {});
    this.openInChrome = openInChrome;
    cfg.platforms = cfg.platforms || {};
    this.chromeQueue = new Map(); // taskId → {type, ...}
    this.waiters = new Map();     // taskId → resolve
    this.jobsBusy = false;
    this.seq = 0;
  }

  // ───────── настройки ─────────
  conf(id) {
    const d = DEFAULTS.find(x => x.id === id);
    if (!d) return null;
    const c = this.cfg.platforms[id] = this.cfg.platforms[id] || {};
    return { ...d, url: c.url != null ? c.url : d.url, mode: c.mode || 'app', login: c.login || null, partition: d.partition || 'persist:pf-' + id };
  }

  publicState() {
    return DEFAULTS.map(d => {
      const c = this.conf(d.id);
      const up = uploaders.info(d.id);
      return { id: d.id, title: d.title, url: c.url, mode: c.mode, login: c.login, upload: up };
    });
  }

  setUrl(id, url) {
    url = String(url || '').trim();
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) throw new Error('Нужен адрес, начинающийся с https://');
    this.cfg.platforms[id] = { ...(this.cfg.platforms[id] || {}), url, login: null };
    this.save(); this.onChange();
  }

  setMode(id, mode) {
    if (!['app', 'chrome'].includes(mode)) return;
    this.cfg.platforms[id] = { ...(this.cfg.platforms[id] || {}), mode, login: null };
    this.save(); this.onChange();
  }

  setLogin(id, login) {
    this.cfg.platforms[id] = { ...(this.cfg.platforms[id] || {}), login: { ...login, checkedAt: Date.now() } };
    this.save(); this.onChange();
  }

  // ───────── вход ─────────
  /** Открыть кабинет для входа: в окне программы или в Chrome. */
  openLogin(id, parent) {
    const c = this.conf(id);
    if (!c || !c.url) throw new Error('Сначала укажи адрес кабинета');
    if (c.mode === 'chrome') {
      if (this.openInChrome) this.openInChrome(c.url);
      this.setLogin(id, { state: 'checking', text: 'Войди в Chrome, потом нажми «Проверить»', via: 'chrome' });
      return;
    }
    const w = new BrowserWindow({
      width: 1100, height: 820, title: `Вход: ${c.title} — GameHelperAI`, autoHideMenuBar: true,
      parent: parent && !parent.isDestroyed() && parent.isVisible() ? parent : undefined,
      webPreferences: { partition: c.partition, sandbox: true },
    });
    w.webContents.setUserAgent(UA);
    // окна входа через Google/и т.п. открываем внутри того же хранилища
    w.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: c.partition, sandbox: true } },
    }));
    w.loadURL(c.url);
    w.on('closed', () => this.check(id).catch(() => {}));
  }

  /** Проверить вход. Возвращает {state, text}. */
  async check(id) {
    const c = this.conf(id);
    if (!c || !c.url) return this.setLogin(id, { state: 'error', text: 'Не указан адрес кабинета' });
    this.setLogin(id, { state: 'checking', text: 'Проверяю…', via: c.mode });
    let r;
    try {
      r = c.mode === 'chrome' ? await this.checkChrome(c) : await this.checkApp(c);
    } catch (e) {
      r = { state: 'error', text: e.message || String(e) };
    }
    this.setLogin(id, { ...r, via: c.mode });
    return r;
  }

  async checkApp(c) {
    const w = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { partition: c.partition, sandbox: true } });
    w.webContents.setUserAgent(UA);
    try {
      await Promise.race([
        w.loadURL(c.url).catch(() => {}),
        new Promise(res => setTimeout(res, 25000)),
      ]);
      await new Promise(res => setTimeout(res, 3500)); // кабинеты-SPA перенаправляют на вход уже после загрузки
      const finalUrl = w.isDestroyed() ? '' : w.webContents.getURL();
      const cookies = await session.fromPartition(c.partition).cookies.get({ url: c.url }).catch(() => []);
      const j = judge(c.url, finalUrl);
      if (j.state === 'ok' && !cookies.length) return { state: 'login', text: 'Нужен вход' };
      return j;
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }

  // ───────── Chrome (через расширение-мост) ─────────
  chromeTask(task, timeoutMs = 90000) {
    const id = 'pf-' + Date.now() + '-' + (++this.seq);
    this.chromeQueue.set(id, { ...task, id });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.chromeQueue.delete(id); this.waiters.delete(id);
        reject(new Error('Chrome не ответил: запущен ли Chrome и подключено ли расширение?'));
      }, timeoutMs);
      this.waiters.set(id, r => { clearTimeout(t); resolve(r); });
    });
  }

  async checkChrome(c) {
    const r = await this.chromeTask({ type: 'pf-check', url: c.url });
    if (r.error) return { state: 'error', text: r.error };
    const j = judge(c.url, r.finalUrl);
    if (j.state === 'ok' && r.cookies === 0) return { state: 'login', text: 'Нужен вход в Chrome' };
    return j.state === 'login' ? { state: 'login', text: 'Нужен вход в Chrome' } : j;
  }

  /** Для моста: задачи, которые ждут Chrome (отдаём и держим, пока не придёт результат). */
  chromeTasks() { return [...this.chromeQueue.values()]; }

  applyChromeResult(body) {
    const id = body && body.id;
    if (!this.chromeQueue.has(id)) return false;
    this.chromeQueue.delete(id);
    const w = this.waiters.get(id);
    this.waiters.delete(id);
    if (w) w(body);
    return true;
  }

  // ───────── очередь загрузок ─────────
  jobFiles() {
    try { return fs.readdirSync(UPLOADS_DIR).filter(f => f.endsWith('.json')).map(f => path.join(UPLOADS_DIR, f)); } catch { return []; }
  }

  async pollJobs() {
    if (this.jobsBusy) return;
    this.jobsBusy = true;
    try {
      const now = Date.now();
      for (const f of this.jobFiles()) {
        const job = R.readJson(f);
        if (!job) continue;
        // старые завершённые задачи убираем через сутки
        if ((job.state === 'done' || job.state === 'failed') && now - (job.finishedAt || 0) > 24 * 3600 * 1000) { fs.rmSync(f, { force: true }); continue; }
        if (job.state !== 'queued') continue;
        await this.runJob(f, job);
      }
    } finally {
      this.jobsBusy = false;
    }
  }

  async runJob(file, job) {
    const write = patch => { Object.assign(job, patch); R.writeJsonAtomic(file, job); this.onChange(); };
    write({ state: 'running', startedAt: Date.now(), progress: 'Начинаю' });
    const c = this.conf(job.platform);
    try {
      if (!c) throw new Error(`Неизвестная площадка «${job.platform}». Есть: ${DEFAULTS.map(d => d.id).join(', ')}`);
      if (!fs.existsSync(job.build)) throw new Error('Нет файла билда: ' + job.build);
      const up = uploaders.get(job.platform);
      if (!up) throw new Error(`Автозагрузка на ${c.title} ещё не настроена`);
      if (!up.modes.includes(c.mode)) throw new Error(`Автозагрузка на ${c.title} пока работает только через ${up.modes.map(m => m === 'app' ? 'окно программы' : 'Chrome').join(' или ')}`);
      const login = await this.check(job.platform);
      if (login.state !== 'ok') throw new Error(`Нет входа в ${c.title} (${login.text}). Открой «Площадки» и войди`);
      const result = await up.upload({ job, conf: c, platforms: this, progress: text => write({ progress: text }) });
      write({ state: 'done', finishedAt: Date.now(), result: result || {}, progress: 'Загружено в черновик' });
    } catch (e) {
      write({ state: 'failed', finishedAt: Date.now(), error: e.message || String(e) });
    }
  }

  start() {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    this.timer = setInterval(() => this.pollJobs().catch(() => {}), 2000);
  }
}

module.exports = { Platforms, DEFAULTS, UPLOADS_DIR, judge };
