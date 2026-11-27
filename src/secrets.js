'use strict';
/*
 * Секреты программы (OAuth-токены площадок и т.п.): хранятся в ~/.claude-game-helper/secrets,
 * зашифрованные средствами Windows (Electron safeStorage → DPAPI, привязка к учётке Windows).
 * В открытом виде на диск не пишутся; Claude их не видит — только программа.
 */
const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');
const R = require('../reporter/cgh');

const DIR = path.join(R.ROOT, 'secrets');
const file = name => path.join(DIR, String(name).replace(/[^\w.-]/g, '_') + '.bin');

function available() {
  try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
}

function read(name) {
  try {
    if (!available()) return null;
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(file(name))));
  } catch { return null; }
}

function write(name, value) {
  if (!available()) throw new Error('Шифрование Windows недоступно — не могу безопасно сохранить вход');
  fs.mkdirSync(DIR, { recursive: true });
  const f = file(name), tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, safeStorage.encryptString(JSON.stringify(value)));
  fs.renameSync(tmp, f);
}

function remove(name) {
  try { fs.rmSync(file(name), { force: true }); } catch {}
}

module.exports = { read, write, remove, available };
