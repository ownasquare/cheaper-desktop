'use strict';
// Safe bridge between the renderer and the main process (contextIsolation is on).
const { contextBridge, ipcRenderer } = require('electron');

const ACCOUNT_CHANNELS = {
  load: 'account:load', refresh: 'account:refresh', clear: 'account:clear', signin: 'account:signin',
  manage: 'account:manage',
};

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
  // main -> renderer: state changed (install/uninstall/gateway toggled)
  onChanged: (cb) => ipcRenderer.on('cheaper:changed', () => cb()),

  // --- paid tier (exactly three additions; see scripts/check-account.js) ---
  // Account session. Resolves to the NON-SECRET view only {signedIn, accountId,
  // email, tier, expiresAt, ...}; refresh/access tokens never leave the main process.
  // `action` is mapped through a fixed table, never interpolated into a channel name.
  account: (action) => {
    const ch = ACCOUNT_CHANNELS[action || 'load'];
    return ch ? ipcRenderer.invoke(ch) : Promise.resolve(null);
  },
  // Subscription + savings-vs-fee comparison. opts: { refresh?: bool, peek?: {totals, sinceDays} }
  subscription: (opts) => ipcRenderer.invoke('account:subscription', opts || {}),
  // Opens the Own a Square checkout in the OS browser. No payment UI exists in-app.
  upgrade: () => ipcRenderer.invoke('account:upgrade'),
});
