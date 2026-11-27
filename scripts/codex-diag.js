'use strict';
/**
 * Диагностика: почему от Codex не приходят уведомления GameHelperAI.
 * Запуск:  node codex-diag.js
 * Ничего не меняет в настройках Codex. Создаёт одну тестовую карточку «codex-diag»
 * в GameHelperAI (через 8 с удаляет) — должно прийти уведомление «Готово».
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOME = os.homedir();
const CODEX = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CGH = process.env.CGH_HOME || path.join(HOME, '.claude-game-helper');
const SESS = path.join(CGH, 'sessions');
const out = [];
const log = (ok, msg) => { const l = (ok === true ? '[OK]   ' : ok === false ? '[ПЛОХО] ' : '       ') + msg; out.push(l); console.log(l); };
const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
const json = f => { try { return JSON.parse(read(f)); } catch { return null; } };
const ago = t => (t ? Math.round((Date.now() - t) / 60000) + ' мин назад' : '—');
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('=== GameHelperAI ↔ Codex: диагностика ===\n');
  log(null, 'Windows ' + os.release() + ', Node ' + process.version + ', COMSPEC=' + (process.env.ComSpec || '—'));

  // 1. программа запущена
  const alive = json(path.join(CGH, 'app-alive.json'));
  log(!!alive && Date.now() - alive.t < 120000, 'GameHelperAI запущена: ' + (alive ? 'отметка ' + ago(alive.t) : 'нет отметки'));
  const cfg = json(path.join(CGH, 'config.json')) || {};
  log(cfg.notifications !== false, 'Уведомления в программе: ' + (cfg.notifications === false ? 'ВЫКЛЮЧЕНЫ' : 'включены'));
  log(cfg.notifyDone !== false, 'Уведомлять о «Готово»: ' + (cfg.notifyDone === false ? 'ВЫКЛЮЧЕНО' : 'включено'));
  const muted = Object.keys(cfg.muted || {}).filter(k => cfg.muted[k]);
  if (muted.length) log(null, 'Проекты без уведомлений (колокольчик): ' + muted.join(', '));

  // 2. hooks.json
  const hf = path.join(CODEX, 'hooks.json');
  const hooks = json(hf);
  log(!!hooks, 'hooks.json: ' + (hooks ? hf : 'не найден (' + hf + ') — Codex не подключён в программе'));
  const ours = [];
  if (hooks && hooks.hooks) {
    for (const [ev, groups] of Object.entries(hooks.hooks)) {
      (groups || []).forEach((g, gi) => (g.hooks || []).forEach((h, hi) => {
        if (/cgh\.(js|cmd)/.test(h.command || '') || /cgh\.(js|cmd)/.test(h.commandWindows || h.command_windows || '')) ours.push({ ev, gi, hi, h });
      }));
    }
  }
  log(ours.length > 0, 'Хуки GameHelperAI в hooks.json: ' + (ours.map(o => o.ev).join(', ') || 'нет'));
  const cmd = ours.length ? (ours[0].h.commandWindows || ours[0].h.command_windows || ours[0].h.command) : null;
  if (cmd) {
    log(null, 'Команда хука: ' + cmd);
    for (const p of (cmd.match(/"([^"]+)"/g) || []).map(s => s.slice(1, -1))) {
      if (/[\\/]/.test(p)) log(fs.existsSync(p), 'Файл существует: ' + p);
    }
  }

  // 3. config.toml: выключены ли хуки и есть ли доверие
  const toml = read(path.join(CODEX, 'config.toml')) || '';
  const featOff = /^\s*\[features\][\s\S]*?^\s*(hooks|codex_hooks)\s*=\s*false/m.test(toml);
  log(!featOff, 'Хуки в config.toml: ' + (featOff ? 'ВЫКЛЮЧЕНЫ ([features] hooks = false)' : 'не выключены'));
  const stateLines = toml.split(/\r?\n/).filter(l => /hooks\.json/i.test(l) || /trusted_hash|trusted_content_hash|^\s*enabled\s*=/.test(l));
  const trustedKeys = (toml.match(/hooks\.json[^\]"']*:(\w+):\d+:\d+/gi) || []);
  const trustedFor = ev => trustedKeys.some(k => k.toLowerCase().includes(':' + ev.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase() + ':'));
  if (ours.length) {
    const untrusted = ours.filter(o => !trustedFor(o.ev)).map(o => o.ev);
    log(untrusted.length === 0, untrusted.length
      ? 'Не нашёл в config.toml доверия для: ' + untrusted.join(', ') + ' — без него Codex хуки не запускает → в Codex: Settings → Hooks (или /hooks) и разреши хуки GameHelperAI'
      : 'Доверие к хукам GameHelperAI есть в config.toml');
  }
  if (stateLines.length) { log(null, 'Строки о хуках из config.toml:'); stateLines.slice(0, 40).forEach(l => log(null, '   ' + l.trim())); }

  // 4. приходили ли события от Codex раньше
  let sessions = [];
  try { sessions = fs.readdirSync(SESS).filter(f => f.endsWith('.json')).map(f => json(path.join(SESS, f))).filter(Boolean); } catch {}
  const cx = sessions.filter(s => s.agent === 'codex' && !/^codex-diag/.test(s.id)).sort((a, b) => b.updatedAt - a.updatedAt);
  // эти поля ставят только хуки (cgh set их не трогает)
  const hookMarks = s => [s.turnStartedAt && 'UserPromptSubmit', s.lastActivityAt && 'PostToolUse', s.turnEndedAt && 'Stop',
    s.transcript && 'transcript', (s.history || []).some(h => h.status === 'working') && 'working'].filter(Boolean);
  const fromHooks = cx.filter(s => hookMarks(s).length);
  log(fromHooks.length > 0 || !cx.length, 'Сессий Codex, где срабатывали хуки: ' + fromHooks.length + ' (всего карточек Codex: ' + cx.length + ')');
  for (const s of cx.slice(0, 5)) {
    const hist = (s.history || []).slice(-6).map(h => h.status + (h.source ? '/' + h.source : '')).join(' → ');
    log(null, `   ${s.project || '?'} · ${s.status} · ${ago(s.updatedAt)} · src=${s.source} · ended=${!!s.ended}${s.recurring ? ' · recurring' : ''}${s.quiet ? ' · quiet' : ''}`);
    log(null, `      хуки: ${hookMarks(s).join(', ') || 'НЕ БЫЛО'} · история: ${hist || '—'}`);
  }

  // 5. прогон хука так же, как это делает Codex: cmd.exe /C "<команда>", JSON на stdin
  if (cmd) {
    const id = 'codex-diag-' + Date.now().toString(36);
    const cwd = path.join(HOME, 'Documents');
    const run = ev => {
      const input = JSON.stringify({ session_id: id, hook_event_name: ev, cwd, prompt: 'Проверка уведомлений', last_assistant_message: 'Проверка уведомлений Codex прошла.' });
      // ровно как Codex: COMSPEC /C "<команда>" без перекодирования кавычек
      const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/C', `"${cmd}"`], {
        input, timeout: 15000, windowsHide: true, encoding: 'utf8', windowsVerbatimArguments: true,
      });
      if (r.error) return { ok: false, err: r.error.message };
      if (r.status !== 0) return { ok: false, err: 'код ' + r.status + ': ' + String(r.stderr || r.stdout).trim().slice(0, 300) };
      return { ok: true, so: String(r.stdout || '').trim() };
    };
    console.log('\nПрогоняю хук как Codex (должно прийти уведомление «Готово»)...');
    const r1 = run('SessionStart'); await sleep(1500);
    const r2 = run('UserPromptSubmit'); await sleep(2500);
    const r3 = run('Stop');
    for (const [n, r] of [['SessionStart', r1], ['UserPromptSubmit', r2], ['Stop', r3]]) {
      log(r.ok, `Хук ${n}: ${r.ok ? 'выполнился' + (r.so ? ' (вывод: ' + r.so.slice(0, 80) + ')' : '') : 'ОШИБКА: ' + r.err}`);
    }
    const rec = json(path.join(SESS, id + '.json'));
    log(!!rec && rec.status === 'done', 'Карточка теста: ' + (rec ? rec.status + ' — ' + rec.text : 'не появилась'));
    await sleep(8000);
    try { fs.unlinkSync(path.join(SESS, id + '.json')); } catch {}
  }

  const file = path.join(os.tmpdir(), 'codex-diag.txt');
  fs.writeFileSync(file, out.join('\n') + '\n');
  console.log('\nГотово. Пришло ли уведомление «Готово» от «Documents»? Пришли этот текст или файл: ' + file);
})();
