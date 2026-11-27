#!/usr/bin/env node
/*
 * Сборка GameHelperAI для раздачи другим людям (Windows, без Node.js у получателя):
 *
 *   npm run build
 *
 * dist/GameHelperAI/                 — готовая программа: GameHelperAI.exe + resources/app/…
 * dist/GameHelperAI-win-x64.zip      — та же папка архивом
 * dist/GameHelperAI-Setup.exe        — установщик одним файлом: ставит в %LOCALAPPDATA%\Programs\GameHelperAI,
 *                                      запускает программу; при первом запуске она создаёт ярлыки
 *                                      и открывает «Подключения» (Claude Code / Codex / Cursor)
 *
 * Берёт Electron из node_modules (ничего не скачивает). Установщик собирается встроенной
 * в Windows утилитой IExpress. Обновления потом приходят через автообновление (GitHub Releases):
 * оно раскладывает новые файлы в resources/app.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
const PKG = require(path.join(APP_DIR, 'package.json'));
const NAME = 'GameHelperAI';
const DIST = path.join(APP_DIR, 'dist');
const OUT = path.join(DIST, NAME);
const ELECTRON_DIST = path.join(APP_DIR, 'node_modules', 'electron', 'dist');
const APP_FILES = ['main.js', 'preload.js', 'package.json', 'README.md', 'renderer', 'src', 'reporter', 'skill', 'assets', 'chrome-extension'];
const SKIP = new Set(['chrome-extension/config.js']); // создаётся на каждой машине, в нём секретный ключ

const log = s => console.log('  ' + s);
const rel = p => path.relative(APP_DIR, p).replace(/\\/g, '/');

function copy(from, to) {
  const st = fs.statSync(from);
  if (SKIP.has(rel(from))) return;
  if (st.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const f of fs.readdirSync(from)) copy(path.join(from, f), path.join(to, f));
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

function sizeOf(p) {
  const st = fs.statSync(p);
  if (!st.isDirectory()) return st.size;
  return fs.readdirSync(p).reduce((n, f) => n + sizeOf(path.join(p, f)), 0);
}
const mb = n => (n / 1048576).toFixed(1) + ' МБ';

console.log(`Сборка ${NAME} ${PKG.version}…`);
if (!fs.existsSync(path.join(ELECTRON_DIST, 'electron.exe'))) throw new Error('Нет node_modules/electron — выполни npm install');

// 1) папка программы
// чистим содержимое, а не сами папки: открытая в проводнике/терминале папка не даёт себя удалить
function emptyDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
}
emptyDir(OUT);
for (const f of fs.existsSync(DIST) ? fs.readdirSync(DIST) : []) if (f !== NAME) fs.rmSync(path.join(DIST, f), { recursive: true, force: true });
copy(ELECTRON_DIST, OUT);
fs.renameSync(path.join(OUT, 'electron.exe'), path.join(OUT, NAME + '.exe'));
fs.rmSync(path.join(OUT, 'resources', 'default_app.asar'), { force: true });
// языки интерфейса Chromium: оставляем только русский и английский (−45 МБ)
const locales = path.join(OUT, 'locales');
for (const f of fs.readdirSync(locales)) if (!/^(ru|en-US)\.pak$/.test(f)) fs.rmSync(path.join(locales, f));
const appOut = path.join(OUT, 'resources', 'app');
for (const f of APP_FILES) if (fs.existsSync(path.join(APP_DIR, f))) copy(path.join(APP_DIR, f), path.join(appOut, f));
log(`папка: ${OUT} (${mb(sizeOf(OUT))})`);

// 2) архив
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const zip = path.join(DIST, `${NAME}-win-x64.zip`);
execFileSync(tar, ['-a', '-c', '-f', zip, '-C', DIST, NAME]);
log(`архив: ${zip} (${mb(fs.statSync(zip).size)})`);

// 3) установщик одним файлом (IExpress)
const stage = path.join(DIST, 'setup-stage');
fs.mkdirSync(stage, { recursive: true });
fs.copyFileSync(zip, path.join(stage, 'app.zip'));
fs.writeFileSync(path.join(stage, 'install.cmd'), [
  '@echo off',
  'chcp 65001 >nul',
  'setlocal',
  `set "DEST=%LOCALAPPDATA%\\Programs\\${NAME}"`,
  `taskkill /im ${NAME}.exe /f >nul 2>&1`,
  'if not exist "%DEST%" mkdir "%DEST%"',
  // архив содержит папка GameHelperAI\… — распаковываем в Programs
  `"%SystemRoot%\\System32\\tar.exe" -xf "%~dp0app.zip" -C "%LOCALAPPDATA%\\Programs"`,
  'if errorlevel 1 (',
  `  echo Не удалось распаковать ${NAME}.`,
  '  pause',
  '  exit /b 1',
  ')',
  `start "" "%DEST%\\${NAME}.exe"`,
  'exit /b 0',
  '',
].join('\r\n'));
const setupExe = path.join(DIST, `${NAME}-Setup.exe`);
const sed = path.join(stage, 'setup.sed');
fs.writeFileSync(sed, [
  '[Version]', 'Class=IEXPRESS', 'SEDVersion=3',
  '[Options]', 'PackagePurpose=InstallApp', 'ShowInstallProgramWindow=0', 'HideExtractAnimation=0',
  'UseLongFileName=1', 'InsideCompressed=0', 'CAB_FixedSize=0', 'CAB_ResvCodeSigning=0', 'RebootMode=N',
  'InstallPrompt=%InstallPrompt%', 'DisplayLicense=%DisplayLicense%', 'FinishMessage=%FinishMessage%',
  'TargetName=%TargetName%', 'FriendlyName=%FriendlyName%', 'AppLaunched=%AppLaunched%',
  'PostInstallCmd=%PostInstallCmd%', 'AdminQuietInstCmd=%AdminQuietInstCmd%', 'UserQuietInstCmd=%UserQuietInstCmd%',
  'SourceFiles=SourceFiles',
  '[Strings]', 'InstallPrompt=', 'DisplayLicense=', 'FinishMessage=',
  `TargetName=${setupExe}`, `FriendlyName=${NAME}`, 'AppLaunched=cmd /c install.cmd',
  'PostInstallCmd=<None>', 'AdminQuietInstCmd=', 'UserQuietInstCmd=',
  'FILE0="install.cmd"', 'FILE1="app.zip"',
  '[SourceFiles]', `SourceFiles0=${stage}\\`,
  '[SourceFiles0]', '%FILE0%=', '%FILE1%=', '',
].join('\r\n'));
const iexpress = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'iexpress.exe');
execFileSync(iexpress, ['/N', '/Q', sed], { stdio: 'ignore' });
if (!fs.existsSync(setupExe)) throw new Error('IExpress не собрал установщик');
fs.rmSync(stage, { recursive: true, force: true });
log(`установщик: ${setupExe} (${mb(fs.statSync(setupExe).size)})`);
console.log('Готово.');
