'use strict';
/*
 * Площадки (Яндекс Игры, CrazyGames, Poki, Playgama, MCPlay): вход и автозагрузка билдов.
 *
 * На одной площадке может быть несколько аккаунтов (например, два кабинета Poki на разные
 * почты). У каждого аккаунта свой вход и свой список проектов: билд проекта уходит в тот
 * аккаунт, к которому проект привязан.
 *
 * Вход аккаунта — двумя способами:
 *   • app    — окно внутри программы со своим постоянным хранилищем входа (partition);
 *   • chrome — выбранный профиль Chrome через расширение-мост: используется вход, который уже
 *              есть в этом профиле. Его можно один раз «перенести в программу» (cookies сайта
 *              площадки копируются в хранилище аккаунта), и дальше аккаунт работает без Chrome.
 * Ключи и cookies остаются в программе / в Chrome. Claude их не видит: он только ставит задачу
 * `cgh.js upload <площадка> <билд>` и получает результат.
 *
 * Загрузка в черновик — по «рецептам» (src/uploaders). Если рецепта для площадки ещё нет или
 * загрузка не удалась, задача завершается ошибкой, и Claude просит загрузить билд вручную.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { BrowserWindow, session } = require('electron');
const R = require('../reporter/cgh');
const uploaders = require('./uploaders');

const UPLOADS_DIR = path.join(R.ROOT, 'uploads');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const LOGIN_RE = /(\/|\.|-)(login|signin|sign-in|signup|auth|passport|oauth)([/?#.-]|$)|accounts\.google\.com/i;
const GOOGLE_RE = /^https:\/\/accounts\.google\.com\//i;

const DEFAULTS = [
  { id: 'yandex', title: 'Яндекс Игры', url: 'https://games.yandex.ru/console/', partition: 'persist:yandex' },
  { id: 'crazygames', title: 'CrazyGames', url: 'https://developer.crazygames.com/' },
  { id: 'poki', title: 'Poki', url: 'https://app.poki.dev/' }, // developers.poki.com — лендинг, кабинет здесь
  { id: 'playgama', title: 'Playgama', url: 'https://developer.playgama.com/' },
  { id: 'mcplay', title: 'MCPlay', url: '' },
];

const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const sameSite = (a, b) => { const x = host(a), y = host(b); return !!x && !!y && (x === y || x.endsWith('.' + y) || y.endsWith('.' + x)); };
/** developers.poki.com → poki.com: cookies входа обычно лежат на основном домене. */
const siteDomain = u => host(u).split('.').slice(-2).join('.');

/** По адресу, на котором оказались после загрузки кабинета, — есть ли вход. */
function judge(startUrl, finalUrl) {
  if (!finalUrl) return { state: 'error', text: 'Страница не открылась' };
  if (LOGIN_RE.test(finalUrl) || !sameSite(startUrl, finalUrl)) return { state: 'login', text: 'Нужен вход' };
  return { state: 'ok', text: 'Вход есть' };
}

/** Профили Chrome на этом компьютере: [{ dir, name, email }]. */
function chromeProfiles() {
  try {
    const file = path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data', 'Local State');
    const cache = (JSON.parse(fs.readFileSync(file, 'utf8')).profile || {}).info_cache || {};
    return Object.entries(cache)
      .map(([dir, v]) => ({ dir, name: String(v.name || dir), email: String(v.user_name || '') }))
      .sort((a, b) => (a.dir === 'Default' ? -1 : b.dir === 'Default' ? 1 : a.dir.localeCompare(b.dir, undefined, { numeric: true })));
  } catch { return []; }
}

const sameKey = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

class Platforms {
  constructor(cfg, save, onChange, { openInChrome, bridgeProfiles, bridgeUrl, bridgeAny } = {}) {
    this.cfg = cfg;
    this.save = save;
    this.onChange = onChange || (() => {});
    this.openInChrome = openInChrome;
    this.bridgeProfiles = bridgeProfiles || (() => ({}));
    this.bridgeUrl = bridgeUrl || (() => '');
    this.bridgeAny = bridgeAny || (() => false); // на связи хоть один мост (в т.ч. ещё не привязанный к профилю)
    cfg.platforms = cfg.platforms || {};
    this.chromeQueue = new Map(); // taskId → {type, ...}
    this.waiters = new Map();     // taskId → resolve
    this.claims = new Map();      // nonce → { profile, at } — привязка моста к профилю Chrome
    this.sharedFiles = new Map(); // token → путь к архиву, который мост скачивает для загрузки из Chrome
    this.jobsBusy = false;
    this.seq = 0;
    for (const d of DEFAULTS) this.raw(d.id); // старые настройки (один вход на площадку) → аккаунт «Основной»
  }

