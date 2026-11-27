'use strict';
// Связь с приложением Claude (вкладка Code): по номеру сессии из транскрипта находит
// её номер в приложении (local_…) и открывает её ссылкой claude://code/continue?session=local_…
//
// Приложение хранит свои сессии в claude-code-sessions/<аккаунт>/<орг>/local_<id>.json,
// в начале каждого файла есть "cliSessionId" — тот же id, что у транскрипта и хуков.
const fs = require('fs');
const path = require('path');
const os = require('os');

const RESCAN_MS = 20 * 1000;
const LOCAL_RE = /^local_[A-Za-z0-9-]{1,64}$/;

let map = new Map();   // cliSessionId → local_…
let fileMtime = new Map(); // файл → mtime, чтобы не перечитывать неизменённые
let scannedAt = 0;

function roots() {
  const out = [];
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  // версия из Microsoft Store (MSIX) хранит данные в Claude-Data/<пакет>
  try {
    for (const d of fs.readdirSync(path.join(local, 'Claude-Data'))) out.push(path.join(local, 'Claude-Data', d, 'claude-code-sessions'));
  } catch {}
  out.push(path.join(roaming, 'Claude', 'claude-code-sessions'));
  out.push(path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'));
  return out.filter(p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
}

function readHead(file, bytes = 4096) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.slice(0, n).toString('utf8');
  } catch { return ''; }
}

function scan() {
  const next = new Map();
  const nextMtime = new Map();
  const walk = (dir, depth) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) { if (depth < 3 && !it.name.startsWith('deleted_')) walk(p, depth + 1); continue; }
      if (!/^local_.+\.json$/.test(it.name)) continue;
      const localId = it.name.slice(0, -5);
      let mt = 0; try { mt = fs.statSync(p).mtimeMs; } catch {}
      nextMtime.set(p, mt);
      if (fileMtime.get(p) === mt) {
        // файл не менялся — берём прошлые сопоставления
        for (const [cli, loc] of map) if (loc === localId) next.set(cli, loc);
        continue;
      }
      const head = readHead(p);
      if (/"isArchived":true/.test(head)) continue;
      const m = head.match(/"cliSessionId":"([0-9a-f-]{36})"/);
      if (m) next.set(m[1], localId);
      const prev = head.match(/"previousCliSessionIds":\[([^\]]*)\]/);
      if (prev) for (const id of prev[1].match(/[0-9a-f-]{36}/g) || []) if (!next.has(id)) next.set(id, localId);
    }
  };
  for (const r of roots()) walk(r, 0);
  map = next;
  fileMtime = nextMtime;
  scannedAt = Date.now();
}

/** Номер сессии в приложении Claude или null (сессия из терминала, удалена, в архиве). */
function desktopId(cliSessionId, { force = false } = {}) {
  if (!cliSessionId) return null;
  if (force || (!map.has(cliSessionId) && Date.now() - scannedAt > RESCAN_MS) || !scannedAt) scan();
  return map.get(cliSessionId) || null;
}

function deepLink(localId) {
  return LOCAL_RE.test(localId || '') ? 'claude://code/continue?session=' + localId : null;
}

module.exports = { desktopId, deepLink, scan };
