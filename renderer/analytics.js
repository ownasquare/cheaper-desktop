'use strict';
// Renderer half of the savings-analytics visualizations (Workstream 7).
//
// This file only PRINTS. src/analytics.js (main process) has already validated the
// gateway payload, formatted every string and computed every bar width; nothing here
// does arithmetic beyond clamping a number it was handed into 0..100. The HTML
// builders are pure functions of a view-model, so scripts/test-analytics.js loads this
// same file under plain node and exercises them (module.exports branch below).
//
// Every gateway-supplied string goes through esc(). Colours are built from NUMERIC hue
// values only, so gateway data can never inject markup or CSS.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.CheaperViz = api; api.start(root); }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pc = (n) => (Number.isFinite(+n) ? Math.max(0, Math.min(100, +n)) : 0).toFixed(1) + '%';

  function head(title, right) {
    return '<div class="vh"><h3>' + esc(title) + '</h3>' + (right ? '<span class="vt">' + esc(right) + '</span>' : '') + '</div>';
  }
  function message(title, text) {
    return head(title) + '<div class="off vmsg">' + esc(text) + '</div>';
  }

  // ---- waterfall --------------------------------------------------------------
  function waterfallHtml(view) {
    const title = 'Where the savings came from';
    if (!view || view.state !== 'ok') return message(title, (view && view.message) || 'Loading…');
    const t = view.totals || {};
    const right = t.savedText ? 'saved ' + t.savedText + (t.savedPct != null ? ' · ' + t.savedPct + '%' : '') : '';
    const rows = view.rows.map((r, i) => {
      const g = r.geo || {};
      const style = '--t:' + pc(g.track) + ';--a:' + pc(g.actual) + ';--s:' + pc(g.saved) + ';--o:' + pc(g.over) + ';--i:' + i;
      return '<div class="vrow" role="img" aria-label="' + esc(r.aria) + '" style="' + style + '">'
        + '<div class="vl"><span class="vf">' + esc(r.family) + '</span>'
        + '<span class="vs' + (r.negative ? ' neg' : '') + '">' + esc(r.savedText) + (r.negative ? ' extra' : ' saved') + '</span></div>'
        + '<div class="vbar"><i class="trk"></i><i class="act"></i><i class="sav"></i><i class="ovr"></i></div>'
        + '<div class="vsub">paid ' + esc(r.actualText) + ' of ' + esc(r.ceilingText) + '</div>'
        + (r.topLabel ? '<div class="vsub" title="' + esc(r.topLabel) + '">' + esc(r.topLabel) + '</div>' : '')
        + '</div>';
    }).join('');
    return head(title, right) + rows + (view.note ? '<div class="note">' + esc(view.note) + '</div>' : '');
  }

  // ---- reasoning-level comparison ---------------------------------------------
  // Per family: one column per effort level, two vertical bars each -- spend in the
  // family's own hue (lighter = more effort) and the saving in amber (red if it LOST money).
  // Hue and lightness arrive as numbers and are rebuilt into hsl() here, so no colour string
  // from the gateway is ever interpolated into CSS.
  const num = (n, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(+n) ? Math.round(+n) : lo));
  function effortHtml(view) {
    const title = 'Savings by requested effort';
    if (!view || view.state !== 'ok') return message(title, (view && view.message) || 'Loading…');
    let idx = 0;
    const body = view.groups.map((g) => {
      const cols = view.rows.filter((r) => r.familyKey === g.key).map((r) => {
        const style = '--sp:' + pc(r.geo.spend) + ';--sv:' + pc(r.geo.save) + ';--hue:' + num(r.hue, 0, 359)
          + ';--lt:' + num(r.light, 20, 90) + '%;--i:' + (idx++);
        return '<div class="ecol' + (r.noKnob ? ' nk' : '') + '" role="img" aria-label="' + esc(r.aria) + '" style="' + style + '">'
          + '<div class="epair"><i class="ebar sp"></i><i class="ebar sv' + (r.loss ? ' ls' : '') + '"></i></div>'
          + '<div class="elab">' + esc(r.level) + '</div>'
          + '<div class="eval' + (r.weak ? ' weak' : '') + '">' + esc(r.savedText) + '</div>'
          + '<div class="evsub">' + esc(r.spendText) + '</div></div>';
      }).join('');
      return '<div class="efam"><div class="vl"><span class="vf">' + esc(g.label) + '</span>'
        + '<span class="vsub" style="margin:0">' + esc(g.spendText) + ' spent · ' + esc(g.savedText) + ' saved</span></div>'
        + '<div class="ecols">' + cols + '</div></div>';
    }).join('');
    return head(title) + body + (view.note ? '<div class="note">' + esc(view.note) + '</div>' : '');
  }

  // ---- paint + poll -----------------------------------------------------------
  // `sigs` remembers the last HTML per container so an unchanged poll touches no DOM.
  // A view flagged animate starts every bar at zero width (the `pre` class) and releases
  // them on the next frame; anything else is rendered at its final width at once.
  const sigs = new Map();
  function paint(doc, id, html, animate) {
    const el = doc.getElementById(id);
    if (!el || sigs.get(id) === html) return;
    sigs.set(id, html);
    if (animate) el.classList.add('pre');
    el.innerHTML = html;
    if (animate) { void el.offsetWidth; el.classList.remove('pre'); }
  }

  function render(doc, snap) {
    if (!snap || snap.state !== 'ok') {
      const msg = (snap && snap.message) || 'Loading…';
      paint(doc, 'viz-waterfall', waterfallHtml({ state: 'unavailable', message: msg }), false);
      paint(doc, 'viz-effort', effortHtml({ state: 'unavailable', message: msg }), false);
      return;
    }
    paint(doc, 'viz-waterfall', waterfallHtml(snap.waterfall), !!(snap.waterfall && snap.waterfall.animate));
    paint(doc, 'viz-effort', effortHtml(snap.effort), !!(snap.effort && snap.effort.animate));
  }

  function start(win) {
    const api = win.cheaper;
    if (!api || typeof api.analytics !== 'function') return; // older preload: leave the page as it was
    const doc = win.document;
    let busy = false;
    async function poll() {
      if (busy || doc.hidden) return;
      busy = true;
      try { render(doc, await api.analytics()); } catch (e) { /* keep the last paint */ } finally { busy = false; }
    }
    poll();
    setInterval(poll, 3000);
    // A window that was hidden when the first poll fired (tray-launched, minimized) paints
    // the moment it is shown, not up to 3s later.
    doc.addEventListener('visibilitychange', poll);
  }

  return { esc, waterfallHtml, effortHtml, paint, render, start };
});
