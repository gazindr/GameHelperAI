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
// Рабочие сайты по умолчанию (меняются в окне «Статистика»). Правило — сайт с поддоменами,
// можно с началом пути: «yandex.ru/games/console».
const DEFAULT_SITES = ['github.com', 'claude.ai', 'chatgpt.com', 'docs.unity3d.com', 'assetstore.unity.com',
  'yandex.ru/games/console', 'localhost', '127.0.0.1'];
const TAB_FRESH_MS = 3 * 60 * 1000; // расширение повторяет активную вкладку раз в минуту; молчит дольше — не знаем
const BROWSERS = /^chrome$/;
const dayKey = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// процессы, работа в которых считается «я за работой» (имя процесса без .exe, в нижнем регистре)
const WORK = [
  { re: /^unity( hub)?$/, name: 'Unity' },
  { re: /^claude$/, name: 'Claude' },
  { re: /^(codex|chatgpt)$/, name: 'Codex' }, // приложение Codex для Windows — это окно ChatGPT.exe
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

/** «https://www.GitHub.com/x/» → «github.com/x»; не похоже на сайт → ''. */
function normSite(s) {
  const t = String(s || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  return /^[a-z0-9.-]+(:\d+)?(\/[^\s]*)?$/.test(t) && /[a-z0-9]/.test(t) ? t.slice(0, 120) : '';
}

/** Вкладка подходит под правило: тот же сайт или его поддомен, и путь начинается так же. */
function siteMatch(rule, host, path) {
  const i = rule.indexOf('/');
  const rh = (i < 0 ? rule : rule.slice(0, i)).replace(/:\d+$/, ''), rp = i < 0 ? '' : rule.slice(i);
  const h = String(host || '').replace(/^www\./, '');
  if (!(h === rh || h.endsWith('.' + rh))) return false;
  return !rp || String(path || '').toLowerCase().startsWith(rp);
}

class Presence {
  /** @param o.sites () => список рабочих сайтов (правила) */
  constructor(o = {}) {
    this.sitesOf = o.sites || (() => DEFAULT_SITES);
    this.tabs = {};             // профиль Chrome → { focused, host, path, at } — только в памяти
    this.otherSites = new Map(); // нерабочие сайты, где ты сидел сегодня, → секунды (только в памяти, для «сделать рабочим»)
    this.site = '';             // рабочий сайт, который сейчас на экране
    this.lastWorkAt = Date.now(); // при запуске считаем, что ты рядом (только что включил компьютер или программу)
    this.inputAt = 0;             // когда последний раз реально трогал рабочее окно (без допущения при запуске)
    this.lastApp = '';
    this.fg = '';                 // что сейчас на переднем плане
    this.lastLineAt = 0;
    this.child = null;
    this.stopped = false;
    this.restarts = 0;
    this.lastTickAt = 0;
    this.dirty = false;
    this.days = {};  // 'YYYY-MM-DD' → { Unity: сек, Claude: сек, Браузер: сек, … }
    this.sites = {}; // 'YYYY-MM-DD' → { 'github.com': сек } — только рабочие сайты
    try { const j = JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')); this.days = j.days || {}; this.sites = j.sites || {}; } catch {}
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
    let name = '', site = '', other = '';
    const now = Date.now();
    if (pid && pid === process.pid) name = 'GameHelperAI';
    else {
      const w = WORK.find(x => x.re.test(proc));
      if (w) name = w.name;
      else if (BrowserWindow.getFocusedWindow()) name = 'GameHelperAI';
      else if (BROWSERS.test(proc)) {
        // браузер: работа, если активная вкладка — рабочий сайт (её присылает расширение-мост)
        const tab = this.activeTab(now);
        if (tab && tab.host) {
          const rule = this.workRule(tab.host, tab.path);
          if (rule) { name = 'Браузер'; site = rule; } // в статистику — правило («github.com»), не поддомен
          else other = tab.host.replace(/^www\./, '');
        }
      }
    }
    this.fg = name || proc;
    this.site = site;
    // ввод был с прошлого опроса, и окно — рабочее
    if (name && idleMs < POLL_MS + 1500) { this.lastWorkAt = now; this.inputAt = now - idleMs; this.lastApp = name; }
    // время работы: сколько прошло с прошлого опроса (не больше двух интервалов — компьютер мог спать)
    const dt = this.lastTickAt ? Math.min(now - this.lastTickAt, POLL_MS * 2) : 0;
    this.lastTickAt = now;
    if (name && idleMs < READ_MS && dt > 0) {
      const k = dayKey(now);
      const d = this.days[k] || (this.days[k] = {});
      d[name] = Math.round(((d[name] || 0) + dt / 1000) * 10) / 10;
      if (site) { const s = this.sites[k] || (this.sites[k] = {}); s[site] = Math.round(((s[site] || 0) + dt / 1000) * 10) / 10; }
      this.dirty = true;
    }
    if (other && idleMs < READ_MS && dt > 0) {
      if (this.otherDay !== dayKey(now)) { this.otherDay = dayKey(now); this.otherSites.clear(); }
      this.otherSites.set(other, (this.otherSites.get(other) || 0) + dt / 1000);
      if (this.otherSites.size > 60) this.otherSites.delete(this.otherSites.keys().next().value);
    }
  }

  /** Расширение в Chrome: какая вкладка активна в окне, где ты сейчас (адрес не сохраняется). */
  setTab(profile, b) {
    const host = String((b && b.host) || '').toLowerCase().slice(0, 120);
    this.tabs[String(profile || '')] = {
      focused: !!(b && b.focused), host: /^[a-z0-9.-]*$/.test(host) ? host : '',
      path: String((b && b.path) || '').slice(0, 200), at: Date.now(),
    };
  }

  /** Активная вкладка окна Chrome, в котором фокус (если профилей несколько — свежая). */
  activeTab(now = Date.now()) {
    let best = null;
    for (const t of Object.values(this.tabs)) {
      if (!t.focused || now - t.at > TAB_FRESH_MS) continue;
      if (!best || t.at > best.at) best = t;
    }
    return best;
  }

  /** Правило из списка рабочих сайтов, под которое подходит вкладка (самое точное), или ''. */
  workRule(host, path) {
    return (this.sitesOf() || []).filter(r => siteMatch(r, host, path)).sort((a, b) => b.length - a.length)[0] || '';
  }

  isWorkSite(host, path) { return !!this.workRule(host, path); }

  /** Есть ли связь с расширением (видно, что делается в браузере). */
  browserLive() { return Object.values(this.tabs).some(t => Date.now() - t.at < TAB_FRESH_MS); }

  flush() {
    if (!this.dirty) return;
    this.dirty = false;
    const keys = Object.keys(this.days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - STATS_KEEP_DAYS))) delete this.days[k];
    try {
      const tmp = STATS_FILE + '.' + process.pid + '.tmp';
      for (const k of Object.keys(this.sites)) if (!this.days[k]) delete this.sites[k];
      fs.writeFileSync(tmp, JSON.stringify({ days: this.days, sites: this.sites }));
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
      out.push({ date: k, apps: Object.assign({}, this.days[k] || {}), sites: Object.assign({}, this.sites[k] || {}) });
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

  /** После момента t ты работал (мышь или клавиатура в рабочем окне) — значит, видел, что пришло. */
  workedSince(t) {
    if (!this.live()) {
      try { return powerMonitor.getSystemIdleTime() * 1000 < Date.now() - t; } catch { return false; }
    }
    return this.inputAt > t;
  }

  publicState() {
    return { live: this.live(), lastWorkAt: this.lastWorkAt, lastApp: this.lastApp, fg: this.fg };
  }
}

/** Для окна «Статистика»: рабочие сайты, что на экране сейчас и какие сайты можно сделать рабочими. */
Presence.prototype.browserState = function () {
  const tab = this.activeTab();
  const cur = tab && tab.host ? { host: tab.host.replace(/^www\./, ''), work: this.isWorkSite(tab.host, tab.path) } : null;
  const other = [...this.otherSites.entries()].filter(([h, sec]) => sec >= 60 && !this.isWorkSite(h, ''))
    .sort((a, b) => b[1] - a[1]).slice(0, 6).map(([host, sec]) => ({ host, sec: Math.round(sec) }));
  return { live: this.browserLive(), sites: this.sitesOf() || [], current: cur, other };
};

module.exports = { Presence, WORK, DEFAULT_SITES, normSite, siteMatch };
