'use strict';
/*
 * Автообновление через GitHub Releases.
 *
 * Репозиторий берётся из поля "updateRepo" в package.json ("владелец/имя").
 * Раз в несколько часов программа спрашивает GitHub о последнем релизе (тег вида v1.2.3).
 * Если он новее версии из package.json — в окне появляется плашка «Есть новая версия».
 * По нажатию «Обновить»: скачать архив релиза → распаковать во временную папку →
 * проверить, что это наша программа нужной версии → сохранить копию текущих файлов →
 * разложить новые файлы поверх → обновить скилл game-status → перезапуститься.
 * Если что-то сломалось при копировании, старые файлы возвращаются из копии.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
const PKG = require(path.join(APP_DIR, 'package.json'));
const ROOT = process.env.CGH_HOME || path.join(os.homedir(), '.claude-game-helper');
const WORK_DIR = path.join(ROOT, 'update');
const SKILL_DST = path.join(os.homedir(), '.claude', 'skills', 'game-status');

const CHECK_EVERY_MS = 3600 * 1000;     // фоновая проверка раз в час
const FIRST_CHECK_MS = 3 * 1000;        // и сразу после запуска
const ON_OPEN_MIN_GAP_MS = 10 * 60 * 1000; // при открытии окна — не чаще раза в 10 минут (лимит GitHub API)
const UA = 'gamehelperai-updater';
const LEGACY_NAMES = ['claude-game-helper']; // архивы старых версий

/** Что никогда не трогаем в папке программы: зависимости, git и файлы, созданные на этой машине. */
const KEEP = new Set(['node_modules', '.git', '.claude', 'chrome-extension/config.js']);
const isKept = rel => {
  const r = rel.replace(/\\/g, '/');
  return [...KEEP].some(k => r === k || r.startsWith(k + '/'));
};

// ───────── версии ─────────
function parseVer(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [+m[1], +m[2], +m[3]] : null;
}
function newer(a, b) { // a новее b?
  const x = parseVer(a), y = parseVer(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}
const cleanVer = v => (parseVer(v) || []).join('.');

// ───────── файлы ─────────
function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = path.relative(base, full);
    if (isKept(rel)) continue;
    if (e.isDirectory()) walk(full, base, out);
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

function copyFiles(fromDir, toDir, files) {
  for (const rel of files) {
    const dst = path.join(toDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(fromDir, rel), dst);
  }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 120000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message || '').toString().trim().slice(0, 300)));
      else resolve(stdout);
    });
  });
}

/** Распаковать zip встроенным в Windows tar.exe (есть с Windows 10 1803). */
async function unzip(zip, dir) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (fs.existsSync(tar)) return run(tar, ['-xf', zip, '-C', dir]);
  const ps = `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`;
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
}

/** Папка с package.json внутри распакованного архива (GitHub кладёт всё в «владелец-имя-sha/»). */
function findRoot(dir) {
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'package.json'))) return path.join(dir, e.name);
  }
  return null;
}

// ───────── сеть ─────────
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' } });
  if (r.status === 404) throw new Error('Релизов на GitHub пока нет (или репозиторий закрытый)');
  if (r.status === 403 || r.status === 429) throw new Error('GitHub временно ограничил запросы, попробую позже');
  if (!r.ok) throw new Error(`GitHub ответил ${r.status}`);
  return r.json();
}

async function download(url, file, onProgress) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok || !r.body) throw new Error(`Не удалось скачать обновление (${r.status})`);
  const total = +r.headers.get('content-length') || 0;
  const out = fs.createWriteStream(file);
  let got = 0;
  try {
    for await (const chunk of r.body) {
      got += chunk.length;
      if (!out.write(chunk)) await new Promise(res => out.once('drain', res));
      onProgress(total ? got / total : null, got);
    }
  } finally {
    await new Promise(res => out.end(res));
  }
  if (got < 1000) throw new Error('Скачанный архив пустой');
}

// ───────── сам обновляльщик ─────────
class Updater {
  /**
   * @param {object} o
   * @param {() => void} o.onChange — состояние поменялось, пора перерисовать окно
   * @param {() => void} o.onFound — нашлась новая версия (один раз на версию)
   * @param {(args: string[]) => void} o.relaunch — перезапустить программу
   */
  constructor({ onChange, onFound, relaunch }) {
    this.onChange = onChange || (() => {});
    this.onFound = onFound || (() => {});
    this.relaunch = relaunch;
    this.repo = String(PKG.updateRepo || '').trim();
    this.s = {
      current: PKG.version,
      configured: /^[\w.-]+\/[\w.-]+$/.test(this.repo),
      status: 'idle', // idle | checking | uptodate | available | downloading | installing | error
      latest: null, notes: '', pageUrl: '', zipUrl: '',
      progress: null, error: '', checkedAt: 0,
      dismissed: false, // «Позже» — до перезапуска или до следующей версии
    };
    this.lastNotified = null;
    this.timer = null;
    this.emitAt = 0;
  }

  publicState() {
    const { zipUrl, ...pub } = this.s;
    return { ...pub, repo: this.repo };
  }

  set(patch) {
    Object.assign(this.s, patch);
    // прогресс скачивания шлём не чаще 4 раз в секунду
    const now = Date.now();
    if (patch.status || now - this.emitAt > 250 || patch.progress === 1) { this.emitAt = now; this.onChange(); }
  }

  start() {
    if (!this.s.configured) return;
    setTimeout(() => this.check(), FIRST_CHECK_MS);
    this.timer = setInterval(() => this.check(), CHECK_EVERY_MS);
  }

