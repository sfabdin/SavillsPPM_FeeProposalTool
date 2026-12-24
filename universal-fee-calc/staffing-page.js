/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — page start-up
   ------------------------------------------------------------
   The freshness strip, pending schedule shifts, My team, and init(),
   which wires the page once every other staffing-*.js file has loaded.
   Loaded LAST.
   ============================================================ */
(function () {
  'use strict';
  const P = window.UFC_StaffPage;
  const { $, $$, ageDays, agoTxt, allocFeePick, allocU, applyView, buildGroupOptions, buildIdentityBar, calDays,
    closeAllocModal, esc, fmtH, hrsMode, LEADER, leaderWriteGuard, months, openAllocModal, openMyProjects, personHrs,
    renderActuals, renderAllocations, renderCompliance, renderDenied, renderInsights, renderLeader, renderMapping,
    renderPeople, renderProjects, renderSources, resolveView, S, saveAllocModal, setLeaderTab, setTab, setUnit,
    setupViewSwitch, state, syncPctMax, teamFor, toast, unlinkedProjects, updateAwardHint, wireGoto, wireMailModal,
    wireMatrixImport, wireStaffSync } = P;


  /* ---------- freshness strip — the age of every feed, on every tab ---------- */
  function renderFreshness() {
    const el = $('#fresh-strip'); if (!el) return;
    try {
      const meta = S.readDb().meta || {};
      const am = S.actualsMeta();
      const aAge = ageDays(am.importedAt);
      const aDot = aAge == null ? 'bad' : aAge <= 7 ? 'ok' : aAge <= 21 ? 'warn' : 'bad';
      const unlinked = unlinkedProjects().length;
      let gapDot = 'warn', gapTxt = 'needs actuals', gapAge = 'load Clockify hours first';
      if (S.hasActuals()) {
        const comp = S.complianceRows(months(), { clockifyUsers: state.clockifyUsers || [] });
        const behind = comp.rows.filter(S.isBehind).length;
        const miss = comp.rows.reduce((s, r) => s + r.behindHrs, 0);
        gapDot = behind ? 'warn' : 'ok';
        gapTxt = behind ? behind + (behind === 1 ? ' person behind' : ' people behind') : 'everyone current';
        gapAge = behind ? fmtH(miss) + ' h missing this window' : 'nothing to chase';
      }
      const cell = (goto, k, dotCls, v, age) => `<button class="fs-cell" data-goto-tab="${goto}" type="button" title="Open ${goto === 'sources' ? 'Data Sources' : goto}">
        <span class="fs-k">${k}</span>
        <span class="fs-v"><span class="fs-dot ${dotCls}"></span>${v}</span>
        <span class="fs-age">${age}</span>
      </button>`;
      el.innerHTML =
        cell('sources', '③ Clockify actuals', aDot, aAge == null ? 'not loaded' : 'imported ' + esc(agoTxt(am.importedAt)) + (am.importedAt ? ' · ' + new Date(am.importedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''), (am.months || []).length ? (am.months || []).length + ' months of hours' : 'Compare runs blind without them') +
        cell('allocations', '① Allocations', 'ok', meta.updatedAt ? 'edited ' + esc(agoTxt(meta.updatedAt)) : 'no edits recorded', meta.updatedBy ? 'by ' + esc(meta.updatedBy) : 'maintained in this tool') +
        cell('mapping', '② Fee-tool links', unlinked ? 'warn' : 'ok', unlinked ? unlinked + ' unlinked' : 'all linked', unlinked ? 'no ② Contract line for those' : 'contract lines flowing') +
        cell('compliance', '⏱ Entry gaps', gapDot, gapTxt, gapAge);
      wireGoto('#fresh-strip');
    } catch (e) { console.error('freshness strip', e); el.innerHTML = ''; }
    renderSyncState();
  }
  /** The data bar's one-line answer to "are we looking at the same numbers?" */
  function renderSyncState() {
    const el = $('#st-sync'); if (!el) return;
    try {
      const meta = S.readDb().meta || {};
      const unpushed = S.hasUnpushedEdits ? S.hasUnpushedEdits() : false;
      const when = meta.updatedAt ? new Date(meta.updatedAt) : null;
      const stamp = when ? (calDays(meta.updatedAt) === 0 ? 'today ' : agoTxt(meta.updatedAt) + ' ') + when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'never';
      el.className = 'st-sync ' + (unpushed ? 'pending' : 'same');
      el.innerHTML = unpushed
        ? '<span class="st-sync-dot"></span>This browser has edits still being saved to Box'
        : '<span class="st-sync-dot"></span>Same as Box · staff.json saved ' + esc(stamp) + (meta.updatedBy ? ' by ' + esc(String(meta.updatedBy).split('@')[0]) : '');
    } catch (e) { el.textContent = ''; }
  }

  function renderCounts() {
    const allocs = S.listAllocations().filter(a => S.inView(a.personId));
    $('#cnt-alloc').textContent = '(' + allocs.length + ')';
    $('#cnt-proj').textContent = '(' + ((state.group || P.viewMode === 'team') ? new Set(allocs.map(a => a.project).filter(Boolean)).size : S.distinctProjects().length) + ')';
    $('#cnt-ppl').textContent = '(' + S.listPeople().filter(S.inView).length + ')';
  }
  /* Re-rendering a tab replaces its HTML, which used to throw the page back
     to the top after every edit. Remember where the reader was — the page's
     vertical scroll and the grid's horizontal scroll — and put it back once
     the new HTML is in, so an edit in the middle of By Person leaves you in
     the middle of By Person. */
  /* Re-rendering a view replaces its HTML. Two scroll positions have to
     survive that: the page's, and the one INSIDE every box that scrolls on
     its own (the By Project / By Person grids are capped at the viewport
     and scroll internally, so the page's scrollY says nothing about where
     the reader was). Every scrolled box is remembered by a stable key — its
     id, or its class plus its index among same-class boxes — and put back
     after the new HTML is in, then checked once more a frame later when
     the layout has settled. */
  function scrollKey(el) {
    if (el.id) return '#' + el.id;
    const cls = (el.className && typeof el.className === 'string') ? el.className.trim().split(/\s+/)[0] : el.tagName;
    const same = $$('.' + cls).filter(x => x !== document.documentElement && x !== document.body);
    return '.' + cls + ':' + same.indexOf(el);
  }
  function scrolledBoxes() {
    return $$('.wrap *').filter(el => el.scrollTop > 0 || el.scrollLeft > 0)
      .filter(el => !el.closest('.modal-ov'))
      .map(el => ({ key: scrollKey(el), top: el.scrollTop, left: el.scrollLeft }));
  }
  function keepScroll() {
    const y = window.scrollY;
    const boxes = scrolledBoxes();
    const put = () => {
      if (Math.abs(window.scrollY - y) > 2) window.scrollTo(0, y);
      boxes.forEach(b => {
        let el = null;
        if (b.key[0] === '#') el = document.getElementById(b.key.slice(1));
        else { const [cls, idx] = b.key.slice(1).split(':'); el = $$('.' + cls)[+idx] || null; }
        if (!el) return;
        if (b.top && el.scrollTop !== b.top) el.scrollTop = b.top;
        if (b.left && el.scrollLeft !== b.left) el.scrollLeft = b.left;
      });
    };
    return () => { put(); requestAnimationFrame(put); };
  }
  function renderActive() {
    const panel = $('#p-' + state.tab);
    const restore = keepScroll();
    try {
      if (state.tab === 'allocations') renderAllocations();
      else if (state.tab === 'projects') renderProjects();
      else if (state.tab === 'people') renderPeople();
      else if (state.tab === 'actuals') renderActuals();
      else if (state.tab === 'mapping') renderMapping();
      else if (state.tab === 'insights') renderInsights();
      else if (state.tab === 'compliance') renderCompliance();
      else if (state.tab === 'timeplan') { const Lm = LEADER(); if (Lm && Lm.renderTimeInto) Lm.renderTimeInto($('#p-timeplan')); }
      else if (state.tab === 'sources') renderSources();
      restore();
    } catch (e) {
      console.error('render failed', e);
      if (panel) panel.innerHTML = `<div class="empty" style="color:#8f2418"><b>This view hit an error:</b> ${esc(e.message)}<br><span class="vmini">${esc((e.stack || '').split('\n')[1] || '')}</span></div>`;
    }
  }
  function renderAll() {
    buildIdentityBar();
    if (P.viewMode === 'leader') { renderLeader(); return; }
    renderCounts(); renderFreshness(); renderShiftBanner(); renderOffRosterNote(); renderActive();
    // the step tiles above the tabs (staffing-shell.js) count rows too — keep them in step with an edit
    try { document.dispatchEvent(new CustomEvent('ufc:staff-rendered')); } catch (e) {}
  }

  /* ---- Pending schedule shifts — the people must follow the contract ----
     Reconciliation moved a project's schedule (and its contract staffing);
     the named-people allocations here did not move with it. One click
     applies the same shift to every allocation row on that project. */
  /* ---- My team: people who report to the leader in BambooHR but are not on
     the staffing roster. They have no allocations to show, so without this
     they would be missing from the team view with no sign of it. ---- */
  function renderOffRosterNote() {
    let bar = $('#offroster-bar');
    const sc = P.viewMode === 'team' ? teamFor() : null;
    const off = (sc && sc.team && sc.team.offRoster) || [];
    if (!off.length) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement('div'); bar.id = 'offroster-bar';
      bar.style.cssText = 'background:#fff8e6;border:1px solid #e0b84a;border-left:5px solid #e0b84a;padding:10px 16px;margin-bottom:14px;font-family:var(--font-body);font-size:12.5px;color:var(--sav-navy)';
      const anchor = $('#fresh-strip');
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(bar, anchor); else document.querySelector('.controls')?.after(bar);
    }
    const names = off.map(p => esc(p.name || p.email) + (p.title ? ' <span class="vmini">(' + esc(p.title) + ')</span>' : ''));
    bar.innerHTML = `<b>${off.length} ${off.length === 1 ? 'person reports' : 'people report'} to you in BambooHR but ${off.length === 1 ? 'is' : 'are'} not on the staffing roster</b>, so there is no staffing to show for them yet: ${names.slice(0, 15).join(', ')}${names.length > 15 ? ' and ' + (names.length - 15) + ' more' : ''}. Ask a staffing admin to add them to the roster.`;
  }
  function renderShiftBanner() {
    let bar = $('#shift-pending-bar');
    const pend = (S.pendingContractShifts ? S.pendingContractShifts() : [])
      .filter(x => x.months);
    if (!pend.length) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'shift-pending-bar';
      bar.style.cssText = 'background:#fdeaea;border:1px solid var(--sav-red);border-left:5px solid var(--sav-red);padding:12px 16px;margin-bottom:14px;font-family:var(--font-body);font-size:12.5px;color:var(--sav-navy)';
      const anchor = $('#fresh-strip');
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(bar, anchor);
      else document.querySelector('.controls')?.after(bar);
    }
    bar.innerHTML = '<strong style="font-family:var(--font-display);letter-spacing:.04em">SCHEDULES MOVED — allocations have not.</strong> '
      + 'Reconciliation shifted these projects; their contract staffing moved with them, the named-people rows below did not.'
      + pend.map(x => `<div style="margin-top:8px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span><b>${esc(x.name)}</b> moved ${x.months > 0 ? '+' : ''}${x.months} month${Math.abs(x.months) === 1 ? '' : 's'}${x.by ? ' · ' + esc(x.by) : ''}${x.at ? ' · ' + new Date(x.at).toLocaleDateString() : ''} · ${x.allocations} allocation row${x.allocations === 1 ? '' : 's'} here</span>
          <button class="btn" data-shift-apply="${esc(x.id)}" data-n="${x.months}" style="background:var(--sav-navy);color:#fff">Shift ${x.allocations ? x.allocations + ' row' + (x.allocations === 1 ? '' : 's') : 'allocations'} ${x.months > 0 ? '+' : ''}${x.months}mo</button>
          <button class="btn" data-shift-skip="${esc(x.id)}" title="Clear the flag without moving anything — the allocations were already right">Already handled</button>
        </div>`).join('');
    $$('#shift-pending-bar [data-shift-apply]').forEach(b => b.onclick = () => {
      const n = +b.dataset.n;
      let moved = 0;
      try { moved = S.shiftAllocationsForFeeProject(b.dataset.shiftApply, n); window.UFC_Store.clearStaffingShift(b.dataset.shiftApply); }
      catch (e) { UFC_UI.toast(e.message); return; }
      toast(moved ? `${moved} allocation row${moved === 1 ? '' : 's'} moved ${n > 0 ? '+' : ''}${n} month${Math.abs(n) === 1 ? '' : 's'} — bandwidth reflects the new dates.` : 'No allocation rows found for that project — flag cleared.');
      renderAll();
    });
    $$('#shift-pending-bar [data-shift-skip]').forEach(b => b.onclick = () => {
      try { window.UFC_Store.clearStaffingShift(b.dataset.shiftSkip); } catch (e) { UFC_UI.toast(e.message); return; }
      renderAll();
    });
  }

  function buildWindowOptions() {
    const sel = $('#win-start'); const now = new Date();
    const startY = now.getUTCFullYear() - 1;
    let opts = '';
    for (let y = startY; y <= startY + 3; y++) for (let m = 1; m <= 12; m++) { const ym = y + '-' + String(m).padStart(2, '0'); opts += `<option value="${ym}">${S.ymLabel(ym)}</option>`; }
    sel.innerHTML = opts;
    /* Opens on twelve months starting two months back (Sarah, Dec 2026:
       Oct 2026 – Sep 2027), so the last two months of actuals sit beside
       the year ahead. */
    const back = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));
    const def = back.getUTCFullYear() + '-' + String(back.getUTCMonth() + 1).padStart(2, '0');
    state.winStart = def; sel.value = def; state.winLen = 12;
    const wl = $('#win-len'); if (wl) wl.value = '12';
  }

  function init() {
    if (!resolveView()) { renderDenied(); return; }
    if (S.setWriteGuard) S.setWriteGuard(leaderWriteGuard);
    // A refused write from any row button surfaces as a toast, not a silent console error.
    const onRefused = (err, ev) => { if (err && err.writeGuard) { try { UFC_UI.toast(err.message); } catch (e2) {} if (ev && ev.preventDefault) ev.preventDefault(); } };
    window.addEventListener('error', (ev) => onRefused(ev.error, ev));
    window.addEventListener('unhandledrejection', (ev) => onRefused(ev.reason, ev));
    window.__UFC_STAFF_HOOKS__ = { months, openAllocModal, renderAll, setLeaderTab, setTab, openMyProjects, state, viewMode: () => P.viewMode, teamFor, hrsMode, allocU, personHrs };
    wireMatrixImport();
    wireStaffSync().then(() => {
      buildWindowOptions();
      buildGroupOptions();
      /* Land where the shell (staffing-shell.js) lands: the tab that was open
         last time, else Allocations. Starting on Compare drew a whole tab that
         was replaced a moment later, on every load. */
      let first = 'allocations';
      try { first = (JSON.parse(localStorage.getItem('ufc_staff_test_v1') || '{}') || {}).tab || first; } catch (e) {}
      if (first !== state.tab && document.querySelector('#tabs .tab[data-tab="' + first + '"]')) {
        state.tab = first;
        $$('#tabs .tab').forEach(x => x.classList.toggle('active', x.dataset.tab === first));
      }
      setupViewSwitch(); applyView();
    $('#month-hrs').value = S.monthHours();
    const gh = $('#gloss-hrs'); if (gh) gh.textContent = S.monthHours();
    $('#win-start').onchange = (e) => { state.winStart = e.target.value; renderActive(); };
    const step = (d) => { const nv = S.ymAdd(state.winStart, d); const sel = $('#win-start'); if ([...sel.options].some(o => o.value === nv)) { state.winStart = nv; sel.value = nv; renderActive(); } };
    $('#win-prev').onclick = () => step(-1);
    $('#win-next').onclick = () => step(1);
    $('#win-len').onchange = (e) => { state.winLen = +e.target.value; renderActive(); };
    setUnit(state.unit); $$('#unit-view [data-unit]').forEach(b => b.onclick = () => { setUnit(b.dataset.unit); renderAll(); });
    $('#month-hrs').onchange = (e) => { S.setMonthHours(+e.target.value); const g2 = $('#gloss-hrs'); if (g2) g2.textContent = S.monthHours(); renderActive(); };
    $('#inc-pursuit').onchange = (e) => { state.incPursuit = e.target.checked; renderActive(); };
    $('#export-snapshot-btn').onclick = async () => {
      if (typeof ExcelJS === 'undefined') { UFC_UI.toast('Excel library failed to load.'); return; }
      const btn = $('#export-snapshot-btn'); const orig = btn.textContent;
      btn.textContent = 'Building…'; btn.disabled = true;
      try { await window.UFC_buildAndDownloadStaffingSnapshot(); }
      catch (e) { console.error(e); UFC_UI.toast('Snapshot export failed: ' + e.message); }
      finally { btn.textContent = orig; btn.disabled = false; }
    };
    $$('#tabs .tab').forEach(t => t.onclick = () => setTab(t.dataset.tab));
    $('#am-close').onclick = closeAllocModal; $('#am-cancel').onclick = closeAllocModal; $('#am-save').onclick = saveAllocModal;
    $('#am-project').addEventListener('change', () => { const fee = allocFeePick($('#am-project').value); if (fee && !$('#am-client').value.trim()) $('#am-client').value = fee.client; });
    ['#am-person'].forEach(sel => { const el = $(sel); el.addEventListener('change', syncPctMax); el.addEventListener('input', syncPctMax); });
    ['#am-project', '#am-status', '#am-type'].forEach(sel => { const el = $(sel); el.addEventListener('change', updateAwardHint); el.addEventListener('input', updateAwardHint); });
    $('#alloc-modal').onclick = (e) => { if (e.target.id === 'alloc-modal') closeAllocModal(); };
    wireMailModal();
    renderAll();
    });
  }

  if (window.ufcReady && window.ufcReady.then) window.ufcReady.then(init); else document.addEventListener('ufc:ready', init);

  // used by the other staffing-*.js files
  Object.assign(P, { renderFreshness, renderSyncState, renderCounts, keepScroll, renderActive, renderAll });
})();
