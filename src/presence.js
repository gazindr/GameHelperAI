'use strict';
/*
 * «Ты за работой или отошёл». Работа = мышь или клавиатура в окне Unity, Claude (Codex, Cursor) или этой программы.
 * Сидишь в браузере, игре, мессенджере — для программы ты «отошёл»: через 5 минут без работы
 * Telegram начинает присылать сообщения.
 *
 * Активное окно узнаёт фоновый PowerShell (раз в 2 секунды: процесс окна на переднем плане и сколько
 * миллисекунд не было ввода). Если он не запустился — запасной вариант: просто бездействие системы.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { powerMonitor, BrowserWindow } = require('electron');

const POLL_MS = 2000;
// Учёт рабочего времени (окно «Статистика»): секунда идёт, пока на переднем плане Unity / агент / программа
// и мышь или клавиатура трогались не больше READ_MS назад — читать код или ответ ИИ тоже работа.
const READ_MS = 2 * 60 * 1000;
const STATS_FILE = path.join(process.env.CGH_HOME || path.join(os.homedir(), '.claude-game-helper'), 'worktime.json');
const STATS_KEEP_DAYS = 400;
const dayKey = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// процессы, работа в которых считается «я за работой» (имя процесса без .exe, в нижнем регистре)
const WORK = [
  { re: /^unity( hub)?$/, name: 'Unity' },
  { re: /^claude$/, name: 'Claude' },
  { re: /^codex$/, name: 'Codex' },
  { re: /^cursor$/, name: 'Cursor' },
];

const PS = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class CghFg {
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p);
  public static uint Pid() { uint pid = 0; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return pid; }
  public static uint Idle() { var l = new LII(); l.cbSize = (uint)Marshal.SizeOf(l); GetLastInputInfo(ref l); return (uint)Environment.TickCount - l.dwTime; }
}
'@
while ($true) {
  $p = [CghFg]::Pid(); $n = ''
  if ($p) { $n = (Get-Process -Id $p).ProcessName }
  [Console]::Out.WriteLine("$p|$([CghFg]::Idle())|$n")
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds ${POLL_MS}
}
`;

class Presence {
  constructor() {
    this.lastWorkAt = Date.now(); // при запуске считаем, что ты рядом (только что включил компьютер или программу)
    this.lastApp = '';
    this.fg = '';                 // что сейчас на переднем плане
    this.lastLineAt = 0;
    this.child = null;
    this.stopped = false;
    this.restarts = 0;
    this.lastTickAt = 0;
    this.dirty = false;
    this.days = {}; // 'YYYY-MM-DD' → { Unity: сек, Claude: сек, … }
    try { this.days = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')).days || {}; } catch {}
  }

  start() {
    if (!this.flushTimer) this.flushTimer = setInterval(() => this.flush(), 60000);
    if (process.platform !== 'win32' || this.child) return;
    const enc = Buffer.from(PS, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { this.line(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    const again = () => {
      if (this.child !== child) return;
      this.child = null;
      if (!this.stopped && this.restarts++ < 20) setTimeout(() => this.start(), 15000);
    };
    child.on('exit', again);
    child.on('error', again);
  }

  stop() {
    this.stopped = true;
    this.flush();
    if (this.child) { try { this.child.kill(); } catch {} this.child = null; }
  }

  line(l) {
    const m = l.match(/^(\d+)\|(\d+)\|(.*)$/);
    if (!m) return;
    const pid = +m[1], idleMs = +m[2], proc = m[3].trim().toLowerCase();
    this.lastLineAt = Date.now();
    let name = '';
    if (pid && pid === process.pid) name = 'GameHelperAI';
    else {
      const w = WORK.find(x => x.re.test(proc));
      if (w) name = w.name;
      else if (BrowserWindow.getFocusedWindow()) name = 'GameHelperAI';
    }
    this.fg = name || proc;
    const now = Date.now();
    // ввод был с прошлого опроса, и окно — рабочее
    if (name && idleMs < POLL_MS + 1500) { this.lastWorkAt = now; this.lastApp = name; }
    // время работы: сколько прошло с прошлого опроса (не больше двух интервалов — компьютер мог спать)
    const dt = this.lastTickAt ? Math.min(now - this.lastTickAt, POLL_MS * 2) : 0;
    this.lastTickAt = now;
    if (name && idleMs < READ_MS && dt > 0) {
      const d = this.days[dayKey(now)] || (this.days[dayKey(now)] = {});
      d[name] = Math.round(((d[name] || 0) + dt / 1000) * 10) / 10;
      this.dirty = true;
    }
  }

  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    const keys = Object.keys(this.days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - STATS_KEEP_DAYS))) delete this.days[k];
    try {
      const tmp = STATS_FILE + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ days: this.days }));
      fs.renameSync(tmp, STATS_FILE);
    } catch (e) { this.dirty = true; console.error('worktime', e.message); }
  }

  /** Последние n дней (с сегодняшним), старые первыми: [{ date, apps: { Unity: сек, … } }]. */
  stats(n = 30) {
    const out = [];
    const now = new Date();
    for (let i = n - 1; i >= 0; i--) {
      const t = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12).getTime();
      const k = dayKey(t);
      out.push({ date: k, apps: Object.assign({}, this.days[k] || {}) });
    }
    return out;
  }

  /** Помощник с окнами жив — иначе судим по бездействию системы. */
  live() { return Date.now() - this.lastLineAt < POLL_MS * 5; }

  /** Ты не работал в Unity / Claude / программе последние sec секунд. */
  isAway(sec) {
    if (!this.live()) {
      try { return powerMonitor.getSystemIdleState(sec) !== 'active'; } catch { return false; }
    }
    return Date.now() - this.lastWorkAt >= sec * 1000;
  }

  publicState() {
    return { live: this.live(), lastWorkAt: this.lastWorkAt, lastApp: this.lastApp, fg: this.fg };
  }
}

module.exports = { Presence, WORK };
