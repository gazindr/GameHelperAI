#!/usr/bin/env node
/*
 * Установка GameHelperAI из папки с исходниками (в собранной версии то же делает окно «Подключения»):
 *   node scripts/setup.js                         — Claude Code + уже подключённые агенты, ярлыки
 *   node scripts/setup.js --agents claude,codex,cursor
 *   node scripts/setup.js --uninstall             — убрать всё у всех агентов и ярлыки
 */
'use strict';
const fs = require('fs');
const path = require('path');
const icons = require('../src/icons');
const setup = require('../src/setup');

const uninstall = process.argv.includes('--uninstall');
const ai = process.argv.indexOf('--agents');
const log = s => console.log('  ' + s);

console.log(uninstall ? 'Удаление GameHelperAI…' : 'Установка GameHelperAI…');
const st = setup.status();
let ids;
if (uninstall) ids = st.filter(a => a.connected).map(a => a.id);
else if (ai > 0) ids = String(process.argv[ai + 1] || '').split(',').map(s => s.trim()).filter(Boolean);
else ids = [...new Set(['claude', ...st.filter(a => a.connected).map(a => a.id)])];

for (const id of ids) {
  if (!setup.AGENTS[id]) { log('неизвестный агент: ' + id); continue; }
  try {
    if (uninstall) setup.disconnect(id); else setup.connect(id);
    log(`${setup.AGENTS[id].title}: ${uninstall ? 'отключён' : 'подключён'}`);
    if (!uninstall && setup.AGENTS[id].note) log('  ' + setup.AGENTS[id].note);
  } catch (e) { log(`${setup.AGENTS[id].title}: ошибка — ${e.message}`); }
}

if (!uninstall) {
  const assets = path.join(setup.APP_DIR, 'assets');
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, 'icon.ico'), icons.appIconICO());
  fs.writeFileSync(path.join(assets, 'icon.png'), icons.appIconPNG(256));
  if (!fs.existsSync(setup.APP_EXE)) throw new Error('Не найден electron.exe — сначала выполни npm install');
}
for (const l of setup.setShortcuts(!uninstall)) log('ярлык: ' + l);
if (uninstall) log('ярлыки удалены');

console.log(uninstall
  ? 'Готово. Автозапуск выключается в меню трея до удаления (или в «Автозагрузке» Windows).'
  : 'Готово. Запусти «GameHelperAI» с рабочего стола или из меню Пуск.\n  Репортёр: ' + setup.runtimeCmd());
