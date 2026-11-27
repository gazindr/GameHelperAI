'use strict';
/*
 * Общее для рецептов: билд — zip-архив с index.html в корне (или папка, которую упакуем сами).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

/** Имена файлов в zip (центральный каталог), без распаковки. */
function zipEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 66000);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error('файл не похож на zip');
    let cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
    if (cdOff === 0xffffffff) throw new Error('zip64 не поддерживается');
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const names = [];
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50;) {
      const n = cd.readUInt16LE(p + 28), x = cd.readUInt16LE(p + 30), c = cd.readUInt16LE(p + 32);
      names.push(cd.slice(p + 46, p + 46 + n).toString('utf8').replace(/\\/g, '/'));
      p += 46 + n + x + c;
    }
    return names;
  } finally { fs.closeSync(fd); }
}

function zipDir(dir, prefix = 'cgh-build-') {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), 'build.zip');
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const items = fs.readdirSync(dir);
  return new Promise((resolve, reject) => {
    execFile(tar, ['-a', '-c', '-f', out, '-C', dir, ...items], { windowsHide: true, timeout: 10 * 60 * 1000 }, err => {
      if (err) reject(new Error('Не получилось упаковать папку билда в zip: ' + err.message));
      else resolve(out);
    });
  });
}

/** Папка или zip → { zip, temp, bytes }; temp — временный архив, его удаляет вызывающий. */
async function prepareBuild(build, title, prefix) {
  const st = fs.statSync(build);
  let zip = build, temp = null;
  if (st.isDirectory()) {
    if (!fs.existsSync(path.join(build, 'index.html'))) throw new Error('В папке билда нет index.html: ' + build);
    zip = temp = await zipDir(build, prefix);
  } else if (!/\.zip$/i.test(build)) {
    throw new Error(`Билд для ${title} — zip-архив или папка с index.html`);
  }
  let names;
  try { names = zipEntries(zip); } catch (e) { throw new Error('Не читается архив билда: ' + e.message); }
  if (!names.includes('index.html')) {
    const nested = names.find(n => /(^|\/)index\.html$/i.test(n));
    throw new Error('В корне архива нет index.html' + (nested ? ` (есть ${nested} — упакуй содержимое папки, а не саму папку)` : ''));
  }
  return { zip, temp, bytes: fs.statSync(zip).size };
}

function cleanup(build) {
  if (build && build.temp) fs.rm(path.dirname(build.temp), { recursive: true, force: true }, () => {});
}

module.exports = { zipEntries, zipDir, prepareBuild, cleanup };
