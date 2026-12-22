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
  // Local dashboard-auth token (~/.cheaper/dash.token). Needed for the
  // renderer's own fetch() calls to gated gateway routes like /metrics.
  token: () => ipcRenderer.invoke('cheaper:token'),
  // Local, read-only savings estimate over existing harness chat logs.
  peek: (opts) => ipcRenderer.invoke('peek:scan', opts || {}),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),
  // Savings analytics view-models (waterfall etc.), already validated + formatted in main.
  analytics: () => ipcRenderer.invoke('analytics:get'),
  // Feature toggles: the gateway's feature list (validated in main) and a state change for one feature.
  features: () => ipcRenderer.invoke('features:get'),
  setFeature: (id, state) => ipcRenderer.invoke('features:set', id, state),
  // ACCOUNT-BEGIN bridge (src/account; delete these lines with the folder and nothing else changes). The dashboard reads account /
  // subscription / upgrade; the welcome page calls accountWelcome, which main honours only for the exact welcome page.
  account: (action) => ipcRenderer.invoke('account:act', action),
  subscription: (opts) => ipcRenderer.invoke('account:sub', opts || {}),
  upgrade: () => ipcRenderer.invoke('account:upgrade'),
  accountWelcome: (choice) => ipcRenderer.invoke('account:welcome', choice),
  // ACCOUNT-END
  // main -> renderer: state changed (install/uninstall/gateway toggled)
  onChanged: (cb) => ipcRenderer.on('cheaper:changed', () => cb()),
});
