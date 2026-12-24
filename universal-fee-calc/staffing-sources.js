/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — Data Sources
   ------------------------------------------------------------
   Every feed in one place: the org chart editor, staff.json sync with Box,
   the matrix re-import, the PPM Directory and the Excel round trip.
   ============================================================ */
(function () {
  'use strict';
  const P = window.UFC_StaffPage;
  const { $, $$, esc, fmtH, importCard, pullOrgNow, reportBlock, S, state, STORE, takeClockifyDrop, takeOrgDrop,
    toast, wireGoto, wireImport, wireLateness } = P;


  /* ---------- the org chart editor (Data Sources ④) ----------
     BambooHR is the starting point; an admin fixes what it gets wrong here:
     who someone reports to, which roster person an org record is, someone to
     leave out, someone BambooHR doesn't have. Edits are kept on top of the
     pull (UFC_Staff.setOrgEdit), so the next pull doesn't undo them. */
  const orgEd = { open: false, q: '', only: false };
  function orgLabels() {
    const people = Object.values(S.orgDb().people); const seen = {};
    people.forEach(p => { seen[p.name] = (seen[p.name] || 0) + 1; });
    const toKey = {}, toLabel = {};
    people.forEach(p => { const l = seen[p.name] > 1 ? p.name + ' (' + (p.title || p.email) + ')' : p.name; toKey[l.toLowerCase()] = p.email; toLabel[p.email] = l; });
    return { toKey, toLabel };
  }
  function orgEditorHtml() {
    const o = S.orgDb(), m = S.orgMatch(); const people = Object.values(o.people);
    const raw = S.orgRaw().people; const edits = S.orgEdits(); const { toLabel } = orgLabels();
    if (!people.length && !edits.length) return '';
    const roster = S.listPeople().filter(p => !p.isPool && p.active !== false).sort((a, b) => a.name.localeCompare(b.name));
    const q = orgEd.q.trim().toLowerCase();
    let list = people.filter(p => !orgEd.only || p.edited || p.added);
    if (q) list = list.filter(p => (p.name + ' ' + p.title + ' ' + (p.supervisor || '') + ' ' + p.email).toLowerCase().includes(q));
    list.sort((a, b) => a.name.localeCompare(b.name));
    const shown = list.slice(0, 80);
    const hidden = edits.filter(e => e.hidden);
    const rosterOpts = (p) => { const cur = 'rosterId' in p ? p.rosterId : (m.byOrgEmail[p.email] || ''); const auto = 'rosterId' in p ? '' : ' selected';
      return `<option value="__auto__"${auto}>${m.byOrgEmail[p.email] && !('rosterId' in p) ? 'Matched: ' + esc((S.getPerson(m.byOrgEmail[p.email]) || {}).name || '') : 'No match found'}</option><option value=""${'rosterId' in p && !p.rosterId ? ' selected' : ''}>Not on the roster</option>` + roster.map(r => `<option value="${esc(r.id)}"${'rosterId' in p && cur === r.id ? ' selected' : ''}>${esc(r.name)}</option>`).join(''); };
    const rows = shown.map(p => {
      const was = p.edited && 'bambooManager' in p && p.bambooManager !== p.supervisorEmail ? `<div class="vmini">BambooHR: ${esc((raw[p.bambooManager] || {}).name || p.bambooManager || 'nobody')}</div>` : '';
      return `<tr data-k="${esc(p.email)}"${p.edited || p.added ? ' style="background:#fff8e6"' : ''}>
        <td style="padding:5px 8px"><b>${esc(p.name)}</b>${p.title ? ` <span class="vmini">${esc(p.title)}</span>` : ''}${p.added ? ' <span class="vmini" style="color:var(--sav-red)">added here</span>' : ''}</td>
        <td style="padding:5px 8px"><input list="org-names" class="oe-mgr" value="${esc(p.supervisorEmail ? (toLabel[p.supervisorEmail] || p.supervisor || p.supervisorEmail) : '')}" placeholder="Nobody" style="width:200px">${was}</td>
        <td style="padding:5px 8px"><select class="oe-roster" style="max-width:220px">${rosterOpts(p)}</select></td>
        <td style="padding:5px 8px;white-space:nowrap">${p.added ? '<button class="btn btn-secondary oe-reset" title="Take this hand-added person off the org chart">Remove</button>' : (p.edited ? '<button class="btn btn-secondary oe-reset" title="Back to what BambooHR says">Undo edits</button> ' : '') + '<button class="btn btn-secondary oe-hide" title="Leave this person out of the org chart">Hide</button>'}</td></tr>`;
    }).join('');
    return `<details id="oe-details"${orgEd.open ? ' open' : ''} style="margin-top:12px"><summary style="cursor:pointer;font-weight:700">✎ Edit the org chart${edits.length ? ` <span class="vmini">· ${edits.length} edit${edits.length === 1 ? '' : 's'} kept on top of BambooHR</span>` : ''}</summary>
      <p class="vmini" style="margin:6px 0 8px">Change who someone reports to, which roster person they are, or leave them out. Your edits stay in place when the org chart is pulled again, and each row shows what BambooHR says underneath.</p>
      <div class="toolbar" style="gap:8px;flex-wrap:wrap"><input type="search" id="oe-q" placeholder="Find a person, title or manager…" value="${esc(orgEd.q)}" style="min-width:260px">
        <label class="vmini"><input type="checkbox" id="oe-only"${orgEd.only ? ' checked' : ''}> Only edited</label>
        <span class="vmini">${list.length} of ${people.length}${list.length > shown.length ? ' · showing the first ' + shown.length + ', search to narrow' : ''}</span></div>
      <datalist id="org-names">${Object.values(toLabel).sort().map(l => `<option value="${esc(l)}">`).join('')}</datalist>
      <div style="max-height:420px;overflow:auto;border:1px solid #EFEDE7"><table style="width:100%;border-collapse:collapse;font-size:12.5px"><thead><tr style="text-align:left;background:#f6f4ef"><th style="padding:5px 8px">Person</th><th style="padding:5px 8px">Reports to</th><th style="padding:5px 8px">On the roster as</th><th></th></tr></thead><tbody>${rows || '<tr><td colspan="4" style="padding:10px" class="vmini">Nobody matches.</td></tr>'}</tbody></table></div>
      <div class="toolbar" style="gap:8px;margin-top:8px;flex-wrap:wrap"><b class="vmini">Add someone BambooHR doesn't have:</b><input id="oe-add-name" placeholder="Name"><input id="oe-add-title" placeholder="Title (optional)"><input id="oe-add-mgr" list="org-names" placeholder="Reports to"><button class="btn btn-secondary" id="oe-add">Add</button></div>
      ${hidden.length ? `<div class="vmini" style="margin-top:8px">Hidden: ${hidden.map(e => `${esc((e.bamboo && e.bamboo.name) || (e.added && e.added.name) || e.key)} <a href="#" class="oe-unhide" data-k="${esc(e.key)}">show again</a>`).join(' · ')}</div>` : ''}
    </details>`;
  }
  function refreshOrgEditor(msg) {
    const box = $('#org-editor'); if (!box) return;
    box.innerHTML = orgEditorHtml(); wireOrgEditor();
    if (msg) toast(msg, 'ok');
  }
  function orgEditDo(fn, msg) {
    try { fn(); } catch (e) { UFC_UI.toast(e.message || String(e)); refreshOrgEditor(); return; }
    if (msg) toast(msg, 'ok');
    P.renderAll();   // the card's match counts and every team view follow the edit
  }
  function wireOrgEditor() {
    const d = $('#oe-details'); if (!d) return;
    d.ontoggle = () => { orgEd.open = d.open; };
    const q = $('#oe-q'); if (q) q.oninput = () => { orgEd.q = q.value; const pos = q.selectionStart; refreshOrgEditor(); const q2 = $('#oe-q'); if (q2) { q2.focus(); try { q2.setSelectionRange(pos, pos); } catch (e) {} } };
    const only = $('#oe-only'); if (only) only.onchange = () => { orgEd.only = only.checked; refreshOrgEditor(); };
    const keyOf = (el) => el.closest('tr').dataset.k;
    const nameOf = (k) => (S.orgDb().people[k] || {}).name || k;
    const typed = (v) => { const t = String(v || '').trim(); if (!t) return ''; const { toKey } = orgLabels(); const k = toKey[t.toLowerCase()]; if (!k) throw new Error('"' + t + '" is not on the org chart. Pick a name from the list, or add them below first.'); return k; };
    $$('#org-editor .oe-mgr').forEach(inp => inp.onchange = () => { const k = keyOf(inp); orgEditDo(() => S.setOrgEdit(k, { manager: typed(inp.value) }), nameOf(k) + ' now reports to ' + (inp.value.trim() || 'nobody') + '.'); });
    $$('#org-editor .oe-roster').forEach(sel => sel.onchange = () => { const k = keyOf(sel); orgEditDo(() => S.setOrgEdit(k, { rosterId: sel.value === '__auto__' ? null : sel.value }), 'Roster match for ' + nameOf(k) + ' saved.'); });
    $$('#org-editor .oe-reset').forEach(b => b.onclick = () => { const k = keyOf(b); const n = nameOf(k); orgEditDo(() => S.setOrgEdit(k, null), n + ' is back to what BambooHR says.'); });
    $$('#org-editor .oe-hide').forEach(b => b.onclick = () => { const k = keyOf(b); const n = nameOf(k); orgEditDo(() => S.setOrgEdit(k, { hidden: true }), n + ' is hidden from the org chart.'); });
    $$('#org-editor .oe-unhide').forEach(a => a.onclick = (e) => { e.preventDefault(); orgEditDo(() => S.setOrgEdit(a.dataset.k, { hidden: null }), 'Shown again.'); });
    const add = $('#oe-add'); if (add) add.onclick = () => { const n = $('#oe-add-name').value, t = $('#oe-add-title').value, mg = $('#oe-add-mgr').value; orgEditDo(() => S.addOrgPerson(n, t, typed(mg)), cleanToast(n) + ' added to the org chart.'); };
  }
  const cleanToast = (n) => String(n || '').trim();

  /* ---------- staff.json sync (Box) — makes the matrix + notes a shared,
     living document instead of per-browser state ---------- */
  function setStoreNote(mode, extra) {
    const el = $('#store-note'); if (!el) return;
    if (mode === 'box') { el.innerHTML = '● Shared · saves to <b>staff.json</b> in Box'; el.style.color = '#1f7a44'; }
    else if (mode === 'error') { el.textContent = '⚠ Box save failed — working locally. ' + (extra || ''); el.style.color = '#C0392B'; }
    else { el.textContent = 'Local to this browser — sign in to Box to share'; el.style.color = ''; }
  }
  async function wireStaffSync() {
    const Box = window.UFC_Box;
    if (!(Box && Box.enabled)) { setStoreNote('local'); return; }
    try {
      const remote = await Box.pullStaff();                 // resolves staff.json in the shared folder
      // MERGE rather than replace: anything saved locally but not yet pushed
      // (offline, failed push, another tab) survives the reconnect.
      // Box's copy is THE copy: taken wholesale unless this browser holds an
      // edit that never reached Box, in which case the two are merged and the
      // result pushed, so everyone in the room reads the same file.
      let adopted = null;
      if (remote) { adopted = S.adoptRemote ? S.adoptRemote(remote) : (S.mergeFromRemote ? S.mergeFromRemote(remote) : S.hydrateFromRemote(remote)); }
      else { await Box.uploadStaff(S.readDb()); S.markPushed && S.markPushed(S.currentRev()); }   // first run: seed staff.json from local
      let t = null, pushing = false;
      S.attachRemote((db) => {
        clearTimeout(t); pushing = true;
        const stamp = S.currentRev ? S.currentRev() : null;      // this write's local revision — marked pushed once Box has it
        t = setTimeout(async () => {
          try { Box.emitSync && Box.emitSync('syncing', 'staff.json'); await Box.uploadStaff(db); S.markPushed && S.markPushed(stamp); Box.emitSync && Box.emitSync('synced', ''); setStoreNote('box'); toast('Saved — synced to Box ✓'); P.renderSyncState(); directoryAutoPublish(); }
          catch (e) { Box.emitSync && Box.emitSync('error', 'staff.json: ' + e.message); setStoreNote('error', e.message); P.renderSyncState(); }
          finally { pushing = false; }
        }, 1200);
      });
      if (adopted === 'merged' && S.pushNow) S.pushNow();
      setStoreNote('box');
      // Mapping decisions shipped as code — applied once, here, after the merge
      // and with the push hook attached, so they land in Box like any edit.
      try { const n = S.applyMappingSeeds ? S.applyMappingSeeds() : []; if (n.length) { toast(n.length + ' mapping fix' + (n.length === 1 ? '' : 'es') + ' applied and saved.', 'ok'); } } catch (e) { console.warn('mapping seeds', e); }
      // Data repairs shipped as code (the allocations deep dive) — same rule: once, here, logged.
      try { const c = S.applyCleanupSeeds ? S.applyCleanupSeeds() : []; if (c.length) { const r = c[0]; toast(`Allocations cleanup applied: ${r.merges} people merged, ${r.renames} project names folded, ${r.deletes} duplicate rows removed, ${r.ended} row ended.`, 'ok'); if (state.winStart) P.renderAll(); } } catch (e) { console.warn('cleanup seeds', e); }
      // The daily Clockify drop: a newer file than the last one taken is committed here, once, through the Import button's own code.
      takeClockifyDrop().catch(e => console.warn('clockify drop', e));
      directoryAutoPublish({ ifOlderThanHours: 12 });   // fee statuses change on other pages: a day-old directory catches up here
      takeOrgDrop().catch(e => console.warn('org drop', e));
      // Live refresh: when the tab regains focus (and every 3 min) check the file's
      // etag; if a teammate saved, hydrate + re-render — mappings flow to everyone.
      const refresh = async () => {
        if (pushing || document.hidden || !Box.pullStaffIfChanged) return;
        // Never pull the rug while a row is being edited.
        if (state.editingAlloc !== null) return;
        const openModal = document.querySelector('#alloc-modal.open');
        if (openModal) return;
        try {
          const r = await Box.pullStaffIfChanged();
          if (r) {
            // Box's copy wholesale; merged only when this tab has edits it hasn't pushed.
            const how = S.adoptRemote ? S.adoptRemote(r) : (S.mergeFromRemote ? S.mergeFromRemote(r) : S.hydrateFromRemote(r));
            if (how === 'merged' && S.pushNow) S.pushNow();
            P.renderAll();
            toast('Refreshed — a teammate saved changes to staff.json.');
          }
        } catch (e) {}
      };
      document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
      setInterval(refresh, 180000);
      // The button: a fresh pull of staff.json on demand, so a room can line up on one file.
      const rb = $('#refresh-box');
      if (rb) rb.onclick = async () => {
        if (pushing) { toast('Saving first — try again in a moment.'); return; }
        rb.disabled = true; const orig = rb.textContent; rb.textContent = 'Pulling…';
        try {
          const r = await Box.pullStaff();
          if (!r) { toast('No staff.json in Box yet.'); return; }
          const how = S.adoptRemote ? S.adoptRemote(r) : S.mergeFromRemote(r);
          if (how === 'merged' && S.pushNow) S.pushNow();
          P.renderAll();
          toast(how === 'replaced' ? 'Refreshed from Box — this browser now shows exactly what Box holds.' : 'Refreshed from Box — your unsaved edits were kept and are being saved.');
        } catch (e) { toast('Refresh failed: ' + e.message); }
        finally { rb.disabled = false; rb.textContent = orig; }
      };
      P.renderSyncState();
    } catch (e) { setStoreNote('error', e.message); }
  }

  /* ---------- matrix file re-import ---------- */
  function wireMatrixImport() {
    const fi = $('#matrix-file'); if (!fi) return;
    fi.onchange = async () => {
      const f = fi.files[0]; fi.value = ''; if (!f) return;
      const res = await S.parseMatrixFile(f);
      if (res.error) { UFC_UI.toast('Import failed — ' + res.error); return; }
      const people = new Set(res.rows.map(r => r.person)).size, projects = new Set(res.rows.map(r => r.proj)).size;
      if (!confirm(`Replace the allocation matrix with “${f.name}”?\n\n${res.rows.length} allocations · ${people} people · ${projects} projects.\n\nClockify actuals and roster capacity/title edits are KEPT. Manually-added allocations and note edits made here since the last import are REPLACED by the sheet.`)) return;
      const out = S.importMatrix(res.rows, f.name);
      P.renderAll();
      toast(`Matrix replaced — ${out.allocations} allocations, ${out.people} people.`);
    };
  }

  /* ---------- DATA SOURCES — every feed in one place: what it is, what it
     drives, when it last moved, and the one control that refreshes it. The
     Clockify import card lives here now; Compare just reads the result. ---------- */
  function ageDays(iso) { return iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : null; }
  /** Calendar days, in the reader's own time zone — a stamp from yesterday
      afternoon is "yesterday", not "today", even when it is under 24 hours old. */
  function calDays(iso) { if (!iso) return null; const d = new Date(iso), n = new Date(); if (isNaN(d)) return null; return Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000); }
  function agoTxt(iso) {
    const d = calDays(iso);
    if (d == null) return 'never';
    if (d === 0) return 'today';
    if (d === 1) return 'yesterday';
    if (d < 45) return d + ' days ago';
    return new Date(iso).toLocaleDateString();
  }
  /** Project names still without a fee project — rows parked under an old matrix name. */
  function unlinkedProjects() { return S.legacyProjects().map(g => g.name); }

  async function askJobStatus() {
    if (state.jobStatus || state.jobAsking) return;
    state.jobAsking = true;
    try { const r = await fetch('/api/clockify-daily?status=1', { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status); state.jobStatus = await r.json(); }
    catch (e) { state.jobStatus = { error: String(e.message || e) }; }
    finally { state.jobAsking = false; if (state.tab === 'sources') renderSources(); }
  }
  /* ---------- ⑤ PPM Directory (directory-data.js) ----------
     The Intranet's org chart and project view. Preview builds it in this
     browser and opens it, writing nothing. Publish writes directory.json into
     Intranet / PPM Directory. Only after that first Publish do staffing and
     org-chart saves refresh it on their own (directoryAutoPublish). Admins
     only: Data Sources is closed to the team view. */
  const dirState = { pub: undefined, busy: '', report: null, error: '' };
  const DIR_OV_KEY = 'ppm-dir-overrides';
  const dirOverrides = () => { try { return JSON.parse(localStorage.getItem(DIR_OV_KEY) || '{}') || {}; } catch (e) { return {}; } };
  function directoryAutoPublish(opts) {
    const D = window.UFC_Directory; if (!D || P.viewMode === 'team') return;
    try { if (!(STORE.isAdmin && STORE.isAdmin(STORE.getCurrentUser()))) return; } catch (e) { return; }
    D.schedulePublish(opts);
  }
  function directoryCardHtml() {
    const D = window.UFC_Directory;
    if (!D) return '<h3>⑤ PPM Directory</h3><p class="vmini">directory-data.js is not loaded on this page.</p>';
    const pub = dirState.pub, r = dirState.report;
    const pd = pub && pub.data;
    const status = pub === undefined ? 'Checking Intranet / PPM Directory…'
      : pub === null ? `<span style="color:var(--sav-red)">Couldn't read Intranet / PPM Directory${dirState.error ? ': ' + esc(dirState.error) : ''}.</span>`
      : pd ? `Published ${esc(agoTxt(pd.publishedAt))}${pd.publishedBy ? ' by <b>' + esc(pd.publishedBy) + '</b>' : ''} · <b>${pd.stats.people}</b> people, <b>${pd.stats.clients}</b> clients, <b>${pd.stats.projects}</b> awarded projects, <b>${(pd.photoReport || {}).matched || 0}</b> headshots. Staffing and org-chart saves refresh it on their own.${D.status.error ? ` <span style="color:var(--sav-red)">Last automatic refresh failed: ${esc(D.status.error)}</span>` : ''}`
      : '<b>Not published.</b> Nothing is in Intranet / PPM Directory yet, and nothing is written until you press Publish.';
    let rep = '';
    if (r) {
      const st = r.stats; const ov = dirOverrides();
      const folders = (r.photoIndex.folders || []).filter(f => f.fileId);
      const unusedSet = new Set(r.photoReport.unusedFolders);
      const opts = (pid) => `<option value="">— pick a headshot —</option><option value="none"${ov[pid] === 'none' ? ' selected' : ''}>No photo (initials)</option>` + folders.filter(f => unusedSet.has(f.folderId) || ov[pid] === f.fileId).map(f => `<option value="${esc(f.fileId)}"${ov[pid] === f.fileId ? ' selected' : ''}>${esc(f.name)}</option>`).join('');
      const byId = {}; r.people.forEach(p => { byId[p.id] = p; });
      const missing = r.photoReport.unmatchedPeople.map(id => byId[id]).filter(Boolean);
      rep = `<div class="note-txt" style="margin-top:10px">Last ${esc(r.mode)}: <b>${st.people}</b> people (${r.people.filter(p => p.offChart).length} staffed but not in BambooHR), <b>${st.clients}</b> clients, <b>${st.projects}</b> awarded projects with a team${st.awardedWithNoTeam ? `, ${st.awardedWithNoTeam} awarded with nobody staffed (left out)` : ''}. ${st.openRolesLeftOut ? st.openRolesLeftOut + ' open-role rows left out. ' : ''}Headshots: <b>${r.photoReport.matched}</b> matched from ${folders.length} folders, scanned ${esc(agoTxt(r.photoIndex.scannedAt))}.${r.contactsReport ? ` Slack: <b>${r.contactsReport.slack}</b> of ${r.contactsReport.of} people (new hires get theirs once added to Main Source / directory-contacts.json).` : ''}${st.leftOut ? ` ${st.leftOut} marked as left, not shown.` : ''} Every view is listed on the Change Log.</div>
        ${missing.length ? `<details style="margin-top:8px"><summary style="cursor:pointer;font-weight:700">${missing.length} ${missing.length === 1 ? 'person has' : 'people have'} no headshot matched</summary><p class="vmini">Pick their folder from Intranet / Visual Assets / Headshots, or leave them on initials. Picks are used by the next Preview or Publish, and kept in the published file after that.</p>
          <table class="dt" style="max-width:640px">${missing.map(p => `<tr><td>${esc(p.name)}<div class="vmini">${esc(p.title || '')}</div></td><td><select class="dir-ov" data-pid="${esc(p.id)}">${opts(p.id)}</select></td></tr>`).join('')}</table></details>` : ''}`;
    }
    const busy = dirState.busy;
    return `<h3>⑤ PPM Directory <span class="vmini">(Intranet)</span></h3>
      <p>The read-only org chart and client / project view for everyone with the Box Intranet folder: <a href="PPM Directory.html" target="_blank" rel="noopener" style="font-weight:700">open the PPM Directory ↗</a>. Projects with someone staffed as Active (no pursuits); no open roles, no allocation %, no fees, rates or hours. Headshots come from Intranet / Visual Assets / Headshots.</p>
      <div class="note-txt">${status}</div>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button class="btn btn-secondary" id="dir-preview"${busy ? ' disabled' : ''}>👁 Preview</button>
        <button class="btn btn-primary" id="dir-publish"${busy || pub === null ? ' disabled' : ''}>Publish to Intranet</button>
        <button class="btn btn-secondary" id="dir-rescan"${busy ? ' disabled' : ''} title="Re-list every folder in Intranet / Visual Assets / Headshots (otherwise weekly)">↻ Re-scan headshots</button>
        ${busy ? `<span class="vmini" id="dir-busy">${esc(busy)}</span>` : ''}
      </div>
      <div class="note-txt" style="margin-top:8px">Share the preview with anyone who uses this tool (it is not on the Intranet): <a href="PPM Directory.html?preview=1" target="_blank" rel="noopener" id="dir-share-link" style="font-weight:700">preview link ↗</a> <button class="btn btn-secondary" id="dir-copy" style="padding:3px 9px;font-size:11.5px">Copy link</button>${dirState.shared ? ' · saved ' + esc(agoTxt(dirState.shared)) : ''}</div>${rep}`;
  }
  function redrawDirectoryCard() { const el = $('#dir-card'); if (el) { el.innerHTML = directoryCardHtml(); wireDirectoryCard(); } }
  async function refreshDirectoryStatus() {
    const D = window.UFC_Directory; if (!D) return;
    try { dirState.pub = await D.readPublished(); dirState.error = ''; }
    catch (e) { dirState.pub = null; dirState.error = e.message || String(e); }
    redrawDirectoryCard();
  }
  async function runDirectory(mode, rescan) {
    const D = window.UFC_Directory; if (!D || dirState.busy) return;
    const tab = mode === 'preview' ? window.open('about:blank', '_blank') : null;   // opened in the click, so no pop-up blocker
    dirState.busy = rescan ? 'Scanning headshot folders…' : (mode === 'preview' ? 'Building the preview…' : 'Publishing…'); redrawDirectoryCard();
    const onProgress = (n, of) => { const b = $('#dir-busy'); if (b) b.textContent = `Scanning headshot folders… ${n} / ${of}`; };
    try {
      let snap;
      if (mode === 'publish') snap = await D.publish({ rescan, overrides: dirOverrides(), onProgress });
      else snap = (await D.prepare({ rescan, overrides: dirOverrides(), onProgress, allowNoFolder: true })).snap;
      try { localStorage.setItem('ppm-dir-preview', JSON.stringify(snap)); } catch (e) {}
      // also save it where other tool users (and your phone) can open it — the tool's folder, not the Intranet
      if (mode === 'preview') { try { await D.saveSharedPreview(snap); dirState.shared = new Date().toISOString(); } catch (e) { dirState.shared = ''; toast('Preview built, but it could not be saved for others — ' + (e.message || e)); } }
      dirState.report = Object.assign({ mode: mode === 'publish' ? 'publish' : 'preview' }, snap);
      if (mode === 'publish') { try { localStorage.setItem(DIR_OV_KEY, '{}'); } catch (e) {} toast('PPM Directory published to Intranet ✓'); }
      if (tab) tab.location.href = 'PPM Directory.html?preview=1';
    } catch (e) {
      if (tab) tab.close();
      toast((mode === 'publish' ? 'Publish failed — ' : 'Preview failed — ') + (e.message || e));
    } finally { dirState.busy = ''; await refreshDirectoryStatus(); }
  }
  function wireDirectoryCard() {
    if (dirState.pub === undefined && !dirState._asked) { dirState._asked = true; refreshDirectoryStatus(); }
    const pv = $('#dir-preview'); if (pv) pv.onclick = () => runDirectory('preview', false);
    const cp = $('#dir-copy'); if (cp) cp.onclick = async () => {
      const url = new URL('PPM Directory.html?preview=1', location.href).href;
      try { await navigator.clipboard.writeText(url); toast('Preview link copied'); } catch (e) { prompt('Copy this link', url); }
    };
    const rs = $('#dir-rescan'); if (rs) rs.onclick = () => runDirectory('preview', true);
    const pb = $('#dir-publish'); if (pb) pb.onclick = () => {
      const first = !(dirState.pub && dirState.pub.data);
      if (!confirm(first ? 'Publish the PPM Directory to the Intranet?\n\nEveryone who can open the Box Intranet folder will see the org chart, clients, awarded projects and who is on them, with headshots. After this, staffing and org-chart saves keep it up to date on their own.' : 'Publish the PPM Directory again now?')) return;
      runDirectory('publish', false);
    };
    $$('#dir-card .dir-ov').forEach(sel => sel.onchange = () => { const ov = dirOverrides(); if (sel.value) ov[sel.dataset.pid] = sel.value; else delete ov[sel.dataset.pid]; try { localStorage.setItem(DIR_OV_KEY, JSON.stringify(ov)); } catch (e) {} toast('Kept — Preview or Publish to use it.'); });
  }

  function renderSources() {
    askJobStatus();
    const meta = S.readDb().meta || {};
    const has = S.hasActuals();
    const am = S.actualsMeta();
    const late = S.getLateness();
    const dot = (cls) => `<span class="fs-dot ${cls}" style="display:inline-block;margin-right:2px"></span>`;
    const aAge = ageDays(am.importedAt);
    const aDot = aAge == null ? 'bad' : aAge <= 7 ? 'ok' : aAge <= 21 ? 'warn' : 'bad';
    const unlinked = unlinkedProjects();
    const linkable = S.planProjects().filter(p => !p.internal).length;
    const unmappedCk = S.unmappedClockify();
    const lAge = ageDays(late.at);

    const row = (name, feeds, lastHtml, statusHtml, actionHtml) => `<tr>
      <td class="pname" style="white-space:nowrap">${name}</td>
      <td class="vmini" style="max-width:320px">${feeds}</td>
      <td>${lastHtml}</td>
      <td>${statusHtml}</td>
      <td style="white-space:nowrap">${actionHtml}</td>
    </tr>`;

    let html = `<div class="note-txt" style="margin:0 0 12px;padding:10px 14px;background:#fff;border:1px solid rgba(37,39,58,0.12);border-left:4px solid var(--sav-teal)">Everything the Review tabs read comes through here. Each feed shows when it last moved and who touched it — refresh a feed and every tab updates; nothing else on this page writes data behind your back.</div>
      <table class="dt" style="margin-bottom:18px"><thead><tr><th>Feed</th><th>What it drives</th><th>Last updated</th><th>Status</th><th>Refresh</th></tr></thead><tbody>
      ${row('③ Clockify actuals',
        'Compare, Clockify Reporting, Insights — every &ldquo;what actually happened&rdquo; number.',
        has ? `imported ${esc(agoTxt(am.importedAt))}${am.importedAt ? ` <span class="vmini">· ${new Date(am.importedAt).toLocaleString()}${state.drop && state.drop.pulledAt ? ' · drop pulled ' + new Date(state.drop.pulledAt).toLocaleString() : ''}</span>` : ''}<div class="vmini">${am.rows.toLocaleString()} rows · ${(am.months || []).length} month${(am.months || []).length === 1 ? '' : 's'}${(am.months || []).length ? ' · ' + esc(S.ymLabel(am.months[0]) + ' – ' + S.ymLabel(am.months[am.months.length - 1])) : ''}</div>` : '<span style="color:#8f2418">never loaded</span>',
        dot(aDot) + (aAge == null ? 'missing' : aAge <= 7 ? 'fresh' : aAge <= 21 ? 'aging' : 'stale'),
        '<a href="#import-anchor" style="font-weight:700">Import card below ↓</a>')}
      ${row('① Allocations <span class="vmini">(maintained in this tool)</span>',
        'The plan side of Compare, By Project, By Person, and the contract bridge. Edit rows on the <b>Allocations</b> tab, or take the whole matrix out to Excel with the <b>round trip</b> (pending contract adds come out as ready-made yellow rows), clean it up and put it back. The sheet re-import is only for starting over.',
        `${meta.updatedAt ? `Last edit ${esc(agoTxt(meta.updatedAt))}${meta.updatedBy ? ` by <b>${esc(meta.updatedBy)}</b>` : ''}` : '—'}<div class="vmini">${meta.matrixImportedAt ? `Seeded from ${esc(meta.matrixSource || 'JS sheet')} · ${new Date(meta.matrixImportedAt).toLocaleDateString()}` : 'No sheet import on record'}</div>`,
        dot('ok') + 'live',
        `<button class="btn btn-primary" id="rt-export" title="Every allocation plus every pending contract add (yellow rows — put ADD in Action to accept) in one editable workbook. Edit, then Put it back.">⇩ Excel round trip</button>
         <button class="btn btn-ghost" id="rt-import" title="Import the round-trip workbook you edited. You see every add, change and remove before anything is written.">⇪ Put it back</button><input type="file" id="rt-file" accept=".xlsx" hidden>
         <button class="btn btn-ghost" id="src-reimport" title="Replace ALL allocations from a fresh export of the staffing sheet (Data tab or CSV). Actuals and roster edits are kept.">⇪ Re-import sheet</button>`)}
      ${row('② Fee-tool contract lines',
        'The priced roles behind &ldquo;② Contract&rdquo; in Compare and the contract-vs-staffing checks.',
        `${linkable - unlinked.length} of ${linkable} projects linked`,
        dot(unlinked.length ? 'warn' : 'ok') + (unlinked.length ? unlinked.length + ' unlinked' : 'all linked'),
        '<a href="#" data-goto-tab="mapping" style="font-weight:700">Fix in Mapping →</a>')}
      ${row('🐌 Entry lateness',
        'The &ldquo;avg days to log&rdquo; column and lag KPI in Clockify Reporting.',
        late.at ? `${esc(agoTxt(late.at))} <span class="vmini">· ${new Date(late.at).toLocaleString()}</span>` : 'never pulled',
        dot(late.at ? (lAge <= 21 ? 'ok' : 'warn') : 'warn') + (late.at ? 'loaded' : 'optional'),
        '<button class="btn btn-ghost" id="pull-lateness">⟳ Pull lateness (API)</button>')}
      </tbody></table>
      <div class="note-txt" id="late-note" style="margin:-10px 0 14px"></div>`;

    // Data health — the gaps that quietly corrupt the numbers downstream.
    {
      const missEnd = S.listAllocations().filter(a => !a.end).length;
      const noTitle = S.listPeople().filter(p => p.active !== false && !(p.title || '').trim()).length;
      const bits = [];
      if (missEnd) bits.push(`<a href="#" data-goto-tab="allocations"><b>${missEnd}</b> allocation${missEnd === 1 ? '' : 's'} missing an end date</a>`);
      if (noTitle) bits.push(`<a href="#" data-goto-tab="mapping"><b>${noTitle}</b> ${noTitle === 1 ? 'person' : 'people'} without a title</a> (their cost rate reads $0)`);
      if (unlinked.length) bits.push(`<a href="#" data-goto-tab="allocations"><b>${unlinked.length}</b> project name${unlinked.length === 1 ? '' : 's'} still need a fee project</a> (rows under an old matrix name — no ② Contract line)`);
      if (unmappedCk.length) bits.push(`<a href="#" data-goto-tab="mapping"><b>${unmappedCk.length}</b> Clockify project${unmappedCk.length === 1 ? '' : 's'} with hours and no fee project</a> (${fmtH(unmappedCk.reduce((t, u) => t + u.hours, 0))} h shown as “no project”)`);
      if (bits.length) html += `<div class="note-txt" style="margin:0 0 14px;padding:8px 12px;background:#fdf6e3;border-left:3px solid #e8b563">🩺 Data health: ${bits.join(' · ')}</div>`;
    }

    {
      const d = state.drop; const taken = (S.readDb().meta || {}).clockifyDropAt;
      const js = state.jobStatus;   // from /api/clockify-daily?status=1 — booleans only
      const fo = state.firstOpen;    // this page's own first-open pull, if it ran
      const ckMissing = js && !js.error && js.configured && js.configured.clockify === false;
      const foTxt = !fo ? '' : fo.status === 'pulling' ? ' <b>Pulling today\'s hours now…</b>'
        : fo.status === 'failed' ? ` <b>This page tried to pull today's hours and Clockify or the proxy refused:</b> ${esc(fo.error || '')}. It tries again in an hour, or pull by hand below.`
        : fo.saveError ? ` Pulled by this page, but <b>Box would not save the file</b> (${esc(fo.saveError)}), so teammates will pull their own.` : '';
      const stale = d && calDays(d.pulledAt) > 0;
      const how = d && d.source === 'first-open' ? `pulled when ${d.pulledBy ? '<b>' + esc(String(d.pulledBy).split('@')[0]) + '</b>' : 'a teammate'} opened this page` : 'written by the scheduled job';
      html += `<div class="note-txt" style="margin:0 0 14px;padding:8px 12px;background:${d && !stale ? '#eaf6ee' : d ? '#fdf6e3' : '#fbe9e7'};border-left:3px solid ${d && !stale ? '#1f7a44' : d ? '#e8b563' : '#c0392b'}">⏰ <b>Daily pull:</b> ${d
        ? `clockify-latest.json in Box was ${how} ${esc(agoTxt(d.pulledAt))} <span class="vmini">· ${esc(new Date(d.pulledAt).toLocaleString())}</span>${taken === d.pulledAt ? ' and is in this book' : ' · <b>not yet committed here</b> (reload to take it)'}.`
        : `<b>no file in Box yet</b>, so the hours on this page are from the last manual pull${(S.actualsMeta().importedAt ? ' (' + esc(agoTxt(S.actualsMeta().importedAt)) + ')' : '')}.`}
        The first person to open this page each day pulls the day's hours from Clockify and saves them to Box with their own sign-in; everyone after takes that file.${ckMissing ? ' <b>Vercel is missing CLOCKIFY_API_KEY / CLOCKIFY_WORKSPACE_ID</b>, so no pull can run.' : ''}${foTxt}</div>`;
    }
    html += `<div id="import-anchor"></div>` + importCard(has, am);
    if (state.clockifyReport) html += reportBlock(state.clockifyReport);

    // ---- the org chart: who reports to whom, from BambooHR ----
    { const o = S.orgDb(); const m = S.orgMatch(); const oAge = ageDays(o.pulledAt); const oDot = oAge == null ? 'bad' : oAge <= 7 ? 'ok' : oAge <= 30 ? 'warn' : 'bad';
      const mgrs = S.orgManagers().slice(0, 8);
      html += `<div class="import-card" id="org-card"><h3>④ Org chart <span class="vmini">(BambooHR)</span></h3><p>Who reports to whom. A revenue leader's team view — their people's allocations, bandwidth and Clockify hours — is built from this tree, matched to the roster by work email, then by name.</p>
        <div class="note-txt">${o.pulledAt ? `${dot(oDot)}<b>${o.count}</b> people, pulled ${esc(agoTxt(o.pulledAt))} <span class="vmini">· ${new Date(o.pulledAt).toLocaleString()}</span> · <b>${Object.keys(m.byOrgEmail).length}</b> matched to the roster, <b>${m.unmatched.length}</b> in the org chart but not on the roster, <b>${m.rosterUnmatched.length}</b> on the roster but not in the org chart.` : `${dot('bad')}No org chart yet. The daily pull (<code>api/org-daily</code>) writes <code>org-latest.json</code> into Box every morning once <code>BAMBOO_SUBDOMAIN</code>, <code>BAMBOO_API_KEY</code> and (for the BW report) <code>BAMBOO_REPORT_ID</code> are set in Vercel; or pull it now. A 403 means BambooHR took the key but the person who made it can't see that report or its fields.`}
          <button class="btn btn-secondary" id="org-pull" style="margin-left:10px">⟳ Pull org chart now</button></div>
        ${(o.unresolved || []).length ? `<div class="vmini" style="padding:8px 0 0;color:var(--sav-red)">"Reports to" names in BambooHR that match nobody in the report, so those people have no manager here: ${o.unresolved.slice(0, 12).map(esc).join(', ')}${o.unresolved.length > 12 ? ' and ' + (o.unresolved.length - 12) + ' more' : ''}.</div>` : ''}${o.pulledAt ? `<div class="vmini" style="padding:8px 0 0">Largest teams: ${mgrs.map(x => `<b>${esc(x.name)}</b> ${x.reports}`).join(' · ') || '—'}${m.rosterUnmatched.length ? `<br>On the roster, not in the org chart: ${m.rosterUnmatched.slice(0, 12).map(p => esc(p.name)).join(', ')}${m.rosterUnmatched.length > 12 ? ' and ' + (m.rosterUnmatched.length - 12) + ' more' : ''} — a typed email on the roster (Clockify Reporting → nudges) is how a name is matched when the names differ.` : ''}</div>` : ''}
        <div id="org-editor">${orgEditorHtml()}</div>
      </div>`; }
    html += `<div class="import-card" id="dir-card">${directoryCardHtml()}</div>`;
    $('#p-sources').innerHTML = html;
    wireDirectoryCard();
    { const b = $('#org-pull'); if (b) b.onclick = () => pullOrgNow(b); }
    wireOrgEditor();
    wireImport();
    wireGoto('#p-sources');
    const mr = $('#src-reimport'); if (mr) mr.onclick = () => $('#matrix-file').click();
    wireRoundTrip();
    wireLateness();
  }

  /* ---------- Excel round trip: export → edit → put it back (staffing-roundtrip.js) ---------- */
  function wireRoundTrip() {
    const RT = window.UFC_StaffRoundTrip; if (!RT) return;
    const ex = $('#rt-export'), im = $('#rt-import'), fi = $('#rt-file');
    if (ex) ex.onclick = async () => {
      ex.disabled = true;
      try { const r = await RT.exportRoundTrip(); toast(`Exported ${r.existing.length} allocations` + (r.pending.length ? ` and ${r.pending.length} pending add${r.pending.length === 1 ? '' : 's'} (yellow rows — put ADD in Action to accept)` : '') + '.'); }
      catch (e) { toast('Export failed — ' + (e.message || e)); }
      finally { ex.disabled = false; }
    };
    if (im && fi) {
      im.onclick = () => fi.click();
      fi.onchange = async () => {
        const f = fi.files[0]; fi.value = ''; if (!f) return;
        let plan;
        try { plan = RT.buildPlan(await RT.parseWorkbook(f)); }
        catch (e) { toast('Import failed — ' + (e.message || e)); return; }
        const n = plan.adds.length + plan.updates.length + plan.removes.length;
        const msg = `Put back “${f.name}”?\n\n` + RT.describePlan(plan);
        if (!n) { alert(msg + '\n\nNothing to write.'); return; }
        if (!confirm(msg + '\n\nWrite these ' + n + ' change' + (n === 1 ? '' : 's') + '? The trail records the sweep under your name.')) return;
        const out = S.applyRoundTrip(plan);
        state._gapsKey = null;
        P.renderAll();
        toast(`Round trip applied — ${out.added} added, ${out.changed} changed, ${out.removed} removed.`);
      };
    }
  }

  // used by the other staffing-*.js files
  Object.assign(P, { wireStaffSync, wireMatrixImport, ageDays, calDays, agoTxt, unlinkedProjects, renderSources });
})();
