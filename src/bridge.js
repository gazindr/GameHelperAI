'use strict';
// Локальный мост между программой и расширением в Chrome пользователя.
// Слушает только 127.0.0.1; каждый запрос должен нести секретный ключ из config.js расширения,
// поэтому веб-страницы и чужие программы не могут ни читать задачи, ни подделывать результаты.
//
// Расширение может стоять в нескольких профилях Chrome. Каждое присылает, в каком оно профиле
// (x-cgh-ext-profile), и получает только свои задачи и общие. Профиль мост узнаёт один раз:
// программа открывает в этом профиле страницу /ext/hello с одноразовым кодом, расширение видит
// её и подтверждает код программе (/ext/claim).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const icons = require('./icons');

const PORT = +process.env.CGH_BRIDGE_PORT || 47615;
const EXT_DIR = process.env.CGH_EXT_DIR || path.join(__dirname, '..', 'chrome-extension');
const ALIVE_MS = 3 * 60 * 1000;

// Страница в Chrome: и инструкция, как поставить расширение в этот профиль, и привязка профиля.
// Открыть chrome://extensions программа сама не может (Chrome не даёт открывать свои страницы
// снаружи), поэтому адрес и путь к папке даются с кнопками «Скопировать».
const htmlEsc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const HELLO_PAGE = (done, extDir) => `<!doctype html><meta charset="utf-8"><title>GameHelperAI — мост</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;background:#1f2023;color:#e8e8e8;margin:0;display:grid;place-items:center;min-height:100vh}
main{max-width:620px;padding:32px}h1{font-size:20px;margin:0 0 6px}p{color:#aaa;margin:6px 0}
ol{padding-left:22px;margin:18px 0}li{margin:0 0 16px}b{color:#fff}
.box{display:flex;gap:8px;align-items:center;margin-top:6px}
code{flex:1;background:#111214;border:1px solid #333;border-radius:8px;padding:8px 10px;font:13px Consolas,monospace;color:#cfe9ff;word-break:break-all}
button{background:#2a9fe0;color:#fff;border:0;border-radius:8px;padding:8px 14px;font:13px system-ui;cursor:pointer;white-space:nowrap}
.wait{color:#f0a35e}.ok{color:#5fd38d;font-size:18px}
</style>
<main>${done
    ? '<h1 class="ok">Готово: мост в этом профиле Chrome подключён</h1><p>Вкладку можно закрыть и вернуться в программу.</p>'
    : `<h1>Подключи GameHelperAI к этому профилю Chrome</h1>
<p>Если расширение «GameHelperAI — мост» в этом профиле уже стоит, страница сама сменится на «Готово» через пару секунд. Если нет — 3 шага:</p>
<ol>
<li>Скопируй адрес, вставь его в новую вкладку и нажми Enter:
  <div class="box"><code>chrome://extensions</code><button data-copy="chrome://extensions">Скопировать</button></div></li>
<li>Справа сверху включи <b>«Режим разработчика»</b>.</li>
<li>Нажми <b>«Загрузить распакованное расширение»</b>, вставь в окне выбора папки этот путь в строку адреса и нажми <b>«Выбор папки»</b>:
  <div class="box"><code>${htmlEsc(extDir)}</code><button data-copy="${htmlEsc(extDir)}">Скопировать</button></div></li>
</ol>
<p class="wait">Потом вернись на эту вкладку — она сама покажет «Готово».</p>
<script>
document.querySelectorAll('[data-copy]').forEach(b => b.onclick = async () => {
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Скопировано ✓'; } catch { b.textContent = 'Выдели и скопируй вручную'; }
});
</script>`}</main>`;

class Bridge {
  constructor(cfg, save, handlers) {
    this.cfg = cfg;
    this.save = save;
    this.h = handlers; // { tasks(profile): [...], result(body), claim(body): bool, seen(), file(token): path|null }
    if (!cfg.bridgeKey) { cfg.bridgeKey = crypto.randomBytes(24).toString('hex'); save(); }
    this.lastSeenAt = 0;
    this.profiles = {}; // профиль Chrome → { lastSeenAt, version }
  }

  baseUrl() { return `http://127.0.0.1:${PORT}`; }

