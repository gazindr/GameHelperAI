'use strict';
/*
 * Подключение GameHelperAI к AI-агентам: Claude Code, Codex, Cursor.
 *
 * Для каждого агента: хуки (статусы ставятся сами), инструкция «в конце хода сообщай статус»
 * и скилл game-status. Всё обратимо: disconnect() убирает только наше.
 *
 * Репортёр копируется в ~/.claude-game-helper/bin/cgh.js — постоянный адрес, который не
 * меняется при обновлениях и переносе папки программы. Рядом лежит cgh.cmd: запускает
 * репортёр через Node.js, а если Node.js нет — через саму программу (ELECTRON_RUN_AS_NODE).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const HOME = process.env.CGH_AGENT_HOME || os.homedir(); // CGH_AGENT_HOME — для проверок на подменённой папке
const APP_DIR = path.resolve(__dirname, '..');
const ROOT = process.env.CGH_HOME || path.join(HOME, '.claude-game-helper');
const BIN = path.join(ROOT, 'bin');
const APP_NAME = 'GameHelperAI';
const MARK_START = '<!-- claude-game-helper:start -->';
const MARK_END = '<!-- claude-game-helper:end -->';
const fwd = p => p.replace(/\\/g, '/');

/** Собранная версия: <папка>/GameHelperAI.exe + <папка>/resources/app/… */
const IS_PACKAGED = path.basename(path.dirname(APP_DIR)).toLowerCase() === 'resources';
const APP_EXE = IS_PACKAGED
  ? path.join(APP_DIR, '..', '..', APP_NAME + '.exe')
  : path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');

// ───────── файлы ─────────
function readText(f) { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }
function readJson(f) { const t = readText(f); if (t == null) return null; try { return JSON.parse(t.replace(/^\uFEFF/, '') || '{}'); } catch { return undefined; } }
/** Пишет, только если содержимое изменилось (Codex просит заново доверять изменённым хукам). */
function writeIfChanged(f, text) {
  if (readText(f) === text) return false;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const bak = f + '.bak-gamehelper';
  if (fs.existsSync(f) && !fs.existsSync(bak)) fs.copyFileSync(f, bak);
  fs.writeFileSync(f, text);
  return true;
}

