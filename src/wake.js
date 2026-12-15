'use strict';
// Голосовые команды с кодовым словом: программа всё время слушает микрофон и ждёт слово,
// которое пользователь сам выбрал в настройках («ГеймХелпер», «Крейз»…).
//   «<слово>, в проекте спейс раннер собери билд» → проект SpaceRunner → задача Claude / Codex.
//
// Слушает офлайн: Vosk (vosk-browser, WebAssembly) с маленькой русской моделью в скрытом окне
// renderer/listener.html. Наружу не уходит ничего, пока не прозвучит кодовое слово; после него
// звук одной фразы с командой распознаётся точно через Whisper (тот же ключ, что для голосовых в Telegram).
//
// Файлы (≈50 МБ) скачиваются один раз при включении в ~/.claude-game-helper/voice и проверяются по SHA-256.
const { app, BrowserWindow, ipcMain, net } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const R = require('../reporter/cgh');
const { matchWake, stripWake } = require('./commands');
const stt = require('./stt');

const DIR = path.join(R.ROOT, 'voice');
const FILES = {
  vosk: {
    url: 'https://cdn.jsdelivr.net/npm/vosk-browser@0.0.8/dist/vosk.js',
    sha256: '29504515526e974f4cb053cf08811c4de5fb2a74007c0a5a957db50eaa8d5d0c', size: 5804767, file: 'vosk.js',
  },
  model: {
    url: 'https://alphacephei.com/vosk/models/vosk-model-small-ru-0.22.zip',
    sha256: '961d5ff98a17f4aa6de69864d0aa71fa5bac682301d2b5d17a3f24c5c99a46d4', size: 46236750, file: 'model.zip',
  },
};
const MODEL_TGZ = path.join(DIR, 'model.tar.gz');
const DEFAULT_WORD = 'ГеймХелпер';
const AWAIT_MS = 8000;   // после одного кодового слова ждём команду столько
const TRAIN_N = 3;
// Vosk (WebAssembly) копит память, пока слушает, и не отдаёт её: за часы слушатель дорастает до гигабайтов.
// Освобождает её только новое окно. После загрузки модели слушатель занимает ≈400–500 МБ.
const MEM_LIMIT_MB = 900;    // выше — пересоздаём окно, когда никто не говорит
const MEM_HARD_MB = 1500;    // выше — пересоздаём, даже если вокруг всё время звучит речь (видео, игра)
const MEM_CHECK_MS = 60 * 1000;
const QUIET_MS = 5000;       // «никто не говорит» — столько не было распознанных слов

const sha256 = file => new Promise((res, rej) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('error', rej).on('data', d => h.update(d)).on('end', () => res(h.digest('hex')));
});

class Wake {
  /**
   * @param cfg, save     конфиг программы (раздел cfg.wake)
   * @param onChange      перерисовать окно
   * @param toast         (status, label, text) => всплывающее уведомление (одно на всё: следующее заменяет прошлое)
   * @param sttKey        () => ключ Whisper (Groq/OpenAI) или null
   * @param sttProvider   () => 'groq' | 'openai'
   * @param hint          () => строка-подсказка для Whisper (названия проектов)
   * @param runCommand    (text) => Promise<{ ok, project, agent, error }>
   */
  constructor(o) {
    Object.assign(this, o);
    this.win = null;
    this.state = 'off';      // off | downloading | loading | listening | error
    this.error = '';
    this.progress = 0;
    this.device = '';
    this.training = null;    // [] — пока учим слово
    this.awaitUntil = 0;
    this.pinged = false;
    this.busy = false;
    this.last = null;        // { at, text, ok, msg } — последняя команда
    this.downloading = null;
    this.heardAt = 0;        // когда слушатель последний раз распознал слова
    this.memTimer = null;
    this.ipc();
  }

  get c() {
    if (!this.cfg.wake) this.cfg.wake = { enabled: false, word: DEFAULT_WORD, variants: [] };
    return this.cfg.wake;
  }

  installed() {
    return fs.existsSync(path.join(DIR, FILES.vosk.file)) && fs.existsSync(MODEL_TGZ);
  }

  publicState() {
    const c = this.c;
    return {
      enabled: !!c.enabled, word: c.word || DEFAULT_WORD, variants: c.variants || [],
      installed: this.installed(), state: this.state, error: this.error, progress: this.progress, device: this.device,
      training: this.training ? this.training.length : null, trainN: TRAIN_N,
      hasKey: !!this.sttKey(), sttProvider: this.sttProvider() || 'groq', last: this.last,
    };
  }

  /** При запуске программы: включено — слушаем. */
  boot() {
    if (this.c.enabled && this.installed()) this.start();
  }

  async setEnabled(on) {
    this.c.enabled = !!on;
    this.save();
    if (!on) { this.stop(); this.onChange(); return { ok: true }; }
    try {
      if (!this.installed()) await this.download();
      this.start();
      return { ok: true };
    } catch (e) {
      this.state = 'error'; this.error = e.message;
      this.c.enabled = false; this.save();
      this.onChange();
      return { ok: false, error: e.message };
    }
  }

