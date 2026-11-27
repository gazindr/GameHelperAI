'use strict';
// Мост для скрытого окна, которое слушает кодовое слово (renderer/listener.js).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wake', {
  init: () => ipcRenderer.invoke('wake:init'),                 // → { voskUrl, model: Uint8Array }
  text: m => ipcRenderer.invoke('wake:text', m),               // фраза распознана → что делать дальше
  partial: t => ipcRenderer.send('wake:partial', t),           // фраза ещё идёт (для быстрого «слушаю»)
  audio: m => ipcRenderer.invoke('wake:audio', m),             // WAV фразы с командой
  status: s => ipcRenderer.send('wake:status', s),             // состояние: loading / listening / error
  onCmd: cb => ipcRenderer.on('wake:cmd', (_e, c) => cb(c)),   // команды из программы: train, stop
});
