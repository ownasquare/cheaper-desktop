'use strict';
// Safe bridge between the renderer and the main process (contextIsolation is on).
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cheaper', {
  status: () => ipcRenderer.invoke('cheaper:status'),
  installAll: () => ipcRenderer.invoke('cheaper:install-all'),
  uninstallAll: () => ipcRenderer.invoke('cheaper:uninstall-all'),
  startGateway: () => ipcRenderer.invoke('cheaper:gateway-start'),
  stopGateway: () => ipcRenderer.invoke('cheaper:gateway-stop'),
  port: () => ipcRenderer.invoke('cheaper:port'),
  // Local, read-only savings estimate over existing harness chat logs.
  peek: (opts) => ipcRenderer.invoke('peek:scan', opts || {}),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  // main -> renderer: state changed (install/uninstall/gateway toggled)
  onChanged: (cb) => ipcRenderer.on('cheaper:changed', () => cb()),
});
