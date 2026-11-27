#!/usr/bin/env node
/*
 * Установка GameHelperAI:
 *   node scripts/setup.js            — хуки Claude Code, скилл game-status, правило в CLAUDE.md, ярлыки
 *   node scripts/setup.js --uninstall — убрать всё это обратно
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const icons = require('../src/icons');

const APP_DIR = path.resolve(__dirname, '..');
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const SETTINGS = path.join(CLAUDE_DIR, 'settings.json');
const CLAUDE_MD = path.join(CLAUDE_DIR, 'CLAUDE.md');
const SKILL_SRC = path.join(APP_DIR, 'skill', 'game-status');
const SKILL_DST = path.join(CLAUDE_DIR, 'skills', 'game-status');
const ELECTRON = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const ICON = path.join(APP_DIR, 'assets', 'icon.ico');
const fwd = p => p.replace(/\\/g, '/');
const REPORTER = fwd(path.join(APP_DIR, 'reporter', 'cgh.js'));
const NODE = fwd(process.execPath);
const MARK_START = '<!-- claude-game-helper:start -->';
const MARK_END = '<!-- claude-game-helper:end -->';
const uninstall = process.argv.includes('--uninstall');

const log = s => console.log('  ' + s);

// ───────── hooks ─────────
function isOurs(h) { return h && typeof h.command === 'string' && h.command.includes('cgh.js'); }

function stripOurHooks(hooks) {
  for (const ev of Object.keys(hooks)) {
    hooks[ev] = (hooks[ev] || [])
      .map(group => ({ ...group, hooks: (group.hooks || []).filter(h => !isOurs(h)) }))
      .filter(group => group.hooks.length);
    if (!hooks[ev].length) delete hooks[ev];
  }
}

function setupHooks() {
  const raw = fs.existsSync(SETTINGS) ? fs.readFileSync(SETTINGS, 'utf8') : '{}';
  const settings = JSON.parse(raw || '{}');
  const backup = SETTINGS + '.bak-cgh';
  if (!fs.existsSync(backup)) { fs.writeFileSync(backup, raw); log('резервная копия: ' + backup); }
  settings.hooks = settings.hooks || {};
  stripOurHooks(settings.hooks);
  if (!uninstall) {
    const cmd = { type: 'command', command: `"${NODE}" "${REPORTER}" hook`, timeout: 10 };
    const add = (ev, matcher) => {
      settings.hooks[ev] = settings.hooks[ev] || [];
      settings.hooks[ev].push(matcher ? { matcher, hooks: [cmd] } : { hooks: [cmd] });
    };
    add('SessionStart');
    add('UserPromptSubmit');
    add('PreToolUse', 'AskUserQuestion|ExitPlanMode');
    add('PostToolUse', '*');
    add('Notification');
    add('Stop');
    add('SessionEnd');
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2) + '\n');
  log(uninstall ? 'хуки убраны из settings.json' : 'хуки добавлены в ' + SETTINGS);
}

// ───────── skill ─────────
function setupSkill() {
  if (uninstall) {
    fs.rmSync(SKILL_DST, { recursive: true, force: true });
    log('скилл game-status удалён');
    return;
  }
  fs.mkdirSync(SKILL_DST, { recursive: true });
  for (const f of fs.readdirSync(SKILL_SRC)) {
    const from = path.join(SKILL_SRC, f), to = path.join(SKILL_DST, f);
    // в тексте скилла путь к репортёру этой машины
    if (/\.md$/i.test(f)) fs.writeFileSync(to, fs.readFileSync(from, 'utf8').split('{{REPORTER}}').join(REPORTER));
    else fs.copyFileSync(from, to);
  }
  log('скилл установлен: ' + SKILL_DST);
}

// ───────── CLAUDE.md ─────────
function claudeMdBlock() {
  return `${MARK_START}
## GameHelperAI: статус сессии (всегда)

В конце КАЖДОГО хода, последним вызовом инструмента перед финальным сообщением,
сообщай статус сессии в трей-программу (Bash или PowerShell, синтаксис одинаковый):

    node "${REPORTER}" set <needs|done|working|error> "<кратко по-русски, до 100 символов>"

- needs — от меня что-то нужно (ответ, проверка в Unity/браузере, решение); текст — что именно сделать.
- done — всё сделано, от меня ничего не требуется; текст — суть результата.
- working — ход заканчивается, но работа идёт в фоне (сборка, агенты); error — упёрся в ошибку.
- Для done и needs добавляй \`--answer "<1–3 предложения>"\`: это короткий ответ, который я читаю в программе.

Билд для площадки: когда билд собран (или после правок нужен новый), это НЕ done, а
\`set needs "Загрузи билд на <площадка>" --upload "<площадка>" --build "<папка билда>"\` —
задача висит оранжевой, пока я не нажму «Загрузил». Площадку бери из контекста (мои слова,
CLAUDE.md проекта, скилл сборки); если непонятно — спроси до начала сборки.
Подробные правила — в скилле game-status. Не пропускай, даже для коротких ответов.
${MARK_END}`;
}

function setupClaudeMd() {
  let text = fs.existsSync(CLAUDE_MD) ? fs.readFileSync(CLAUDE_MD, 'utf8') : '';
  const re = new RegExp(`\\n*${MARK_START}[\\s\\S]*?${MARK_END}\\n*`, 'g');
  text = text.replace(re, '\n');
  if (!uninstall) text = text.replace(/\s*$/, '') + '\n\n' + claudeMdBlock() + '\n';
  else text = text.replace(/\s*$/, '') + '\n';
  fs.writeFileSync(CLAUDE_MD, text);
  log(uninstall ? 'правило убрано из CLAUDE.md' : 'правило добавлено в ' + CLAUDE_MD);
}

// ───────── shortcuts ─────────
function shortcutPaths() {
  const ps = 'Write-Output ([Environment]::GetFolderPath("Desktop")); Write-Output ([Environment]::GetFolderPath("Programs"))';
  const [desktop, programs] = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps]).toString().trim().split(/\r?\n/);
  const dirs = [desktop, programs, APP_DIR]; // APP_DIR — запуск прямо из папки программы
  return {
    links: dirs.map(d => path.join(d, 'GameHelperAI.lnk')),
    legacy: dirs.map(d => path.join(d, 'Claude Game Helper.lnk')), // ярлыки под старым именем
  };
}

function setupShortcuts() {
  const { links, legacy } = shortcutPaths();
  legacy.forEach(l => fs.rmSync(l, { force: true }));
  if (uninstall) {
    links.forEach(l => fs.rmSync(l, { force: true }));
    log('ярлыки удалены');
    return;
  }
  fs.mkdirSync(path.dirname(ICON), { recursive: true });
  fs.writeFileSync(ICON, icons.appIconICO());
  fs.writeFileSync(path.join(APP_DIR, 'assets', 'icon.png'), icons.appIconPNG(256));
  if (!fs.existsSync(ELECTRON)) throw new Error('Не найден electron.exe — сначала выполни npm install');
  for (const lnk of links) {
    const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}');` +
      `$s.TargetPath='${ELECTRON}';$s.Arguments='"${APP_DIR}"';$s.WorkingDirectory='${APP_DIR}';` +
      `$s.IconLocation='${ICON},0';$s.Description='Статусы AI-сессий по проектам';$s.Save()`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps]);
    log('ярлык: ' + lnk);
  }
}

console.log(uninstall ? 'Удаление GameHelperAI…' : 'Установка GameHelperAI…');
setupHooks();
setupSkill();
setupClaudeMd();
setupShortcuts();
console.log(uninstall
  ? 'Готово. Автозапуск выключается в меню трея до удаления (или в «Автозагрузке» Windows).'
  : 'Готово. Запусти «GameHelperAI» с рабочего стола или из меню Пуск.');