// ───────── среда запуска репортёра ─────────
/** Node.js: { path, onPath } — onPath, если его можно звать просто «node». */
function findNode() {
  if (process.env.CGH_NO_NODE) return null; // для проверки варианта без Node.js
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
  for (const d of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const p = path.join(d.replace(/"/g, ''), exe);
    if (isFile(p)) return { path: p, onPath: true };
  }
  if (!process.versions.electron && /node(\.exe)?$/i.test(process.execPath)) return { path: process.execPath, onPath: false };
  const pf = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', exe);
  return isFile(pf) ? { path: pf, onPath: false } : null;
}

let nodeCache;
function nodePath() { if (nodeCache === undefined) nodeCache = findNode(); return nodeCache; }

/**
 * Команда, которой вызывают репортёр (без аргументов).
 * Для хуков — полный путь к node.exe (у хуков может быть другой PATH),
 * для инструкций — короткое «node "…"», которое одинаково работает в Bash и PowerShell.
 */
function runtimeCmd({ hooks = false } = {}) {
  const node = nodePath();
  const js = fwd(path.join(BIN, 'cgh.js'));
  if (!node) return `"${fwd(path.join(BIN, 'cgh.cmd'))}"`;
  return node.onPath && !hooks ? `node "${js}"` : `"${fwd(node.path)}" "${js}"`;
}

/** Кладёт свежий репортёр и cgh.cmd в ~/.claude-game-helper/bin. */
function syncRuntime() {
  fs.mkdirSync(BIN, { recursive: true });
  const src = readText(path.join(APP_DIR, 'reporter', 'cgh.js'));
  if (src) writeIfChanged(path.join(BIN, 'cgh.js'), src);
  const node = nodePath();
  const cmd = node
    ? `@echo off\r\n"${node.path}" "%~dp0cgh.js" %*\r\n`
    : `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${APP_EXE}" "%~dp0cgh.js" %*\r\n`;
  writeIfChanged(path.join(BIN, 'cgh.cmd'), cmd);
  // правило для агентов без файла общих правил (Cursor): репортёр отдаёт его в начале сессии
  writeIfChanged(path.join(BIN, 'instructions.md'), instructions().split('\n').filter(l => !l.includes('claude-game-helper:')).join('\n').trim() + '\n');
}

const isOurs = cmd => typeof cmd === 'string' && /cgh\.(js|cmd)/.test(cmd);

// ───────── инструкция и скилл ─────────
function instructions() {
  const CGH = runtimeCmd();
  return `${MARK_START}
## ${APP_NAME}: статус сессии (всегда)

В конце КАЖДОГО хода, последней командой перед финальным сообщением,
сообщай статус сессии в трей-программу ${APP_NAME} (Bash или PowerShell${CGH.startsWith('"') ? '; в PowerShell перед командой поставь `&`' : ', синтаксис одинаковый'}):

    ${CGH} set <needs|done|working|error> "<кратко по-русски, до 100 символов>" --answer "<1–3 предложения>"

- needs — от меня что-то нужно (ответ, проверка, решение); текст — что именно сделать.
- done — всё сделано, от меня ничего не требуется; текст — суть результата.
- working — ход заканчивается, но работа идёт в фоне (сборка, агенты); error — упёрся в ошибку.
- \`--answer\` — короткий ответ, который я читаю в программе вместо всего сообщения.

Билд для площадки: когда билд собран, это НЕ done. Сначала автозагрузка в черновик:
\`${CGH} upload <yandex|crazygames|poki|playgama|mcplay> "<билд>"\`. Получилось (код 0) →
\`set needs "Отправь билд на модерацию на <площадка>"\`. Не получилось (код 1) →
\`set needs "Загрузи билд на <площадка>" --upload "<площадка>" --build "<папка билда>"\` с причиной в --answer.
На модерацию сам не отправляй. Площадку бери из контекста (мои слова, инструкции проекта,
скилл сборки); если непонятно — спроси до начала сборки.
Подробные правила — в скилле game-status. Не пропускай, даже для коротких ответов.
${MARK_END}`;
}

function setBlock(file, on) {
  let text = readText(file) || '';
  const re = new RegExp(`\\n*${MARK_START}[\\s\\S]*?${MARK_END}\\n*`, 'g');
  text = text.replace(re, '\n').replace(/\s*$/, '');
  text = on ? (text ? text + '\n\n' : '') + instructions() + '\n' : (text ? text + '\n' : '');
  if (!on && !readText(file)) return;
  writeIfChanged(file, text);
}

function skillText() {
  const src = readText(path.join(APP_DIR, 'skill', 'game-status', 'SKILL.md')) || '';
  return src.split('{{CGH}}').join(runtimeCmd())
    .split('{{REPORTER}}').join(fwd(path.join(BIN, 'cgh.js')));
}
function setSkill(dir, on) {
  const dst = path.join(dir, 'game-status');
  if (!on) { fs.rmSync(dst, { recursive: true, force: true }); return; }
  writeIfChanged(path.join(dst, 'SKILL.md'), skillText());
}

// ───────── агенты ─────────
const C = {
  claudeDir: path.join(HOME, '.claude'),
  codexDir: process.env.CODEX_HOME || path.join(HOME, '.codex'),
  cursorDir: path.join(HOME, '.cursor'),
};

/** Хуки в формате Claude Code / Codex: событие → [{matcher?, hooks:[{type,command,timeout}]}] */
function mergeGroupHooks(hooks, events, command, on, timeouts = {}) {
  for (const ev of Object.keys(hooks)) {
    hooks[ev] = (hooks[ev] || []).map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !isOurs(h.command)) }))
      .filter(g => g.hooks.length);
    if (!hooks[ev].length) delete hooks[ev];
  }
  if (!on) return hooks;
  for (const [ev, matcher] of events) {
    const h = { type: 'command', command, timeout: timeouts[ev] || 10 };
    (hooks[ev] = hooks[ev] || []).push(matcher ? { matcher, hooks: [h] } : { hooks: [h] });
  }
  return hooks;
}

