'use strict';
/*
 * Общее для рецептов CrazyGames и MCPlay: поиск игры по названию проекта, билд как папка
 * файлов (CrazyGames грузит файлы по одному), вход в кабинет из профиля Chrome или окна программы.
 * Архив zip — в ./zip.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const zip = require('./zip');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/g, '');
const projectName = job => path.basename(String(job.cwd || job.projectKey || '').replace(/[\\/]+$/, ''));
const projectKey = job => String(job.projectKey || job.cwd || '').toLowerCase();
const mb = n => (n / 1048576).toFixed(1) + ' МБ';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/** Похожесть строк 0…1 (по расстоянию Левенштейна). */
function similarity(a, b) {
  if (!a || !b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length);
}

/**
 * Игра по названию проекта: точное совпадение (без регистра и знаков), иначе самое похожее
 * название, если оно явно лучше остальных («BakeBillionBread» ↔ «Bake Millions Breads»).
 * names(g) — названия игры, с которыми сравнивать (название, slug…).
 */
function matchByName(games, want, names) {
  want = norm(want);
  if (!want) return null;
  const hits = games.filter(g => names(g).some(n => norm(n) === want));
  if (hits.length) return hits.length === 1 ? hits[0] : null;
  const scored = games.map(g => ({ g, s: Math.max(0, ...names(g).map(n => similarity(want, norm(n)))) })).sort((x, y) => y.s - x.s);
  if (scored[0] && scored[0].s >= 0.7 && (!scored[1] || scored[0].s - scored[1].s >= 0.15)) return scored[0].g;
  return null;
}

/** Запомненная для проекта игра аккаунта: a.games[проект] = id. */
function remembered(job, a) { const k = projectKey(job); return (k && a.games && a.games[k]) || ''; }
function remember(job, a, platforms, id) {
  const k = projectKey(job);
  if (!k || id == null) return;
  a.games = a.games || {};
  if (a.games[k] !== String(id)) { a.games[k] = String(id); platforms.save(); }
}

// ───────── билд как папка ─────────
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

/** Папка с index.html: сама папка или zip, распакованный во временную. { dir, temp }. */
async function prepareDir(build, title, prefix) {
  if (fs.statSync(build).isDirectory()) {
    if (!fs.existsSync(path.join(build, 'index.html'))) throw new Error('В папке билда нет index.html: ' + build);
    return { dir: build, temp: null };
  }
  await zip.prepareBuild(build, title, prefix); // zip ли это и есть ли index.html в корне
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  await new Promise((resolve, reject) => execFile(TAR, ['-x', '-f', build, '-C', dir], { windowsHide: true, timeout: 10 * 60 * 1000 },
    err => (err ? reject(new Error('Не получилось распаковать архив билда: ' + err.message)) : resolve())));
  return { dir, temp: dir };
}

/** Все файлы папки: [{ path: 'Build/x.wasm.br', file, size }]. */
function listFiles(dir) {
  const out = [];
  const walk = rel => {
    for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) walk(r);
      else if (d.isFile()) out.push({ path: r, file: path.join(dir, r), size: fs.statSync(path.join(dir, r)).size });
    }
  };
  walk('');
  return out;
}

const removeDir = dir => { if (dir) fs.rm(dir, { recursive: true, force: true }, () => {}); };

// ───────── вход: профиль Chrome (мост) или окно программы ─────────
/** Cookies кабинета для запросов из программы: { name: value }. */
async function siteCookies(conf, platforms, url) {
  const host = new URL(url).hostname;
  const fits = d => { d = String(d || '').replace(/^\./, ''); return host === d || host.endsWith('.' + d); };
  let list;
  if (conf.mode === 'chrome') {
    const domain = host.split('.').slice(-2).join('.');
    const r = await platforms.chromeTask({ type: 'pf-cookies', url, domain, profile: conf.profile });
    if (r.error) throw new Error('Chrome не отдал вход: ' + r.error);
    list = Array.isArray(r.cookies) ? r.cookies : [];
  } else {
    const { session } = require('electron');
    list = await session.fromPartition(conf.partition).cookies.get({ url }).catch(() => []);
  }
  const out = {};
  for (const c of list) if (fits(c.domain) && (!c.path || c.path === '/' || new URL(url).pathname.startsWith(c.path))) out[c.name] = c.value;
  return out;
}

const cookieHeader = jar => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

module.exports = {
  sleep, norm, similarity, projectName, projectKey, matchByName, remembered, remember, mb, UA,
  prepareDir, listFiles, removeDir, siteCookies, cookieHeader,
};
