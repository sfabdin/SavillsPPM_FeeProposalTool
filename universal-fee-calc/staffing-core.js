/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — page controller
   ------------------------------------------------------------
   Renders four views over the staffing store (window.UFC_Staff):
     • Bandwidth  — per-person point-in-time load heatmap (over/under).
     • Allocations— the editable matrix (add / edit / delete rows).
     • By Project — headcount + FTE roll-up, linked to fee-tool projects.
     • Actuals vs Expected — planned hours (alloc% × capacity) against
       ACTUAL hours from a Clockify SUMMARY export (user×project×month),
       dropped in manually today or auto-pulled from a Box file later.
       No live Clockify API — the file is pre-aggregated so it stays small.
   ============================================================ */
(function () {
  'use strict';
  /* The Staffing page is one program in seven files (split December 2026; it
     had grown past 3,600 lines). They share this object: each file puts on it
     what the others use, and takes what it needs from the files loaded before
     it. Something defined in a LATER file is reached as P.name at the moment it
     is called. Load order is the order in Staffing Matrix.html:
       staffing-core · allocations · views · mapping · clockify · sources · page */
  const P = window.UFC_StaffPage = {};
  const S = window.UFC_Staff;
  const STORE = window.UFC_Store;

  /* Auth header for our own /api/* endpoints — they validate the Box session.
     The adapter is the only thing that reads the token; a fallback that
     scanned localStorage for anything token-shaped used to live here. */
  async function apiHeaders() {
    try {
      const tok = window.UFC_Box && window.UFC_Box.getAccessToken ? await window.UFC_Box.getAccessToken() : null;
      if (tok) return { Authorization: 'Bearer ' + tok };
    } catch (e) {}
    return {};
  }

  /* ============================================================
     ACCESS WALL — fail-CLOSED. Bandwidth, pursuit staffing and
     utilization are leadership-sensitive.

     This used to be its OWN hardcoded allowlist, which silently
     drifted from store.js every time someone was added or removed
     (people granted admin elsewhere were denied here, with no
     obvious reason why). There is now ONE list, in the identity
     layer: isAdmin() covers full admins and tool admins — the
     latter being people who get the admin TOOLS while their
     project-data visibility stays member-scoped.
     ============================================================ */
  function staffAccessOk() {
    try { return !!(STORE && STORE.isAdmin && STORE.isAdmin()); } catch (e) { return false; }
  }
  function renderDenied() {
    const u = STORE.getCurrentUser();
    const canEsc = STORE.canImpersonate && STORE.canImpersonate();
    document.querySelector('.wrap').innerHTML = `
      <header class="head">
        <img class="logo" src="design-system/assets/savills_logo.png" alt="Savills">
        <div class="title-block"><h1>Staffing &amp; Bandwidth</h1><p class="tagline">Restricted tool.</p></div>
      </header>
      <div class="empty" style="padding:70px 40px">
        <div style="font-family:var(--font-display);font-weight:800;font-size:20px;color:var(--sav-navy);margin-bottom:10px">This tool is limited to staffing leadership.</div>
        <div style="max-width:460px;margin:0 auto;line-height:1.6">${canEsc ? 'You&rsquo;re previewing as' : 'You&rsquo;re signed in as'} <strong>${(u && u.username) ? String(u.username).replace(/[&<>"]/g,'') : '(no identity)'}</strong>, which isn't on the access list.${canEsc ? ' This is what they would see.' : ' If you need bandwidth or allocation information, contact Sarah Abdin.'}</div>
        <div style="margin-top:22px;display:flex;gap:10px;justify-content:center">
          ${canEsc ? '<button class="btn btn-primary" id="deny-back">← Back to my view</button>' : ''}
          <a href="Fee Generator.html" class="btn btn-secondary" style="text-decoration:none">System home</a>
        </div>
      </div>`;
    const b = document.getElementById('deny-back');
    if (b) b.onclick = () => { STORE.clearImpersonation(); window.location.reload(); };
  }

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));
  /* Search boxes live inside the tab they filter, and the tab is rebuilt as
     one innerHTML string — so a keystroke used to throw away the input mid-word
     and re-focus it. Now the rebuild waits until typing pauses, and the caret
     is put back where it was. */
  const debounce = (window.UFC_UI && window.UFC_UI.debounce) || ((fn) => fn);
  function searchBox(sel, apply) {
    const run = debounce((v) => {
      apply(v);
      const el = $(sel); if (!el) return;
      el.focus(); el.setSelectionRange(el.value.length, el.value.length);
    }, 150);
    return (e) => run(e.target.value);
  }
  const esc = window.UFC_UI.esc;
  const fmtH = (n) => n ? Math.round(n).toLocaleString() : '—';   // whole hours — a tenth of an hour is noise on a plan
  const fmtPct = (n) => n ? Math.round(n) + '%' : '';

  const state = {
    tab: 'actuals',
    unit: 'pct',                                            // 'pct' | 'hrs' — how every allocation figure is shown (the Show-as toggle)
    winStart: null, winLen: 12, incPursuit: true,
    group: '',                                              // practice group in view ('' = all) — see UFC_Staff.setViewGroup
    allocSearch: '', allocStatus: '', allocProject: '',
    projSearch: '', projClient: '',
    pplSearch: '', expandedRoster: new Set(), pplExpandInit: false,
    varProject: '', varPerson: '', varProjectQ: '', varPersonQ: '', gridMetric: 'plan', varGroup: 'project', varUnit: 'hours', varRate: 'cost', showMacro: true,
    expandedProjects: new Set(),
    clockifyReport: null, clockifyRaw: null,
    editingAlloc: null,
    mapSearch: '', mapOnlyProblems: false, mapAllFee: false, clockifyNames: null,
    /* Mapping navigator (Dec 2026, "the scroll takes forever"): which part of
       the tab is on screen, and a client / project / person / group pick. */
    mapView: (() => { try { const v = localStorage.getItem('ufc_staff_mapview_v1'); return ['projects', 'people', 'titles', 'all'].includes(v) ? v : 'projects'; } catch (e) { return 'projects'; } })(),
    mapClient: '', mapProject: '', mapPerson: '', mapGroup: '',
    compSearch: '', compSort: { key: 'behind', dir: -1 },   // Clockify Reporting table: filter + column sort
    compView: 'summary',                                    // 'summary' (grouped + sparklines) | 'grid' (month detail)
    bridgeOpen: false,                                      // "contract staffing" card starts rolled up — it can dwarf the page
    bridgeGroup: 'client',                                  // the bridge reads grouped: client · revenue leader · project
    bridgeGroupsOpen: new Set(),                            // which groups are unfolded (survives every re-render)
    dupOpen: false,                                         // "double-counted allocations" stays open while you work through it
    awardOpen: false,                                       // "awarded, still staffed as pursuit" card: unfolded to pick rows
    awardSkip: new Set(),                                   // allocation ids unticked in that card
    allocSort: { key: 'project', dir: 1 },                  // the allocations log: click a column to sort, again to flip
  };

  /* Practice-group picker. The short names are what people say out loud;
     the stored value is the fee tool's controlled service-line string. */
  const GROUP_SHORT = { 'Program & Project Management': 'PPM', 'Other Savills Group': 'Other' };
  const groupShort = (g) => GROUP_SHORT[g] || g;
  const GROUP_PREF = 'savills-ppm-staff-group-view';
  function applyGroup(g) {
    state.group = S.groupList().includes(g) ? g : '';
    S.setViewGroup(state.group || null);
    try { localStorage.setItem(GROUP_PREF, state.group); } catch (e) {}
  }
  function buildGroupOptions() {
    const sel = $('#grp-view'); if (!sel) return;
    let saved = ''; try { saved = localStorage.getItem(GROUP_PREF) || ''; } catch (e) {}
    applyGroup(saved);
    sel.innerHTML = '<option value="">All groups</option>' + S.groupList().map(g => `<option value="${esc(g)}" ${state.group === g ? 'selected' : ''}>${esc(groupShort(g))}</option>`).join('');
    sel.onchange = (e) => { applyGroup(e.target.value); P.renderAll(); };
  }

  function months() { const out = []; let c = state.winStart; for (let i = 0; i < state.winLen; i++) { out.push(c); c = S.ymAdd(c, 1); } return out; }

  /* ============================================================
     TWO VIEWS, ONE PAGE. The module as built is the LEADERSHIP view and
     stays admin-only. A revenue leader who opens the page gets the LEADER
     view (staffing-leader.js): their own projects through the same wall
     as everywhere else — time vs plan, their allocations, their mapping.
     Admins switch between the two at the top of the page and preview a
     specific leader with "Viewing as". Nothing in either view writes a
     fee project.
     ============================================================ */
  // the TEST page keeps its own View choice: an admin who once picked the classic leader view on the original page still opens the TEST page on Leadership
  const VIEW_KEY = 'ufc_staff_view_v2';          // v2: one page again (the TEST shell became the page), so everyone starts from the full module once
  /* SHOW AS % OR HOURS. One toggle in the dates row; every view reads it.
     A percentage is of the person's own capacity (part-timers against
     theirs), so hours = capacity hours × %. Project FTE × the month's hours
     at 100% is the project's hours. Emily's ask, November 2026. */
  const UNIT_KEY = 'ufc_staff_unit_v1';
  try { if (localStorage.getItem(UNIT_KEY) === 'hrs') state.unit = 'hrs'; } catch (e) {}
  const hrsMode = () => state.unit === 'hrs';
  const personHrs = (person, pct) => S.capacityHours(person) * (parseFloat(pct) || 0) / 100;
  const fmtH0 = (h) => Math.round(h).toLocaleString();
  /** A person's allocation % — or the hours per month it means — per the toggle. */
  const allocU = (person, pct) => hrsMode() ? fmtH0(personHrs(person, pct)) + ' h' : Math.round(parseFloat(pct) || 0) + '%';
  function setUnit(u) {
    state.unit = u === 'hrs' ? 'hrs' : 'pct'; try { localStorage.setItem(UNIT_KEY, state.unit); } catch (e) {}
    $$('#unit-view [data-unit]').forEach(b => b.classList.toggle('on', b.dataset.unit === state.unit));
  }
  P.viewMode = 'lead';                      // 'lead' (the full module) | 'team' (the module, scoped to a leader's team) | 'leader' (My projects)
  const LEADER = () => window.UFC_StaffLeader;
  /** The TEAM view: the whole module narrowed to what the org chart says is
      this person's team and to the projects they lead or their people are
      on (UFC_Staff.teamScope). Null when there is nothing to scope to. */
  function teamFor(user) {
    try { const u = user || STORE.getCurrentUser(); if (!u || !u.username) return null; const sc = S.teamScope(u.username, u); return (sc.people.length || sc.projects.length) ? sc : null; } catch (e) { return null; }
  }
  function leaderCapable(user) {
    try {
      const u = user || STORE.getCurrentUser();
      if (STORE.resolveLeader && (STORE.resolveLeader(u.username) || STORE.resolveLeader(u.name))) return true;
      const sc = LEADER() && LEADER().scope(u);
      return !!(sc && sc.fee.length);
    } catch (e) { return false; }
  }
  /** What this person may see: 'lead', 'leader' or null (denied). Admins keep
      their chosen mode; an impersonated non-admin is shown as a leader. */
  function resolveView() {
    if (staffAccessOk()) {
      let m = null; try { m = new URLSearchParams(location.search).get('view'); } catch (e) {}
      if (m !== 'leader' && m !== 'lead' && m !== 'team') { try { m = localStorage.getItem(VIEW_KEY); } catch (e) { m = null; } }
      P.viewMode = (m === 'leader' || m === 'team') ? m : 'lead';
      return P.viewMode;
    }
    // A revenue leader picks between the team view and "My projects" (time vs
    // plan, their own Clockify mapping). The choice is remembered per browser.
    const team = teamFor(), capable = leaderCapable();
    let pick = null; try { pick = new URLSearchParams(location.search).get('view') || localStorage.getItem(LEADER_VIEW_KEY); } catch (e) { pick = null; }
    if (pick === 'leader' && capable) { P.viewMode = 'leader'; return 'leader'; }
    if (team) { P.viewMode = 'team'; return 'team'; }
    if (capable) { P.viewMode = 'leader'; return 'leader'; }
    return null;
  }
  const LEADER_VIEW_KEY = 'ufc_staff_leader_view_v1';
  /** The real sign-in is an admin — true too while an admin previews a leader with "Viewing as". */
  function adminHere() {
    try {
      const realU = (STORE.getRealIdentity && STORE.getRealIdentity()) || {};
      return !!((STORE.isAdmin && STORE.isAdmin()) || (realU.username && STORE.adminEmails && STORE.adminEmails().includes(String(realU.username).toLowerCase())));
    } catch (e) { return false; }
  }
  /** May the signed-in leader change this project's staffing? Their own projects only (lead, relationship owner, team, grant, delegate). */
  function ownsFee(feeId) {
    try { const p = STORE.listProjects().find(x => String(x.id) === String(feeId)); return !!p && STORE.userOwnsProject(p, STORE.getCurrentUser()); } catch (e) { return false; }
  }
  /* LEADER WRITE GUARD — installed on UFC_Staff, so it sits under every save
     and delete on the page (the modal, the row buttons, the contract bridge,
     the duplicate fixer). A leader may change any allocation they can see:
     every row for someone in their team view (whoever's project it is on),
     and every row on a project they own (UFC_Staff.leaderMayWrite). Admins,
     and an admin previewing a leader, are never stopped. */
  function leaderWriteGuard(kind, row) {
    if (P.viewMode === 'lead' || adminHere()) return null;
    return S.leaderMayWrite(row, { ownsFee, team: S.viewTeam() });
  }
  function applyView() {
    const leader = P.viewMode === 'leader', team = P.viewMode === 'team';
    document.body.classList.toggle('leader-view', leader);
    document.body.classList.toggle('team-view', team);
    if (team) { const sc = teamFor(); S.setViewTeam(sc ? sc.people : []); S.setViewProjects(sc ? sc.projects : []); S.setViewClockifyTeam(sc && sc.team ? sc.team.ids : []); if (/^(sources|mapping)$/.test(state.tab)) state.tab = 'allocations'; }
    else { S.setViewTeam(null); S.setViewProjects(null); S.setViewClockifyTeam(null); if (state.tab === 'timeplan') state.tab = 'actuals'; }
    const sw = $('#view-switch'); if (sw) {
      const admin = staffAccessOk();
      sw.hidden = !(admin || (teamFor() && leaderCapable()));   // a leader with both views gets the two-way switch
      $$('#view-switch [data-view]').forEach(b => { b.classList.toggle('on', b.dataset.view === P.viewMode); if (b.dataset.view === 'lead') b.hidden = !admin; });
      const note = $('#view-switch .vs-note'); if (note) note.hidden = !admin;
    }
    const tabs = $('#tabs'), ltabs = $('#leader-tabs');
    if (tabs) tabs.hidden = leader; if (ltabs) ltabs.hidden = !leader;
    $$('.panel').forEach(pn => pn.classList.toggle('active', leader ? pn.id === 'p-lead-' + (state.leaderTab || 'time') : pn.id === 'p-' + state.tab));
  }
  function setupViewSwitch() {
    $$('#view-switch [data-view]').forEach(b => b.onclick = () => {
      if (!staffAccessOk()) {   // a leader: team view or My projects, never Leadership
        if (b.dataset.view !== 'leader' && b.dataset.view !== 'team') return;
        if (b.dataset.view === 'team' && !teamFor()) return;
        P.viewMode = b.dataset.view;
        try { localStorage.setItem(LEADER_VIEW_KEY, P.viewMode); } catch (e) {}
        applyView(); P.renderAll(); return;
      }
      P.viewMode = (b.dataset.view === 'leader' || b.dataset.view === 'team') ? b.dataset.view : 'lead';
      try { localStorage.setItem(VIEW_KEY, P.viewMode); } catch (e) {}
      applyView(); P.renderAll();
    });
    $$('#leader-tabs .tab').forEach(t => t.onclick = () => setLeaderTab(t.dataset.ltab));
  }
  /** From the team view's Time vs Plan: jump to My projects on a given tab (Mapping, My allocations). */
  function openMyProjects(tab) {
    if (!leaderCapable() && !staffAccessOk()) return;
    P.viewMode = 'leader';
    try { localStorage.setItem(staffAccessOk() ? VIEW_KEY : LEADER_VIEW_KEY, 'leader'); } catch (e) {}
    applyView(); setLeaderTab(tab || 'time');
  }
  function setLeaderTab(name) {
    state.leaderTab = name || 'time';
    $$('#leader-tabs .tab').forEach(x => x.classList.toggle('active', x.dataset.ltab === state.leaderTab));
    $$('.panel').forEach(pn => pn.classList.toggle('active', pn.id === 'p-lead-' + state.leaderTab));
    renderLeader();
  }
  function renderLeader() {
    const Lm = LEADER(); if (!Lm) return;
    const restore = P.keepScroll();
    try { Lm.render(state.leaderTab || 'time'); restore(); } catch (e) { console.error('leader view', e); const h = $('#p-lead-' + (state.leaderTab || 'time')); if (h) h.innerHTML = '<div class="empty">Could not draw this view — ' + esc(e.message || e) + '</div>'; }
  }
  function uCls(v) { if (!v) return 'u0'; if (v <= 85) return 'u1'; if (v <= 100) return 'u2'; if (v <= 120) return 'u3'; if (v <= 150) return 'u4'; return 'u5'; }
  /** Datalist inputs need an exact match to commit, but browsers don't always
      auto-complete what someone typed even when it uniquely identifies one
      option — so a good-faith partial ("Carlyle Investment Manag…") gets
      rejected outright. Falls back to a substring match across the given
      fields; only resolves when exactly one candidate matches, so an
      ambiguous partial still asks the person to be more specific. */
  function resolveTyped(typed, list, fields) {
    const v = typed.trim().toLowerCase(); if (!v) return null;
    const hits = list.filter(item => fields.some(f => String(item[f] || '').toLowerCase().includes(v)));
    return hits.length === 1 ? hits[0] : null;
  }
  function isPursuitAlloc(a) { return a.status === 'Pursuit' || a.type === 'Opportunity'; }
  /** Switch to a named tab (button highlight + panel + render). */
  function setTab(name) {
    const t = document.querySelector(`#tabs .tab[data-tab="${name}"]`);
    if (!t) return;
    // Data Sources and Mapping are the admin plumbing: the team view hides their
    // tabs, and a link inside a panel must not open them either.
    if (name === 'timeplan' && P.viewMode !== 'team') return setTab('actuals');   // the leader's own-projects view lives in the team view only
    if (P.viewMode === 'team' && /^(sources|mapping)$/.test(name)) { UFC_UI.toast('Data Sources and Mapping are kept by the admins. For your own projects\' Clockify mapping, switch to My projects.'); return; }
    state.tab = name;
    $$('#tabs .tab').forEach(x => x.classList.toggle('active', x === t));
    $$('.panel').forEach(p => p.classList.toggle('active', p.id === 'p-' + name));
    P.renderActive();
  }
  /** Wire every data-goto-tab link inside a container. */
  function wireGoto(sel) {
    $$(sel + ' [data-goto-tab]').forEach(a => a.onclick = (e) => { e.preventDefault(); e.stopPropagation(); setTab(a.dataset.gotoTab); });
  }

  /* ---------- identity bar (shared pattern) ---------- */
  function buildIdentityBar() {
    const sel = $('#id-user'); const label = document.querySelector('.identity-bar .id-label');
    const cur = STORE.getCurrentUser();
    if (!STORE.canImpersonate()) {
      if (sel) sel.style.display = 'none';
      if (label) label.textContent = 'Signed in as';
      let nameEl = document.getElementById('id-static-name');
      if (!nameEl && sel) { nameEl = document.createElement('span'); nameEl.id = 'id-static-name'; nameEl.style.cssText = 'font-family:var(--font-display);font-weight:700;font-size:13px;color:#fff;margin:0 4px;'; sel.parentNode.insertBefore(nameEl, sel.nextSibling); }
      if (nameEl) nameEl.textContent = cur.name || '(unrecognized)';
    } else {
      if (label) label.textContent = 'Viewing as'; if (sel) sel.style.display = '';
      const roster = STORE.impersonationRoster(); const imp = STORE.getImpersonation();
      sel.innerHTML = ['<option value="__me__">Me — admin · all</option>'].concat(roster.map(r => `<option value="${esc(r.username)}">${esc(r.name)} · ${r.role}</option>`)).join('');
      sel.value = imp ? esc(imp) : '__me__'; if (sel.selectedIndex < 0) sel.value = '__me__';
      sel.onchange = () => {
        const v = sel.value; if (v === '__me__') STORE.clearImpersonation(); else STORE.setImpersonation(v);
        // Previewing a non-admin shows the page as they get it: the leader view, or the door.
        const m = resolveView(); if (!m) { renderDenied(); return; }
        applyView(); P.renderAll();
      };
    }
    const roleEl = $('#id-role'), noteEl = $('#id-note');
    if (roleEl) { if (cur.role === 'admin') { roleEl.textContent = 'Admin · all teams'; roleEl.className = 'id-role admin'; } else { roleEl.textContent = 'Member'; roleEl.className = 'id-role member'; } }
    if (noteEl) noteEl.textContent = cur.impersonating ? 'Previewing ' + (cur.name || 'this person') : '';
  }

  /* Compact callout: who's freeing up over the next 3 months — surfaced on
     By Person (Bandwidth was folded into that view; this is the natural
     home for it now) since it's the "who can take the next assignment"
     question people come here for. Collapsed to a one-line summary by
     default; expands (native <details>, same pattern as matchAudit()) into
     a scrollable gradient timeline covering everyone active in the window,
     not just those freeing up. */

  /* ---------- ALLOCATIONS ---------- */
  /* ---------- Contract → Allocation bridge (lives on the Allocations tab —
     it proposes allocations, so it belongs where allocations are managed).
     Gaps are cached against the db snapshot so re-renders (search keystrokes)
     don't recompute the whole contract diff. ---------- */
  function bridgeGapsCached() {
    // Key on meta.updatedAt (stamped by every writeDb) — object identity is
    // useless here because writeDb caches the same mutated object.
    const db = S.readDb();
    const key = ((db.meta && db.meta.updatedAt) || '') + '|' + state.group;   // the group scopes which contract roles count
    if (state._gapsKey !== key) { state._bridgeGaps = S.contractStaffingGaps(); state._gapsKey = key; }
    return state._bridgeGaps || [];
  }

  // used by the other staffing-*.js files
  Object.assign(P, { S, STORE, apiHeaders, renderDenied, $, $$, searchBox, esc, fmtH, state, groupShort,
    buildGroupOptions, months, hrsMode, personHrs, fmtH0, allocU, setUnit, LEADER, teamFor, resolveView, adminHere,
    ownsFee, leaderWriteGuard, applyView, setupViewSwitch, openMyProjects, setLeaderTab, renderLeader, uCls,
    resolveTyped, isPursuitAlloc, setTab, wireGoto, buildIdentityBar, bridgeGapsCached });
})();
