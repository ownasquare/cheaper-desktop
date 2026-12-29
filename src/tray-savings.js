'use strict';
// The figure beside the menu bar icon: what the gateway says routing has saved, the same
// `dollars.saved` the window's dashboard shows (all recorded routed calls). Read, never computed.
// `$—` when there is no answer or nothing priced; `~` marks a figure that is not fully measured.
// Spec 008's period-based figure (today / week / month) is not built yet; see docs/desktop/tray.md.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NONE = '$—';

function figure(metrics) {
  const d = metrics && metrics.dollars;
  const m = (metrics && metrics.measurement) || {};
  if (!d || typeof d.saved !== 'number' || !Number.isFinite(d.saved) || !(m.priced_calls > 0)) {
    return { title: NONE, detail: 'No priced routed calls yet' };
  }
  const estimate = m.dollars_basis !== 'measured';
  const money = (d.saved < 0 ? '-' : '') + '$' + Math.abs(d.saved).toFixed(2);
  return {
    title: (estimate ? '~' : '') + money,
    detail: 'Saved ' + (estimate ? 'about ' : '') + money + ' on ' + m.priced_calls + ' routed calls, all recorded',
  };
}

function fetchFigure(port, home = os.homedir()) {
  return new Promise((resolve) => {
    let token = '';
    try { token = fs.readFileSync(path.join(home, '.cheaper', 'dash.token'), 'utf8').trim(); } catch { /* none */ }
    const none = () => resolve({ title: NONE, detail: 'The gateway is not answering' });
    const req = http.get({ host: '127.0.0.1', port, path: '/metrics', timeout: 8000,
      headers: Object.assign({ host: 'localhost:' + port }, token ? { 'x-cheaper-token': token } : {}) }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return none();
        try { resolve(figure(JSON.parse(body))); } catch { none(); }
      });
      res.on('error', none);
    });
    req.on('error', none);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

// The dashboard lays out its five headline cards in one row from about this width.
function windowSize(workArea) {
  const fit = (want, have) => (have ? Math.min(want, have) : want);
  return { width: fit(1280, workArea && workArea.width), height: fit(900, workArea && workArea.height) };
}

module.exports = { NONE, figure, fetchFigure, windowSize };