  // ───────── настройки ─────────
  /** Сырые настройки площадки в cfg, с переходом со старого формата. */
  raw(id) {
    const d = DEFAULTS.find(x => x.id === id);
    if (!d) return null;
    const c = this.cfg.platforms[id] = this.cfg.platforms[id] || {};
    if (!Array.isArray(c.accounts)) {
      c.accounts = [{
        id: 'main', name: 'Основной', mode: c.mode || 'app', profile: '', projects: [],
        partition: d.partition || 'persist:pf-' + id, login: c.login || null,
      }];
      delete c.mode; delete c.login;
    }
    return c;
  }

  conf(id) {
    const d = DEFAULTS.find(x => x.id === id);
    if (!d) return null;
    const c = this.raw(id);
    return { ...d, url: c.url != null ? c.url : d.url, accounts: c.accounts };
  }

  account(id, accId) {
    const c = this.conf(id);
    if (!c) throw new Error('Неизвестная площадка');
    const a = c.accounts.find(x => x.id === accId) || (accId == null ? c.accounts[0] : null);
    if (!a) throw new Error('Аккаунт не найден');
    return { c, a };
  }

  profileTitle(dir) {
    const p = chromeProfiles().find(x => x.dir === dir);
    return p ? p.name : dir || 'профиль по умолчанию';
  }

  publicState() {
    const profiles = chromeProfiles();
    const seen = this.bridgeProfiles();
    // мост ещё не привязан ни к одному профилю — считаем, что он в профиле по умолчанию (как было раньше)
    const legacy = !Object.keys(seen).length && this.bridgeAny();
    return {
      profiles: profiles.map(p => ({ ...p, bridge: !!seen[p.dir] || (legacy && p.dir === 'Default') })),
      list: DEFAULTS.map(d => {
        const c = this.conf(d.id);
        return {
          id: d.id, title: d.title, url: c.url, upload: uploaders.info(d.id),
          accounts: c.accounts.map(a => ({
            id: a.id, name: a.name, mode: a.mode, profile: a.profile || '', projects: a.projects || [], login: a.login,
          })),
        };
      }),
    };
  }

  setUrl(id, url) {
    url = String(url || '').trim();
    if (url && !/^https:\/\/[^\s]+$/i.test(url)) throw new Error('Нужен адрес, начинающийся с https://');
    const c = this.raw(id);
    c.url = url;
    c.accounts.forEach(a => { a.login = null; });
    this.save(); this.onChange();
  }

  addAccount(id) {
    const c = this.raw(id);
    if (!c) throw new Error('Неизвестная площадка');
    const accId = crypto.randomBytes(4).toString('hex');
    // профили Chrome читаются на компьютере того, у кого стоит программа. Берём ещё не занятый
    // профиль (с почтой — вероятнее, что это отдельный человек/аккаунт); если свободных нет —
    // профиль по умолчанию: можно войти в нём под другой почтой и забрать вход в программу.
    // Без Chrome — вход в окне программы. Профиль всегда можно сменить до входа.
    const profiles = chromeProfiles();
    const used = new Set(c.accounts.filter(a => a.profile || a.mode === 'chrome').map(a => a.profile || 'Default'));
    const left = profiles.filter(p => !used.has(p.dir));
    const free = left.find(p => p.email) || left[0];
    const prof = free || profiles.find(p => p.dir === 'Default') || profiles[0];
    c.accounts.push({
      id: accId, name: free ? free.name : 'Аккаунт ' + (c.accounts.length + 1),
      mode: prof ? 'chrome' : 'app', profile: prof ? prof.dir : '', projects: [],
      partition: `persist:pf-${id}-${accId}`, login: null,
    });
    this.save(); this.onChange();
    return accId;
  }