  /** Открыли окно программы — проверить, если давно не проверяли. */
  checkSoon() {
    if (!this.s.configured || this.busy()) return;
    if (Date.now() - (this.s.checkedAt || 0) < ON_OPEN_MIN_GAP_MS) return;
    this.check();
  }

  busy() { return ['checking', 'downloading', 'installing'].includes(this.s.status); }

  async check(manual = false) {
    if (!this.s.configured) {
      this.set({ status: 'error', error: 'В package.json не указан updateRepo' });
      return;
    }
    if (this.busy()) return;
    const was = this.s.status;
    this.set({ status: 'checking', error: '' });
    try {
      const rel = await getJson(`${process.env.CGH_UPDATE_API || 'https://api.github.com'}/repos/${this.repo}/releases/latest`);
      const tag = rel.tag_name || rel.name || '';
      if (!parseVer(tag)) throw new Error(`Не понял версию релиза «${tag}»`);
      // если к релизу приложен архив программы — берём его, иначе исходники релиза
      // (GameHelperAI-win-x64.zip — сборка с Electron, а не исходники; её не берём)
      const asset = (rel.assets || []).find(a => /\.zip$/i.test(a.name || '') && !/-win-x64\.zip$/i.test(a.name || ''));
      const latest = cleanVer(tag);
      if (newer(latest, this.s.current)) {
        const fresh = this.s.latest !== latest;
        this.set({
          status: 'available', latest, checkedAt: Date.now(),
          notes: String(rel.body || '').trim(), pageUrl: rel.html_url || '',
          zipUrl: asset ? asset.browser_download_url : rel.zipball_url,
          dismissed: fresh ? false : this.s.dismissed,
        });
        if (this.lastNotified !== latest) { this.lastNotified = latest; this.onFound(latest); }
      } else {
        this.set({ status: 'uptodate', latest, checkedAt: Date.now(), notes: '', zipUrl: '' });
      }
    } catch (e) {
      // фоновая ошибка не должна прятать уже найденное обновление
      if (!manual && was === 'available') this.set({ status: 'available' });
      else this.set({ status: 'error', error: e.message || String(e), checkedAt: Date.now() });
    }
  }

  dismiss() { this.set({ dismissed: true, status: this.s.status }); }

  async install() {
    if (this.busy() || !this.s.zipUrl || !this.s.latest) return { ok: false };
    const version = this.s.latest;
    const work = path.join(WORK_DIR, version);
    const zip = path.join(work, 'update.zip');
    const unpacked = path.join(work, 'files');
    const backup = path.join(WORK_DIR, 'backup-' + this.s.current);
    try {
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(unpacked, { recursive: true });

      this.set({ status: 'downloading', progress: 0, error: '' });
      await download(this.s.zipUrl, zip, p => this.set({ progress: p }));

      this.set({ status: 'installing', progress: null });
      await unzip(zip, unpacked);
      const root = findRoot(unpacked);
      if (!root) throw new Error('В архиве нет package.json');
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (pkg.name !== PKG.name && !LEGACY_NAMES.includes(pkg.name)) throw new Error(`Архив от другой программы (${pkg.name})`);
      if (cleanVer(pkg.version) !== version) throw new Error(`В архиве версия ${pkg.version}, а ждали ${version}`);
      const files = walk(root);
      if (!files.includes('main.js')) throw new Error('В архиве нет main.js');
      const depsChanged = JSON.stringify(pkg.dependencies || {}) !== JSON.stringify(PKG.dependencies || {});

      // копия текущих файлов — чтобы откатиться, если копирование оборвётся
      fs.rmSync(backup, { recursive: true, force: true });
      const old = walk(APP_DIR).filter(f => files.includes(f));
      copyFiles(APP_DIR, backup, old);
      try {
        copyFiles(root, APP_DIR, files);
      } catch (e) {
        try { copyFiles(backup, APP_DIR, old); } catch {}
        throw new Error('Не удалось записать файлы, вернул прежнюю версию: ' + e.message);
      }

      if (depsChanged) {
        try { await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: APP_DIR, shell: true, timeout: 300000 }); }
        catch (e) { console.error('npm install после обновления:', e.message); }
      }
      this.updateSkill(root);
      fs.rmSync(work, { recursive: true, force: true });
      this.relaunch();
      return { ok: true };
    } catch (e) {
      this.set({ status: 'error', error: e.message || String(e), progress: null });
      return { ok: false, error: e.message };
    }
  }

  /** Скилл game-status живёт в ~/.claude/skills — обновляем его, если он установлен. */
  updateSkill(root) {
    // новые файлы уже на месте — setup раскладывает репортёр и тексты всем подключённым агентам
    try { delete require.cache[require.resolve('./setup')]; require('./setup').refresh(); return; }
    catch (e) { console.error('setup.refresh после обновления:', e.message); }
    const src = path.join(root, 'skill', 'game-status');
    if (!fs.existsSync(src) || !fs.existsSync(SKILL_DST)) return;
    try {
      const reporter = path.join(APP_DIR, 'reporter', 'cgh.js').replace(/\\/g, '/');
      for (const f of fs.readdirSync(src)) {
        const from = path.join(src, f), to = path.join(SKILL_DST, f);
        if (/\.md$/i.test(f)) fs.writeFileSync(to, fs.readFileSync(from, 'utf8').split('{{REPORTER}}').join(reporter));
        else fs.copyFileSync(from, to);
      }
    } catch (e) { console.error('скилл после обновления:', e.message); }
  }
}

module.exports = { Updater, newer, parseVer };
