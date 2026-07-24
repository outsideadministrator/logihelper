'use strict';
/**
 * preload.js -- the only bridge between the renderer and the main process.
 *
 * contextIsolation is on and the renderer runs sandboxed, so this exposes an
 * explicit, minimal surface instead of anything Node-shaped.
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('api', {
  bootstrap: () => ipcRenderer.invoke('bootstrap'),
  saveConfig: (patch) => ipcRenderer.invoke('save-config', patch),
  runNow: () => ipcRenderer.invoke('run-now'),
  override: (kind) => ipcRenderer.invoke('override', kind),
  inspect: () => ipcRenderer.invoke('inspect'),
  preview: () => ipcRenderer.invoke('preview'),
  locate: () => ipcRenderer.invoke('locate'),
  setEnabled: (enabled) => ipcRenderer.invoke('set-enabled', enabled),
  openPath: (target) => ipcRenderer.invoke('open-path', target),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  quit: () => ipcRenderer.invoke('quit'),
  hideWindow: () => ipcRenderer.invoke('hide-window'),

  onStatus: (callback) => subscribe('status', callback),
  onLog: (callback) => subscribe('log', callback),
  onConfig: (callback) => subscribe('config', callback),
});
