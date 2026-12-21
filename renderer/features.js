'use strict';
// Renderer half of the feature toggles. It only PRINTS and forwards clicks: src/features.js (main process) has
// validated the gateway's feature list and decided, from the gateway's own `editable` flag, which switches are live.
// The HTML builders are pure functions of a view-model, so scripts/test-features.js loads this same file under plain
// node and exercises them (module.exports branch below). Every gateway-supplied string goes through esc().

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.CheaperFeatures = api; api.start(root); }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LABEL = { off: 'Off', shadow: 'Shadow', on: 'On' };
  const HINT = { off: 'Does nothing', shadow: 'Measures what it would do and changes nothing', on: 'Active' };

  function switchHtml(f, busy) {
    const dis = !f.editable || busy;
    return '<div class="fsw" role="group" aria-label="' + esc(f.label) + ' state">' + f.states.map((s) =>
      '<button type="button" class="fs' + (f.state === s ? ' cur' : '') + '" data-fid="' + esc(f.id)
      + '" data-state="' + esc(s) + '"' + (dis ? ' disabled' : '') + ' aria-pressed="' + (f.state === s)
      + '" title="' + esc(f.editable ? HINT[s] : f.reason) + '">' + esc(LABEL[s] || s) + '</button>').join('') + '</div>';
  }

  // The long text (what is proven, the reason a switch is locked, the doc path) sits behind an info icon.
  function tipHtml(f, shown) {
    const lines = [f.proof, f.reason, f.docs ? 'Doc: ' + f.docs : ''].filter(Boolean);
    return '<button type="button" class="finfo" data-tip="' + esc(f.id) + '" aria-label="About ' + esc(f.label)
      + '" aria-expanded="' + (!!shown) + '">i</button>'
      + '<div class="ftip"' + (shown ? '' : ' hidden') + '>' + lines.map((l) => '<p>' + esc(l) + '</p>').join('') + '</div>';
  }

  function rowHtml(f, ctx) {
    const busy = ctx.busy && ctx.busy.has(f.id);
    return '<div class="frow' + (f.editable ? '' : ' fdim') + '" data-id="' + esc(f.id) + '">'
      + '<div class="ftxt"><div class="fname">' + esc(f.label) + tipHtml(f, ctx.tips && ctx.tips.has(f.id)) + '</div>'
      + '<div class="fsum">' + esc(f.summary) + '</div></div>' + switchHtml(f, busy) + '</div>';
  }

  function matches(f, q) {
    if (!q) return true;
    return (f.label + ' ' + f.id + ' ' + f.group + ' ' + f.summary).toLowerCase().includes(q);
  }

  function summaryText(view) {
    if (!view || view.state !== 'ok') return '';
    const c = view.counts;
    return c.on + ' on · ' + c.shadow + ' shadow · ' + c.off + ' off · ' + c.total + ' features';
  }

  // The list under the search box. Only the first group is open by default; a search opens every group it matches.
  function listHtml(view, ctx) {
    ctx = ctx || {};
    if (!view) return '<div class="off vmsg">Loading…</div>';
    if (view.state !== 'ok' && !view.groups) {
      return '<div class="off vmsg">' + esc(view.message || 'Features are unavailable right now.') + '</div>';
    }
    const q = String(ctx.q || '').trim().toLowerCase();
    let out = '';
    if (view.stale) out += '<div class="note">Showing the last list the gateway gave: ' + esc(view.message || '') + '</div>';
    if (view.kill) out += '<div class="note">The global kill switch is on: every layer is forced off.</div>';
    if (view.storeError) out += '<div class="note">Settings file problem: ' + esc(view.storeError) + '</div>';
    if (ctx.msg) out += '<div class="note fmsg" role="status">' + esc(ctx.msg) + '</div>';
    let first = true, shown = 0;
    for (const g of view.groups || []) {
      const items = g.items.filter((f) => matches(f, q));
      if (!items.length) continue;
      shown += items.length;
      const open = q ? true : (ctx.open && ctx.open.has(g.name)) || (first && !(ctx.open && ctx.open.size));
      first = false;
      out += '<details class="fgrp" data-group="' + esc(g.name) + '"' + (open ? ' open' : '') + '><summary>'
        + esc(g.name) + ' <span class="fcount">' + items.length + '</span></summary>'
        + items.map((f) => rowHtml(f, ctx)).join('') + '</details>';
    }
    if (!shown) out += '<div class="off vmsg">No feature matches “' + esc(ctx.q) + '”.</div>';
    return out;
  }

  // Wires the panel in a real window. Does nothing under node or when the preload bridge is missing.
  function start(win) {
    if (!win || !win.document || !win.cheaper || typeof win.cheaper.features !== 'function') return;
    const doc = win.document;
    const list = doc.getElementById('f-list');
    if (!list) return;
    const sum = doc.getElementById('f-sum');
    const search = doc.getElementById('f-search');
    const st = { view: null, q: '', msg: '', open: new Set(), tips: new Set(), busy: new Set() };

    function paint() {
      list.innerHTML = listHtml(st.view, st);
      if (sum) sum.textContent = summaryText(st.view);
    }
    async function tick() {
      try { st.view = await win.cheaper.features(); }
      catch (e) { st.view = { state: 'gateway-down', message: 'Features are unavailable right now.' }; }
      paint();
    }
    list.addEventListener('click', async (e) => {
      const tipBtn = e.target.closest && e.target.closest('button[data-tip]');
      if (tipBtn) {
        const id = tipBtn.getAttribute('data-tip');
        if (st.tips.has(id)) st.tips.delete(id); else st.tips.add(id);
        paint();
        return;
      }
      const b = e.target.closest && e.target.closest('button[data-fid]');
      if (!b || b.disabled) return;
      const id = b.getAttribute('data-fid');
      st.busy.add(id); st.msg = ''; paint();
      try {
        const r = await win.cheaper.setFeature(id, b.getAttribute('data-state'));
        if (r && r.view && (r.view.state === 'ok' || r.view.groups)) st.view = r.view;
        st.msg = r && r.ok ? '' : ((r && r.message) || 'The change did not apply.');
      } catch (err) { st.msg = 'The change did not apply.'; }
      st.busy.delete(id); paint();
    });
    list.addEventListener('toggle', (e) => {
      const g = e.target && e.target.getAttribute && e.target.getAttribute('data-group');
      if (!g) return;
      if (e.target.open) st.open.add(g); else st.open.delete(g);
    }, true);
    if (search) search.addEventListener('input', () => { st.q = search.value; paint(); });
    tick();
    setInterval(tick, 5000);
  }

  return { esc, switchHtml, tipHtml, rowHtml, matches, summaryText, listHtml, start };
});