  writeExtensionConfig() {
    fs.mkdirSync(EXT_DIR, { recursive: true });
    const conf = `// Создано программой GameHelperAI. Не публикуй этот файл: в нём ключ доступа к программе.\nself.CGH = ${JSON.stringify({ port: PORT, key: this.cfg.bridgeKey })};\n`;
    const file = path.join(EXT_DIR, 'config.js');
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== conf) fs.writeFileSync(file, conf);
    const icon = path.join(EXT_DIR, 'icon.png');
    if (!fs.existsSync(icon)) fs.writeFileSync(icon, icons.appIconPNG(128));
  }

  start() {
    this.writeExtensionConfig();
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on('error', e => console.error('bridge', e.message));
    this.server.listen(PORT, '127.0.0.1');
  }

  handle(req, res) {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    // страница привязки профиля: без ключа, ничего не делает и ничего не раскрывает
    if (req.method === 'GET' && /^\/ext\/hello(\?|$)/.test(req.url)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(HELLO_PAGE(/[?&]done=1/.test(req.url), EXT_DIR));
    }
    const key = req.headers['x-cgh-key'] || '';
    const good = Buffer.from(this.cfg.bridgeKey);
    const got = Buffer.from(String(key));
    if (got.length !== good.length || !crypto.timingSafeEqual(got, good)) return send(403, { error: 'forbidden' });

    // «на связи» — когда запрос пришёл из Chrome. Service worker расширения не всегда
    // присылает Origin, поэтому смотрим и на User-Agent; присланный результат — тоже признак связи.
    const profile = String(req.headers['x-cgh-ext-profile'] || '').slice(0, 100);
    const fromChrome = /^chrome-extension:\/\//.test(req.headers.origin || '') ||
      /Chrome\//.test(req.headers['user-agent'] || '') || req.url === '/ext/result';
    if (fromChrome) {
      this.lastSeenAt = Date.now();
      const v = String(req.headers['x-cgh-ext-version'] || '');
      if (/^\d+\.\d+\.\d+$/.test(v)) this.extVersion = v;
      if (profile) this.profiles[profile] = { lastSeenAt: Date.now(), version: /^\d+\.\d+\.\d+$/.test(v) ? v : '' };
      if (this.h.seen) this.h.seen();
    }

    if (req.method === 'GET' && req.url === '/ext/tasks') return send(200, { tasks: this.h.tasks(profile), ext: { version: this.diskVersion() } });
    // архив билда для загрузки на площадку из Chrome: только по одноразовому токену задачи
    const fm = req.method === 'GET' && req.url.match(/^\/ext\/file\/([0-9a-f]{32})$/);
    if (fm) {
      const file = this.h.file ? this.h.file(fm[1]) : null;
      let size = 0;
      try { size = file ? fs.statSync(file).size : 0; } catch {}
      if (!size) return send(404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': size, 'cache-control': 'no-store' });
      fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
      return;
    }
    if (req.method === 'POST' && (req.url === '/ext/result' || req.url === '/ext/claim' || req.url === '/ext/tab')) {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 4 * 1024 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          const b = JSON.parse(body);
          if (req.url === '/ext/tab') { if (this.h.tab) this.h.tab(profile, b); return send(200, { ok: true }); }
          if (req.url === '/ext/claim') {
            const ok = !!(this.h.claim && this.h.claim(b));
            if (ok) this.profiles[b.profile] = { lastSeenAt: Date.now(), version: this.extVersion || '' };
            return send(ok ? 200 : 409, { ok });
          }
          this.h.result(b); send(200, { ok: true });
        } catch (e) { send(400, { error: e.message }); }
      });
      return;
    }
    send(404, { error: 'not found' });
  }

  connected() { return Date.now() - this.lastSeenAt < ALIVE_MS; }

  /** Профили Chrome, мост в которых на связи: { dir: true }. */
  liveProfiles() {
    const out = {};
    for (const [p, v] of Object.entries(this.profiles)) if (Date.now() - v.lastSeenAt < ALIVE_MS) out[p] = true;
    return out;
  }

  /** Версия расширения в папке программы (её привозит обновление). */
  diskVersion() {
    try { return JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')).version || ''; } catch { return ''; }
  }

  publicState() {
    const disk = this.diskVersion();
    // старые версии (до 1.2.0) не присылают свою версию и не умеют обновляться сами
    const running = this.extVersion || '';
    const outdated = !!this.lastSeenAt && !!disk && running !== disk;
    return { connected: this.connected(), lastSeenAt: this.lastSeenAt, extDir: EXT_DIR, extVersion: running, diskVersion: disk, outdated, profiles: Object.keys(this.liveProfiles()) };
  }
}

module.exports = { Bridge, EXT_DIR, PORT };