  async removeAccount(id, accId) {
    const c = this.raw(id);
    if (c.accounts.length <= 1) throw new Error('Последний аккаунт удалить нельзя');
    const a = c.accounts.find(x => x.id === accId);
    if (!a) return;
    c.accounts = c.accounts.filter(x => x !== a);
    this.save(); this.onChange();
    // вход этого аккаунта в программе больше не нужен
    if (a.partition && !c.accounts.some(x => x.partition === a.partition)) {
      await session.fromPartition(a.partition).clearStorageData().catch(() => {});
    }
  }

  /** patch: { name?, mode?, profile?, addProject?, removeProject? } */
  updateAccount(id, accId, patch) {
    const { a } = this.account(id, accId);
    const c = this.raw(id);
    if (patch.name != null) a.name = String(patch.name).trim().slice(0, 80) || a.name;
    if (patch.mode && ['app', 'chrome'].includes(patch.mode) && patch.mode !== a.mode) { a.mode = patch.mode; a.login = null; }
    if (patch.profile != null && patch.profile !== a.profile) { a.profile = String(patch.profile); if (a.mode === 'chrome') a.login = null; }
    if (patch.addProject) {
      const key = String(patch.addProject).toLowerCase();
      // проект может быть привязан только к одному аккаунту площадки
      c.accounts.forEach(x => { x.projects = (x.projects || []).filter(k => k !== key); });
      a.projects = [...(a.projects || []), key];
    }
    if (patch.removeProject) a.projects = (a.projects || []).filter(k => k !== String(patch.removeProject).toLowerCase());
    this.save(); this.onChange();
  }

  setLogin(id, accId, login) {
    const { a } = this.account(id, accId);
    a.login = { ...login, checkedAt: Date.now() };
    this.save(); this.onChange();
    return login;
  }