const AGENTS = {
  claude: {
    title: 'Claude Code',
    detect: () => fs.existsSync(C.claudeDir),
    settings: () => path.join(C.claudeDir, 'settings.json'),
    connected() {
      const s = readJson(this.settings()) || {};
      return Object.values(s.hooks || {}).some(gs => (gs || []).some(g => (g.hooks || []).some(h => isOurs(h.command))));
    },
    apply(on) {
      const f = this.settings();
      const s = readJson(f);
      if (s === undefined) throw new Error('Не получается прочитать ' + f + ' (ошибка в JSON)');
      const obj = s || {};
      obj.hooks = mergeGroupHooks(obj.hooks || {}, [
        ['SessionStart'], ['UserPromptSubmit'], ['PreToolUse', 'AskUserQuestion|ExitPlanMode'],
        ['PostToolUse', '*'], ['Notification'], ['Stop'], ['SessionEnd'],
      ], runtimeCmd({ hooks: true }) + ' hook', on);
      if (!Object.keys(obj.hooks).length) delete obj.hooks;
      writeIfChanged(f, JSON.stringify(obj, null, 2) + '\n');
      setBlock(path.join(C.claudeDir, 'CLAUDE.md'), on);
      setSkill(path.join(C.claudeDir, 'skills'), on);
    },
  },
  codex: {
    title: 'Codex',
    note: 'В Codex один раз открой /hooks и разреши хуки GameHelperAI — без этого Codex их не запускает.',
    detect: () => fs.existsSync(C.codexDir),
    file: () => path.join(C.codexDir, 'hooks.json'),
    connected() {
      const s = readJson(this.file()) || {};
      return Object.values(s.hooks || {}).some(gs => (gs || []).some(g => (g.hooks || []).some(h => isOurs(h.command))));
    },
    apply(on) {
      const f = this.file();
      const s = readJson(f);
      if (s === undefined) throw new Error('Не получается прочитать ' + f + ' (ошибка в JSON)');
      const obj = s || {};
      obj.hooks = mergeGroupHooks(obj.hooks || {}, [
        ['SessionStart'], ['UserPromptSubmit'], ['PermissionRequest'], ['PostToolUse'], ['Stop'], ['SessionEnd'],
      ], runtimeCmd({ hooks: true }) + ' hook --agent codex', on, { SessionEnd: 3 }); // Codex не даёт SessionEnd больше 3 с
      if (on || s) writeIfChanged(f, JSON.stringify(obj, null, 2) + '\n');
      setBlock(path.join(C.codexDir, 'AGENTS.md'), on);
      setSkill(path.join(C.codexDir, 'skills'), on);
    },
  },
  cursor: {
    title: 'Cursor',
    note: 'Cursor подхватит хуки сам; если статусы не появились — перезапусти Cursor.',
    detect: () => fs.existsSync(C.cursorDir),
    file: () => path.join(C.cursorDir, 'hooks.json'),
    connected() {
      const s = readJson(this.file()) || {};
      return Object.values(s.hooks || {}).some(list => (list || []).some(h => isOurs(h.command)));
    },
    apply(on) {
      const f = this.file();
      const s = readJson(f);
      if (s === undefined) throw new Error('Не получается прочитать ' + f + ' (ошибка в JSON)');
      const obj = s || {};
      obj.version = obj.version || 1;
      obj.hooks = obj.hooks || {};
      for (const ev of Object.keys(obj.hooks)) {
        obj.hooks[ev] = (obj.hooks[ev] || []).filter(h => !isOurs(h.command));
        if (!obj.hooks[ev].length) delete obj.hooks[ev];
      }
      if (!on && !s) return;
      if (on) {
        // на Windows Cursor запускает команды через PowerShell — отсюда «&»
        const command = (process.platform === 'win32' ? '& ' : '') + runtimeCmd({ hooks: true }) + ' hook --agent cursor';
        for (const ev of ['sessionStart', 'beforeSubmitPrompt', 'postToolUse', 'afterAgentResponse', 'stop', 'sessionEnd']) {
          (obj.hooks[ev] = obj.hooks[ev] || []).push({ command, timeout: 10 });
        }
      }
      writeIfChanged(f, JSON.stringify(obj, null, 2) + '\n');
      setSkill(path.join(C.cursorDir, 'skills'), on);
    },
  },
};

function status() {
  return Object.entries(AGENTS).map(([id, a]) => {
    let connected = false;
    try { connected = a.connected(); } catch {}
    return { id, title: a.title, installed: a.detect(), connected, note: a.note || '' };
  });
}

function connect(id) { syncRuntime(); AGENTS[id].apply(true); }
function disconnect(id) { AGENTS[id].apply(false); }

/** При запуске и после обновления: свежий репортёр и тексты у подключённых агентов. */
function refresh() {
  syncRuntime();
  const out = [];
  for (const [id, a] of Object.entries(AGENTS)) {
    try { if (a.connected()) { a.apply(true); out.push(id); } } catch (e) { console.error('refresh ' + id + ':', e.message); }
  }
  return out;
}

// ───────── ярлыки ─────────
function shortcutDirs() {
  const ps = 'Write-Output ([Environment]::GetFolderPath("Desktop")); Write-Output ([Environment]::GetFolderPath("Programs"))';
  const [desktop, programs] = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps]).toString().trim().split(/\r?\n/);
  return IS_PACKAGED ? [desktop, programs] : [desktop, programs, APP_DIR];
}

function setShortcuts(on) {
  if (process.platform !== 'win32') return [];
  const dirs = shortcutDirs();
  const links = dirs.map(d => path.join(d, APP_NAME + '.lnk'));
  dirs.forEach(d => fs.rmSync(path.join(d, 'Claude Game Helper.lnk'), { force: true })); // старое имя
  if (!on) { links.forEach(l => fs.rmSync(l, { force: true })); return []; }
  const icon = path.join(APP_DIR, 'assets', 'icon.ico');
  const args = IS_PACKAGED ? '' : `"${APP_DIR}"`;
  const q = s => String(s).replace(/'/g, "''");
  for (const lnk of links) {
    const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${q(lnk)}');` +
      `$s.TargetPath='${q(APP_EXE)}';$s.Arguments='${q(args)}';$s.WorkingDirectory='${q(path.dirname(APP_EXE))}';` +
      `$s.IconLocation='${q(icon)},0';$s.Description='Статусы AI-сессий по проектам';$s.Save()`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps]);
  }
  return links;
}

module.exports = {
  APP_DIR, APP_EXE, IS_PACKAGED, BIN, AGENTS, status, connect, disconnect, refresh,
  syncRuntime, runtimeCmd, instructions, setShortcuts,
};