  setWord(word) {
    const w = String(word || '').replace(/[^\p{L}\p{N} -]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (w.replace(/\s/g, '').length < 3) return { ok: false, error: 'Слово должно быть хотя бы из трёх букв' };
    if (w !== this.c.word) { this.c.word = w; this.c.variants = []; this.save(); }
    this.onChange();
    return { ok: true };
  }

  train() {
    if (this.state !== 'listening') return { ok: false, error: 'Сначала включи прослушивание' };
    this.training = [];
    this.toast('working', 'Учусь слышать слово', `Скажи «${this.c.word}» ${TRAIN_N} раза, с паузами`);
    this.onChange();
    return { ok: true };
  }

  forgetVariants() { this.c.variants = []; this.save(); this.onChange(); }

  // ───────── скрытое окно-слушатель ─────────

  start() {
    if (this.win && !this.win.isDestroyed()) return;
    this.state = 'loading'; this.error = '';
    const win = this.win = new BrowserWindow({
      show: false, width: 300, height: 200, skipTaskbar: true,
      webPreferences: {
        preload: path.join(__dirname, '..', 'renderer', 'listener-preload.js'),
        contextIsolation: true, sandbox: true, backgroundThrottling: false,
      },
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'listener.html'));
    win.on('closed', () => {
      if (this.win !== win) return;   // окно уже пересоздали — новое не трогаем
      this.win = null; if (this.state !== 'off') { this.state = 'off'; this.onChange(); }
    });
    if (!this.memTimer) this.memTimer = setInterval(() => this.checkMemory(), MEM_CHECK_MS);
    this.onChange();
  }

  stop() {
    this.state = 'off';
    this.training = null;
    clearInterval(this.memTimer); this.memTimer = null;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }

  /** Слушатель разросся — пересоздаём окно (новый процесс, пара секунд без прослушивания).
   *  Не трогаем, пока идёт команда, учим слово или ждём команду после кодового слова. */
  checkMemory() {
    const win = this.win;
    if (!win || win.isDestroyed() || this.state !== 'listening') return;
    const now = Date.now();
    if (this.busy || this.training || this.pinged || this.awaitUntil > now) return;
    const m = app.getAppMetrics().find(x => x.pid === win.webContents.getOSProcessId());
    if (!m) return;
    const mb = Math.round((m.memory.privateBytes || m.memory.workingSetSize) / 1024);   // в КБ; privateBytes есть только в Windows
    const quiet = now - this.heardAt >= QUIET_MS;
    if (mb < MEM_LIMIT_MB || (!quiet && mb < MEM_HARD_MB)) return;
    console.log(`wake: слушатель занял ${mb} МБ — пересоздаю окно`);
    this.win = null;
    win.destroy();
    this.start();
  }

  fromListener(e) { return this.win && !this.win.isDestroyed() && e.sender === this.win.webContents; }

  ipc() {
    ipcMain.handle('wake:init', e => {
      if (!this.fromListener(e)) return null;
      return { voskUrl: 'file:///' + path.join(DIR, FILES.vosk.file).replace(/\\/g, '/'), model: fs.readFileSync(MODEL_TGZ) };
    });
    ipcMain.on('wake:status', (e, s) => {
      if (!this.fromListener(e) || !s) return;
      this.state = s.state === 'listening' ? 'listening' : s.state === 'loading' ? 'loading' : 'error';
      this.error = s.error || '';
      if (s.device) this.device = String(s.device).slice(0, 80);
      this.onChange();
    });
    ipcMain.on('wake:partial', (e, text) => {
      if (!this.fromListener(e)) return;
      this.heardAt = Date.now();
      if (this.training || this.pinged || this.busy) return;
      const m = matchWake(text, this.c.word, this.c.variants);
      if (m.hit) { this.pinged = true; this.toast('working', 'Слушаю', 'Говори команду…'); }
    });
    ipcMain.handle('wake:text', (e, m) => (this.fromListener(e) ? this.onText(String((m && m.text) || '')) : {}));
    ipcMain.handle('wake:audio', (e, m) => (this.fromListener(e) ? this.onAudio(m || {}) : {}));
  }

  /** Фраза закончилась: было ли кодовое слово, нужна ли её запись. */
  onText(text) {
    const pinged = this.pinged;
    this.pinged = false;
    if (!text) return {};
    if (this.training) {
      this.training.push(text);
      if (this.training.length >= TRAIN_N) {
        const vars = [...new Set(this.training.map(t => t.trim()).filter(t => t && t.length <= 40))];
        this.c.variants = [...new Set([...(this.c.variants || []), ...vars])].slice(-8);
        this.save();
        this.training = null;
        this.toast('done', 'Запомнил', 'Слышу «' + this.c.word + '» как: ' + vars.join(' · '));
      }
      this.onChange();
      return {};
    }
    if (this.busy) return {};
    if (this.awaitUntil > Date.now()) { this.awaitUntil = 0; return { capture: true, heard: text, afterWake: true }; }
    const m = matchWake(text, this.c.word, this.c.variants);
    if (!m.hit) return {};
    if (m.after.split(/\s+/).filter(Boolean).length >= 2) return { capture: true, heard: text };
    // сказал только слово — ждём команду следующей фразой
    this.awaitUntil = Date.now() + AWAIT_MS;
    if (!pinged) this.toast('working', 'Слушаю', 'Говори команду…');
    return {};
  }

  /** Звук фразы с командой: точный текст (Whisper) → команда ИИ. */
  async onAudio({ audio, text }) {
    if (this.busy) return {};
    this.busy = true;
    try {
      let cmd = '';
      const key = this.sttKey();
      if (key && audio && audio.length > 1000) {
        this.toast('working', 'Распознаю', '…');
        try {
          const raw = await stt.transcribe(Buffer.from(audio), 'command.wav', this.sttProvider(), key,
            [this.c.word, this.hint()].filter(Boolean).join(', '));
          cmd = stripWake(raw, this.c.word, this.c.variants);
        } catch (e) { console.error('wake stt', e.message); }
      }
      if (!cmd) { const m = matchWake(text, this.c.word, this.c.variants); cmd = m.hit ? m.after : String(text || ''); }
      cmd = cmd.trim();
      if (cmd.split(/\s+/).filter(Boolean).length < 2) {
        this.finish(false, cmd, 'Не расслышал команду — скажи ещё раз');
        return {};
      }
      const r = await this.runCommand(cmd);
      this.finish(r.ok, cmd, r.ok ? `${r.project} · ${r.agent}` : r.error);
    } catch (e) {
      this.finish(false, '', e.message);
    } finally {
      this.busy = false;
    }
    return {};
  }

  finish(ok, cmd, msg) {
    this.last = { at: Date.now(), text: cmd, ok, msg };
    if (ok) this.toast('working', 'Взялся · ' + msg.split(' · ').pop(), msg.split(' · ')[0] + ': ' + cmd);
    else this.toast('error', 'Не получилось', msg + (cmd ? ` · «${cmd}»` : ''));
    this.onChange();
  }

  // ───────── загрузка Vosk и модели ─────────

  download() {
    if (!this.downloading) this.downloading = this.doDownload().finally(() => { this.downloading = null; });
    return this.downloading;
  }

  async doDownload() {
    fs.mkdirSync(DIR, { recursive: true });
    this.state = 'downloading'; this.error = ''; this.progress = 0; this.onChange();
    const totalSize = FILES.vosk.size + FILES.model.size;
    let done = 0;
    for (const f of [FILES.vosk, FILES.model]) {
      const dest = path.join(DIR, f.file);
      if (f === FILES.model && fs.existsSync(MODEL_TGZ)) { done += f.size; continue; }
      if (!(fs.existsSync(dest) && await sha256(dest) === f.sha256)) {
        await this.fetchTo(f.url, dest + '.part', n => { this.progress = Math.min(99, Math.round((done + n) / totalSize * 100)); this.onChange(); });
        if (await sha256(dest + '.part') !== f.sha256) { fs.rmSync(dest + '.part', { force: true }); throw new Error('скачанный файл не совпал с ожидаемым: ' + f.file); }
        fs.renameSync(dest + '.part', dest);
      }
      done += f.size;
    }
    // vosk-browser берёт модель архивом .tar.gz, а выкладывается она в .zip — перепаковываем встроенным tar Windows
    if (!fs.existsSync(MODEL_TGZ)) {
      const tmp = path.join(DIR, 'unpack');
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      const run = args => new Promise((res, rej) => execFile(fs.existsSync(tar) ? tar : 'tar', args, { cwd: tmp, windowsHide: true, timeout: 300000 },
        e => (e ? rej(new Error('не распаковалась модель: ' + e.message)) : res())));
      await run(['-xf', path.join(DIR, FILES.model.file)]);
      await run(['-czf', MODEL_TGZ + '.part', ...fs.readdirSync(tmp)]);
      fs.renameSync(MODEL_TGZ + '.part', MODEL_TGZ);
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(path.join(DIR, FILES.model.file), { force: true });
    }
    this.progress = 100;
  }

  async fetchTo(url, dest, onBytes) {
    const r = await net.fetch(url);
    if (!r.ok || !r.body) throw new Error('не скачалось: HTTP ' + r.status + ' ' + url);
    const out = fs.createWriteStream(dest);
    let n = 0;
    try {
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (!out.write(Buffer.from(value))) await new Promise(res => out.once('drain', res));
        onBytes(n);
      }
    } finally {
      await new Promise(res => out.end(res));
    }
  }
}

module.exports = { Wake, DEFAULT_WORD };