  // ───────── вход ─────────
  /**
   * Открыть кабинет для входа. via: 'chrome' — в профиле Chrome аккаунта (потом «Я вошёл»
   * переносит вход в программу), 'app' — в окне программы. По умолчанию — Chrome, если у
   * аккаунта выбран профиль.
   */
  openLogin(id, accId, parent, via) {
    const { c, a } = this.account(id, accId);
    if (!c.url) throw new Error('Сначала укажи адрес кабинета');
    via = via || (a.profile || a.mode === 'chrome' ? 'chrome' : 'app');
    const up = uploaders.get(id);
    if (up && up.ownLogin) {
      // у площадки свой вход для загрузки (OAuth, как у её официальной утилиты)
      if (via === 'chrome' && !a.profile) a.profile = 'Default';
      if (via === 'app') a.profile = '';
      this.save();
      up.signIn({ ...c, account: a }, this, text => this.setLogin(id, a.id, { state: 'waiting', text, via }))
        .then(() => this.check(id, a.id))
        .catch(e => this.setLogin(id, a.id, { state: 'error', text: e.message || String(e), via }));
      return;
    }
    if (via === 'chrome') {
      if (!a.profile) a.profile = 'Default';
      const urls = [c.url];
      // мост в этом профиле ещё не знает, какой он, — заодно привяжем
      if (!this.bridgeProfiles()[a.profile]) urls.push(this.claimUrl(a.profile));
      if (this.openInChrome) this.openInChrome(urls, a.profile);
      this.setLogin(id, a.id, { state: 'waiting', text: `Войди в ${c.title} в Chrome (профиль «${this.profileTitle(a.profile)}») и нажми «Я вошёл»`, via: 'chrome' });
      return;
    }
    a.mode = 'app';
    const w = new BrowserWindow({
      width: 1100, height: 820, title: `Вход: ${c.title} · ${a.name} — GameHelperAI`, autoHideMenuBar: true,
      parent: parent && !parent.isDestroyed() && parent.isVisible() ? parent : undefined,
      webPreferences: { partition: a.partition, sandbox: true },
    });
    w.webContents.setUserAgent(UA);
    // окна входа через Google/и т.п. открываем внутри того же хранилища
    w.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: a.partition, sandbox: true } },
    }));
    let google = false;
    const onNav = (_e, url) => { if (GOOGLE_RE.test(url)) google = true; };
    w.webContents.on('did-navigate', onNav);
    w.webContents.on('did-create-window', child => child.webContents.on('did-navigate', onNav));
    w.loadURL(c.url);
    w.on('closed', () => this.check(id, a.id).then(r => {
      // Google не пускает во встроенные окна приложений — подскажем, что делать
      if (google && r && r.state !== 'ok') {
        this.setLogin(id, a.id, { state: 'login', text: 'Google не пускает вход в окне программы. Выбери «Через Chrome», войди там и нажми «Перенести в программу»', via: 'app' });
      }
    }).catch(() => {}));
  }

  /** Проверить вход аккаунта. Возвращает {state, text}. */
  async check(id, accId) {
    const { c, a } = this.account(id, accId);
    const up = uploaders.get(id);
    if (up && up.ownLogin) return this.setLogin(id, a.id, { ...up.loginState(a), via: a.mode });
    if (!c.url) return this.setLogin(id, a.id, { state: 'error', text: 'Не указан адрес кабинета' });
    this.setLogin(id, a.id, { state: 'checking', text: 'Проверяю…', via: a.mode });
    let r;
    try {
      r = a.mode === 'chrome' ? await this.checkChrome(c, a) : await this.checkApp(c, a);
    } catch (e) {
      r = { state: 'error', text: e.message || String(e) };
    }
    return this.setLogin(id, a.id, { ...r, via: a.mode });
  }

  async checkApp(c, a) {
    const w = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { partition: a.partition, sandbox: true } });
    w.webContents.setUserAgent(UA);
    try {
      await Promise.race([
        w.loadURL(c.url).catch(() => {}),
        new Promise(res => setTimeout(res, 25000)),
      ]);
      await new Promise(res => setTimeout(res, 3500)); // кабинеты-SPA перенаправляют на вход уже после загрузки
      const finalUrl = w.isDestroyed() ? '' : w.webContents.getURL();
      const cookies = await session.fromPartition(a.partition).cookies.get({ url: c.url }).catch(() => []);
      const j = judge(c.url, finalUrl);
      if (j.state === 'ok' && !cookies.length) return { state: 'login', text: 'Нужен вход' };
      return j;
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  }

  // ───────── Chrome (через расширение-мост) ─────────
  /** Адрес, открыв который в профиле Chrome, мост узнаёт, в каком он профиле. */
  claimUrl(profile) {
    const nonce = crypto.randomBytes(12).toString('hex');
    this.claims.set(nonce, { profile, at: Date.now() });
    return `${this.bridgeUrl()}/ext/hello?profile=${encodeURIComponent(profile)}&nonce=${nonce}`;
  }

  /** Мост прислал привязку: верна ли она. */
  acceptClaim(body) {
    const c = this.claims.get(String(body && body.nonce || ''));
    if (!c || c.profile !== body.profile || Date.now() - c.at > 30 * 60 * 1000) return false;
    this.claims.delete(body.nonce);
    setTimeout(() => this.onChange(), 500);
    return true;
  }

  bindProfile(profile) {
    const p = profile || 'Default';
    if (this.openInChrome) this.openInChrome([this.claimUrl(p)], p);
  }

  chromeTask(task, timeoutMs = 90000) {
    if (task.profile && !this.bridgeProfiles()[task.profile]) {
      return Promise.reject(new Error(`Расширение-мост в профиле Chrome «${this.profileTitle(task.profile)}» не на связи. ` +
        'Нажми «Войти» — профиль откроется и мост привяжется; если не помогло, поставь в этом профиле расширение (кнопка ниже)'));
    }
    const id = 'pf-' + Date.now() + '-' + (++this.seq);
    this.chromeQueue.set(id, { ...task, id });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.chromeQueue.delete(id); this.waiters.delete(id);
        reject(new Error(task.profile
          ? `Chrome не ответил: открыт ли профиль «${this.profileTitle(task.profile)}» и стоит ли в нём расширение-мост?`
          : 'Chrome не ответил: запущен ли Chrome и подключено ли расширение?'));
      }, timeoutMs);
      this.waiters.set(id, r => { clearTimeout(t); resolve(r); });
    });
  }

  /** Профиль, в котором работает аккаунт; '' — любой мост (как было до профилей). */
  taskProfile(a) {
    const p = a.profile || 'Default';
    const seen = this.bridgeProfiles();
    // если привязанных мостов нет вообще и профиль по умолчанию — старое поведение
    if (!Object.keys(seen).length && p === 'Default') return '';
    return p;
  }

  async checkChrome(c, a) {
    const r = await this.chromeTask({ type: 'pf-check', url: c.url, profile: this.taskProfile(a) });
    if (r.error) return { state: 'error', text: r.error };
    const j = judge(c.url, r.finalUrl);
    const where = `Chrome (${this.profileTitle(a.profile)})`;
    if (j.state === 'ok' && r.cookies === 0) return { state: 'login', text: 'Нужен вход в ' + where };
    return j.state === 'login' ? { state: 'login', text: 'Нужен вход в ' + where } : j;
  }

  /**
   * Перенести вход из профиля Chrome в программу: cookies сайта площадки копируются
   * в хранилище аккаунта, и дальше аккаунт работает в окне программы, без Chrome.
   */
  async importLogin(id, accId) {
    const { c, a } = this.account(id, accId);
    const own = uploaders.get(id);
    if (own && own.ownLogin) return this.check(id, a.id); // «Я вошёл»: вход уже пришёл сам
    if (!c.url) throw new Error('Сначала укажи адрес кабинета');
    const profile = a.profile || 'Default';
    const title = this.profileTitle(profile);
    this.setLogin(id, a.id, { state: 'checking', text: `Переношу вход из Chrome (${title})…`, via: a.mode });
    try {
      const fromChrome = await this.checkChrome(c, { ...a, profile });
      if (fromChrome.state !== 'ok') throw new Error(`В Chrome (${title}) нет входа в ${c.title}: войди там и повтори`);
      const domain = siteDomain(c.url);
      const r = await this.chromeTask({ type: 'pf-cookies', url: c.url, domain, profile: this.taskProfile({ profile }) });
      if (r.error) throw new Error(r.error);
      const list = Array.isArray(r.cookies) ? r.cookies : [];
      if (!list.length) throw new Error(`В Chrome (${title}) нет cookies ${domain}`);
      const jar = session.fromPartition(a.partition).cookies;
      // старый вход этого аккаунта на сайте площадки убираем, чтобы не смешались два аккаунта
      for (const k of await jar.get({ domain }).catch(() => [])) {
        const h = k.domain.replace(/^\./, '');
        await jar.remove(`http${k.secure ? 's' : ''}://${h}${k.path || '/'}`, k.name).catch(() => {});
      }
      let ok = 0;
      for (const k of list) {
        const h = String(k.domain || '').replace(/^\./, '');
        if (!h || !(h === domain || h.endsWith('.' + domain))) continue;
        const ck = {
          url: `https://${h}${k.path || '/'}`, name: k.name, value: k.value, path: k.path || '/',
          secure: !!k.secure, httpOnly: !!k.httpOnly,
          sameSite: ['no_restriction', 'lax', 'strict'].includes(k.sameSite) ? k.sameSite : 'unspecified',
        };
        if (!k.hostOnly) ck.domain = k.domain;
        if (!k.session && k.expirationDate) ck.expirationDate = k.expirationDate;
        try { await jar.set(ck); ok++; } catch {}
      }
      await jar.flushStore().catch(() => {});
      if (!ok) throw new Error('Не получилось сохранить вход в программе');
      a.profile = profile;
      if (a.name === 'Основной') a.name = title; // имя по профилю Chrome понятнее
      const inApp = await this.checkApp(c, a);
      if (inApp.state !== 'ok') {
        // сайт хранит вход не только в cookies — работаем прямо в профиле Chrome
        a.mode = 'chrome';
        return this.setLogin(id, a.id, { state: 'ok', text: `Вход есть в Chrome (профиль «${title}»): для загрузки Chrome должен быть открыт`, via: 'chrome' });
      }
      a.mode = 'app';
      return this.setLogin(id, a.id, { state: 'ok', text: `Вход взят из Chrome (профиль «${title}»)`, via: 'app', imported: true });
    } catch (e) {
      return this.setLogin(id, a.id, { state: 'error', text: e.message || String(e), via: a.mode });
    }
  }

  /** Файл билда для расширения-моста (загрузка из Chrome): одноразовый токен, пока идёт задача. */
  shareFile(file) {
    const token = crypto.randomBytes(16).toString('hex');
    this.sharedFiles.set(token, file);
    return token;
  }

  unshareFile(token) { this.sharedFiles.delete(token); }

  /** Для моста: путь к файлу по токену. */
  chromeFile(token) { return this.sharedFiles.get(String(token)) || null; }

  /** Для моста: задачи, которые ждут этот профиль Chrome (и общие, без профиля). */
  chromeTasks(profile) {
    // задачи с once (изменяющие запросы) отдаём один раз: если расширение перезапустится посреди
    // запроса, задача не повторится, а закончится ошибкой по таймауту
    const out = [...this.chromeQueue.values()].filter(t => !t.taken && (!t.profile || t.profile === profile));
    out.forEach(t => { if (t.once) t.taken = true; });
    return out;
  }

  applyChromeResult(body) {
    const id = body && body.id;
    if (!this.chromeQueue.has(id)) return false;
    this.chromeQueue.delete(id);
    const w = this.waiters.get(id);
    this.waiters.delete(id);
    if (w) w(body);
    return true;
  }

  // ───────── выбор аккаунта для загрузки ─────────
  /** Какой аккаунт площадки взять для билда: --account, затем проект, затем единственный. */
  resolveAccount(c, job) {
    const list = c.accounts;
    if (job.account) {
      const want = String(job.account).trim();
      const a = list.find(x => sameKey(x.name, want) || x.id === want);
      if (!a) throw new Error(`На ${c.title} нет аккаунта «${want}». Есть: ${list.map(x => x.name).join(', ')}`);
      return a;
    }
    const keys = [job.projectKey, job.cwd].filter(Boolean).map(k => String(k).toLowerCase().replace(/[\\/]+$/, ''));
    const hit = list.find(x => (x.projects || []).some(p => keys.some(k => k === p || k.startsWith(p + '\\') || k.startsWith(p + '/'))));
    if (hit) return hit;
    if (list.length === 1) return list[0];
    throw new Error(`На ${c.title} несколько аккаунтов (${list.map(x => x.name).join(', ')}), а этот проект ни к одному не привязан. ` +
      'Открой «Площадки» и добавь проект к нужному аккаунту');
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
      const a = this.resolveAccount(c, job);
      write({ accountName: a.name });
      const up = uploaders.get(job.platform);
      if (!up) throw new Error(`Автозагрузка на ${c.title} ещё не настроена (аккаунт ${a.name})`);
      if (!up.modes.includes(a.mode)) throw new Error(`Автозагрузка на ${c.title} пока работает только через ${up.modes.map(m => m === 'app' ? 'окно программы' : 'Chrome').join(' или ')}`);
      if (!up.ownLogin) {
        const login = await this.check(job.platform, a.id);
        if (login.state !== 'ok') throw new Error(`Нет входа в ${c.title}, аккаунт ${a.name} (${login.text}). Открой «Площадки» и войди`);
      }
      const conf = { ...c, account: a, mode: a.mode, partition: a.partition, profile: this.taskProfile(a) };
      // нужен шаг пользователя (подтвердить вход) — сессия становится оранжевой, потом снова синей
      const ask = text => this.sessionStatus(job, 'needs', text);
      const resume = () => this.sessionStatus(job, 'working', `Загружаю билд: ${c.title}`);
      const result = await up.upload({ job, conf, platforms: this, progress: text => write({ progress: text }), ask, resume });
      if (up.ownLogin) this.check(job.platform, a.id).catch(() => {});
      write({ state: 'done', finishedAt: Date.now(), result: { account: a.name, ...(result || {}) }, progress: job.dryRun ? 'Проверено, не загружал' : 'Загружено в черновик' });
    } catch (e) {
      write({ state: 'failed', finishedAt: Date.now(), error: e.message || String(e) });
    }
  }

  /** Статус сессии Claude, которая поставила загрузку (видно в трее). */
  sessionStatus(job, status, text) {
    try {
      const rec = job.session && R.loadSession(job.session);
      if (!rec) return;
      R.setStatus(rec, status, R.clean(text, 100), 'gamehelper');
      R.saveSession(rec);
      this.onChange();
    } catch {}
  }

  start() {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    this.timer = setInterval(() => this.pollJobs().catch(() => {}), 2000);
  }
}

module.exports = { Platforms, DEFAULTS, UPLOADS_DIR, judge, chromeProfiles };
