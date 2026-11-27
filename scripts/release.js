#!/usr/bin/env node
/*
 * Выпустить новую версию GameHelperAI на GitHub — после этого у всех,
 * у кого стоит программа, появится плашка «Есть новая версия. Обновить?».
 *
 *   npm run release -- patch "Что нового"      1.0.0 → 1.0.1
 *   npm run release -- minor "Что нового"      1.0.0 → 1.1.0
 *   npm run release -- 2.0.0 "Что нового"      точная версия
 *
 * Что делает: поднимает version в package.json → коммит → тег vX.Y.Z → push →
 * GitHub Release (через gh). Программа скачивает исходники этого релиза.
 * Нужны: git-репозиторий с remote origin на updateRepo и `gh auth login`.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
const PKG_FILE = path.join(APP_DIR, 'package.json');
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: APP_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
const fail = msg => { console.error('✗ ' + msg); process.exit(1); };

const [bump = 'patch', ...noteParts] = process.argv.slice(2);
const notes = noteParts.join(' ').trim();
const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));
const repo = String(pkg.updateRepo || '').trim();
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail('В package.json нет "updateRepo": "владелец/имя"');

const [ma, mi, pa] = pkg.version.split('.').map(Number);
const next = { major: `${ma + 1}.0.0`, minor: `${ma}.${mi + 1}.0`, patch: `${ma}.${mi}.${pa + 1}` }[bump] ||
  (/^\d+\.\d+\.\d+$/.test(bump) ? bump : null);
if (!next) fail(`Не понял, какую версию выпускать: «${bump}». Нужно patch, minor, major или 1.2.3`);
const tag = 'v' + next;

try { sh('git', ['rev-parse', '--is-inside-work-tree']); } catch { fail('Папка программы ещё не git-репозиторий'); }
try { sh('gh', ['auth', 'status']); } catch { fail('gh не авторизован: выполни gh auth login'); }
if (sh('git', ['tag', '--list', tag])) fail(`Тег ${tag} уже есть`);

const lock = path.join(APP_DIR, 'package-lock.json');
const saved = [[PKG_FILE, fs.readFileSync(PKG_FILE, 'utf8')]];
if (fs.existsSync(lock)) saved.push([lock, fs.readFileSync(lock, 'utf8')]);

pkg.version = next;
fs.writeFileSync(PKG_FILE, JSON.stringify(pkg, null, 2) + '\n');
if (fs.existsSync(lock)) {
  const l = JSON.parse(fs.readFileSync(lock, 'utf8'));
  l.version = next;
  if (l.packages && l.packages['']) l.packages[''].version = next;
  fs.writeFileSync(lock, JSON.stringify(l, null, 2) + '\n');
}

const run = (cmd, args) => execFileSync(cmd, args, { cwd: APP_DIR, stdio: 'inherit' });

// Установщик собираем до коммита: если сборка упала, ничего не опубликовано и версия возвращается назад.
const SETUP = path.join(APP_DIR, 'dist', 'GameHelperAI-Setup.exe');
try {
  run(process.execPath, [path.join(__dirname, 'build.js')]);
  if (!fs.existsSync(SETUP)) throw new Error('нет ' + SETUP);
} catch (e) {
  for (const [f, text] of saved) fs.writeFileSync(f, text);
  fail(`Установщик не собрался, релиз не выпущен (версия осталась ${saved[0][1].match(/"version":\s*"([^"]+)"/)[1]}): ${e.message}`);
}

run('git', ['add', '-A']);
run('git', ['commit', '-m', `Версия ${next}` + (notes ? `\n\n${notes}` : '')]);
run('git', ['tag', tag]);
run('git', ['push', 'origin', 'HEAD']);
run('git', ['push', 'origin', tag]);
// К релизу прикладываем ТОЛЬКО Setup.exe. Zip прикладывать нельзя: автообновление берёт
// первый .zip из релиза как исходники программы, а GameHelperAI-win-x64.zip — это сборка с Electron.
const title = `Версия ${next}`;
try {
  run('gh', ['release', 'create', tag, `${SETUP}#GameHelperAI-Setup.exe (установщик для Windows)`,
    '--repo', repo, '--title', title, '--notes', notes || title]);
} catch {
  fail(`Тег ${tag} уже на GitHub, но релиз не создался. Повтори вручную:\n` +
    `  gh release create ${tag} "${SETUP}" --repo ${repo} --title "${title}" --notes "${notes || title}"\n` +
    `(если релиз создался без файла: gh release upload ${tag} "${SETUP}" --repo ${repo})`);
}
console.log(`\n✓ Выпущена версия ${next}. Программы у пользователей увидят её в течение нескольких часов (или сразу по «Проверить» в настройках).`);
console.log(`  Ссылка для новых людей: https://github.com/${repo}/releases/latest`);
console.log(`  Прямая загрузка:       https://github.com/${repo}/releases/latest/download/GameHelperAI-Setup.exe`);
