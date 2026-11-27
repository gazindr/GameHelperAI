'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cgh', {
  getState: () => ipcRenderer.invoke('state:get'),
  action: a => ipcRenderer.invoke('action', a),
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  onFocusProject: cb => ipcRenderer.on('focus-project', (_e, k) => cb(k)),
  onOpenConnections: cb => ipcRenderer.on('open-connections', () => cb()),
  onToast: cb => ipcRenderer.on('toast', (_e, p) => cb(p)),
  toastClick: () => ipcRenderer.send('toast:click'),
  toastClose: () => ipcRenderer.send('toast:close'),
  toastVoice: (buf, mime) => ipcRenderer.invoke('toast:voice', { buf, mime }),
});
