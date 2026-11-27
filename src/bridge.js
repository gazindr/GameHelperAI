'use strict';
// Локальный мост между программой и расширением в Chrome пользователя.
// Слушает только 127.0.0.1; каждый запрос должен нести секретный ключ из config.js расширения,
// поэтому веб-страницы и чужие программы не могут ни читать задачи, ни подделывать результаты.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const icons = require('./icons');

const PORT = +process.env.CGH_BRIDGE_PORT || 47615;
const EXT_DIR = process.env.CGH_EXT_DIR || path.join(__dirname, '..', 'chrome-extension');

class Bridge {
  constructor(cfg, save, handlers) {
    this.cfg = cfg;
    this.save = save;
    this.h = handlers; // { tasks(): [...], result(body), seen() }
    if (!cfg.bridgeKey) { cfg.bridgeKey = crypto.randomBytes(24).toString('hex'); save(); }
    this.lastSeenAt = 0;
  }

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
    const key = req.headers['x-cgh-key'] || '';
    const good = Buffer.from(this.cfg.bridgeKey);
    const got = Buffer.from(String(key));
    if (got.length !== good.length || !crypto.timingSafeEqual(got, good)) return send(403, { error: 'forbidden' });

    // «на связи» — когда запрос пришёл из Chrome. Service worker расширения не всегда
    // присылает Origin, поэтому смотрим и на User-Agent; присланный результат — тоже признак связи.
    const fromChrome = /^chrome-extension:\/\//.test(req.headers.origin || '') ||
      /Chrome\//.test(req.headers['user-agent'] || '') || req.url === '/ext/result';
    if (fromChrome) {
      this.lastSeenAt = Date.now();
      const v = String(req.headers['x-cgh-ext-version'] || '');
      if (/^\d+\.\d+\.\d+$/.test(v)) this.extVersion = v;
      if (this.h.seen) this.h.seen();
    }

    if (req.method === 'GET' && req.url === '/ext/tasks') return send(200, { tasks: this.h.tasks(), ext: { version: this.diskVersion() } });
    if (req.method === 'POST' && req.url === '/ext/result') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 100000) req.destroy(); });
      req.on('end', () => {
        try { this.h.result(JSON.parse(body)); send(200, { ok: true }); } catch (e) { send(400, { error: e.message }); }
      });
      return;
    }
    send(404, { error: 'not found' });
  }

  connected() { return Date.now() - this.lastSeenAt < 3 * 60 * 1000; }

  /** Версия расширения в папке программы (её привозит обновление). */
  diskVersion() {
    try { return JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8')).version || ''; } catch { return ''; }
  }

  publicState() {
    const disk = this.diskVersion();
    // старые версии (до 1.2.0) не присылают свою версию и не умеют обновляться сами
    const running = this.extVersion || '';
    const outdated = !!this.lastSeenAt && !!disk && running !== disk;
    return { connected: this.connected(), lastSeenAt: this.lastSeenAt, extDir: EXT_DIR, extVersion: running, diskVersion: disk, outdated };
  }
}

module.exports = { Bridge, EXT_DIR };
