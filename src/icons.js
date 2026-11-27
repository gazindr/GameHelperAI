'use strict';
// Мини-растеризатор иконок без зависимостей: фигуры → RGBA → PNG / ICO.
const zlib = require('zlib');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePNG(w, h, rgba) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function hex(c) {
  const v = c.replace('#', '');
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

/** Каждая фигура: { kind:'rrect'|'circle', ..., fill: '#rrggbb' | (x,y)=>[r,g,b], alpha } */
function inside(s, x, y) {
  if (s.kind === 'circle') {
    const dx = x - s.cx, dy = y - s.cy;
    return dx * dx + dy * dy <= s.r * s.r;
  }
  if (s.kind === 'ring') {
    const dx = x - s.cx, dy = y - s.cy, d = Math.sqrt(dx * dx + dy * dy);
    return d <= s.r && d >= s.r - s.w;
  }
  // rounded rect
  const { x0, y0, x1, y1, rad } = s;
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + rad), x1 - rad);
  const cy = Math.min(Math.max(y, y0 + rad), y1 - rad);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= rad * rad;
}

function render(size, shapes, ss = 4) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = size / 64; // фигуры описываются в системе 64×64
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / scale;
          const y = (py + (sy + 0.5) / ss) / scale;
          // композиция "over" по фигурам снизу вверх
          let cr = 0, cg = 0, cb = 0, ca = 0;
          for (const s of shapes) {
            if (!inside(s, x, y)) continue;
            const col = typeof s.fill === 'function' ? s.fill(x, y) : hex(s.fill);
            const sa = s.alpha == null ? 1 : s.alpha;
            cr = col[0] * sa + cr * (1 - sa);
            cg = col[1] * sa + cg * (1 - sa);
            cb = col[2] * sa + cb * (1 - sa);
            ca = sa + ca * (1 - sa);
          }
          r += cr; g += cg; b += cb; a += ca;
        }
      }
      const n = ss * ss, i = (py * size + px) * 4;
      const A = a / n;
      buf[i] = A ? Math.round(r / n / A) : 0;
      buf[i + 1] = A ? Math.round(g / n / A) : 0;
      buf[i + 2] = A ? Math.round(b / n / A) : 0;
      buf[i + 3] = Math.round(A * 255);
    }
  }
  return buf;
}

function lerp(a, b, t) { return a.map((v, i) => Math.round(v + (b[i] - v) * t)); }

const COLORS = {
  needs: '#ff9f43',
  working: '#6c8cff',
  done: '#2fd47c',
  error: '#ff5c6c',
  idle: '#8a90a0',
};

const tileGrad = (x, y) => lerp(hex('#2a2e3a'), hex('#14161c'), Math.min(1, (x + y) / 128));

/** Иконка трея: тёмная плитка + светящаяся точка цвета статуса.
 *  badge — зелёная точка-уведомление в углу («есть готовое, которое ты не смотрел»). */
function trayIcon(status, size = 32, badge = false) {
  const c = COLORS[status] || COLORS.idle;
  const shapes = [
    { kind: 'rrect', x0: 2, y0: 2, x1: 62, y1: 62, rad: 16, fill: tileGrad },
    { kind: 'circle', cx: 32, cy: 32, r: 22, fill: c, alpha: 0.18 },
    { kind: 'circle', cx: 32, cy: 32, r: 15, fill: c },
    { kind: 'circle', cx: 27, cy: 27, r: 5, fill: '#ffffff', alpha: 0.35 },
  ];
  if (badge) {
    shapes.push({ kind: 'circle', cx: 50, cy: 14, r: 14, fill: '#0d0e12' });
    shapes.push({ kind: 'circle', cx: 50, cy: 14, r: 10.5, fill: COLORS.done });
  }
  return encodePNG(size, size, render(size, shapes));
}

/** Иконка приложения: плитка с тремя «огоньками» — оранжевый, синий, зелёный. */
function appIconRGBA(size) {
  const shapes = [
    { kind: 'rrect', x0: 2, y0: 2, x1: 62, y1: 62, rad: 15, fill: tileGrad },
    { kind: 'rrect', x0: 2.5, y0: 2.5, x1: 61.5, y1: 10, rad: 8, fill: '#ffffff', alpha: 0.04 },
  ];
  const dots = [[19, COLORS.needs], [32, COLORS.working], [45, COLORS.done]];
  for (const [cx, col] of dots) {
    shapes.push({ kind: 'circle', cx, cy: 32, r: 9, fill: col, alpha: 0.2 });
    shapes.push({ kind: 'circle', cx, cy: 32, r: 6, fill: col });
    shapes.push({ kind: 'circle', cx: cx - 2, cy: 30, r: 2, fill: '#ffffff', alpha: 0.35 });
  }
  return render(size, shapes, size > 64 ? 2 : 4);
}

function appIconPNG(size = 256) {
  return encodePNG(size, size, appIconRGBA(size));
}

/** ICO-контейнер с PNG внутри (поддерживается Windows Vista+). */
function appIconICO(sizes = [16, 24, 32, 48, 64, 128, 256]) {
  const pngs = sizes.map(s => encodePNG(s, s, appIconRGBA(s)));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4);
  const dir = Buffer.alloc(16 * sizes.length);
  let offset = 6 + dir.length;
  sizes.forEach((s, i) => {
    const o = i * 16;
    dir[o] = s >= 256 ? 0 : s; dir[o + 1] = s >= 256 ? 0 : s;
    dir[o + 2] = 0; dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4); dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(pngs[i].length, o + 8); dir.writeUInt32LE(offset, o + 12);
    offset += pngs[i].length;
  });
  return Buffer.concat([header, dir, ...pngs]);
}

module.exports = { trayIcon, appIconPNG, appIconICO, COLORS };
