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

  // ---- tier migration readiness ---------------------------------------------------
  function readinessHtml(view) {
    const title = 'Tier migration readiness';
    if (!view || view.state !== 'ok') return message(title, (view && view.message) || 'Loading…');
    const pills = view.pills.map((p) => '<span class="rpill" style="--p:' + pc(p.fill) + '" title="' + esc(p.text) + '">' + esc(p.text) + '</span>').join('');
    return head(title) + '<div class="vsub" style="white-space:normal;margin:0 0 8px">Share of your current traffic that could drop one tier.</div>'
      + '<div class="pills">' + pills + '</div>' + (view.note ? '<div class="note">' + esc(view.note) + '</div>' : '');
  }
  // Sits beside the savings-versus-fee card when that card exists (Workstream 4); otherwise
  // it stays in the analytics grid. Moved once, never recreated.
  function placeReadiness(doc) {
    const el = doc.getElementById('viz-readiness'), fee = doc.getElementById('fee-card');
    if (el && fee && fee.parentNode && el.previousElementSibling !== fee) {
      el.style.marginTop = '10px';
      fee.parentNode.insertBefore(el, fee.nextSibling);
    }
  }

  // ---- savings peek (mini bars) -------------------------------------------------
  const TIER_CLASS = ['haiku', 'sonnet', 'opus'];
  const sdot = (st) => (st === 'supported' ? '<span style="color:var(--green)">●</span>'
    : st === 'experimental' ? '<span style="color:var(--amber)">◐</span>' : '<span style="color:var(--mut)">○</span>');

  // One row per harness: name and count on top, then a thin bar (amber = calls that could
  // have used a cheaper model, slate = the rest) with the dollars to the RIGHT of the bar.
  function peekHarnessesHtml(view, startIdx) {
    let i = startIdx || 0;
    return (view.harnesses || []).map((h) => {
      if (!h.hasCalls) {
        return '<div class="prow"><div class="vl"><span class="vf">' + sdot(h.status) + ' ' + esc(h.label) + '</span></div>'
          + '<div class="vsub" style="white-space:normal">' + esc(h.note) + '</div></div>';
      }
      return '<div class="prow" role="img" aria-label="' + esc(h.aria) + '" style="--d:' + pc(h.geo.down) + ';--i:' + (i++) + '">'
        + '<div class="vl"><span class="vf">' + sdot(h.status) + ' ' + esc(h.label) + '</span>'
        + '<span class="vsub" style="margin:0" title="' + esc(h.ratioText) + ' of calls">' + esc(h.countText) + '</span></div>'
        + '<div class="pbar"><div class="ptrk"><i></i></div><span class="pval">' + esc(h.savedText) + '</span></div></div>';
    }).join('');
  }

  // Top opportunities, each with a micro bar scaled to the largest, so rank reads before numbers.
  function peekOppsHtml(view, startIdx) {
    let i = startIdx || 0;
    return (view.opportunities || []).map((e) => {
      const cls = TIER_CLASS.includes(e.to) ? e.to : 'fam';
      return '<div class="prow" style="--m:' + pc(e.geo.bar) + ';--i:' + (i++) + '">'
        + '<div class="orow"><span class="pill ' + cls + '">' + esc(e.from) + '→' + esc(e.toLabel) + '</span>'
        + '<span class="otext">' + esc(e.text) + '</span><span class="amber">' + esc(e.savedText) + '</span></div>'
        + '<div class="mbar"><i></i></div></div>';
    }).join('');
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
    el.innerHTML = html;
    if (animate) animateIn(el);
  }
  // Call straight after setting innerHTML, before anything can lay the new nodes out: the
  // bars are styled at zero width (`pre`) for one forced reflow, then released to transition.
  function animateIn(el) {
    el.classList.add('pre');
    void el.offsetWidth;
    el.classList.remove('pre');
  }

  function render(doc, snap) {
    placeReadiness(doc);
    paint(doc, 'viz-readiness', readinessHtml((snap && snap.readiness) || (snap && snap.message ? { state: 'unavailable', message: snap.message } : null)), false);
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

  return { esc, waterfallHtml, effortHtml, readinessHtml, placeReadiness, peekHarnessesHtml, peekOppsHtml, animateIn, paint, render, start };
});
