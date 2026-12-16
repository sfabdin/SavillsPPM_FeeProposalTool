/* ============================================================
   SAVILLS PPM · GLOBAL NAV  (self-injecting hamburger menu)
   ------------------------------------------------------------
   Drop <script src="universal-fee-calc/nav.js"></script> on any
   page and it adds a fixed hamburger button + slide-out menu
   linking every tool. Highlights the current page. Admin-only
   items hide for non-admins once the data layer reports
   identity. Admin and executive items start HIDDEN and are revealed on
   proof — fail closed — so a revenue leader never sees the admin groups
   flash for the second before the identity check lands.
   ============================================================ */
(function () {
  'use strict';
  // Every tool in the system, in order of importance and daily use.
  // `admin:true` = only show to admins. `desc` = the mouseover explanation.
  // `cta:true` = the yellow "start here" action. `sub:'…'` = rendered under
  // an indented sub-heading inside its group (rarely-used one-time tools).
  const LINKS = [
    // The menu follows the life of a dollar: pursue and price it, plan the
    // people, commit the number, track the money, report it. Then the two
    // buckets that are not stages — keeping the data clean, and admin.
    // ── 1 · Pursue & price ──
    { href: 'Universal Fee Calculator.html', label: '+ New Project',       group: 'Pursue & price', cta: true,
      desc: 'Start a new fee proposal in the Fee Calculator — team, rates, phases, monthly schedule.' },
    { href: 'Projects Index.html',           label: 'Projects Index',      group: 'Pursue & price',
      desc: 'Every proposal and project in one place — search, filter, and open.' },
    { href: 'Ingestion Studio.html',         label: 'Ingestion Studio',    group: 'Pursue & price',
      desc: 'Turn an existing proposal into a project record: paste or upload a fee matrix or proposal document, check every rate against the grid, then open it in the calculator. (Admins also get the bulk revenue-workbook import here.)' },
    { href: 'Benchmarking Dashboard.html',   label: 'Benchmarking',        group: 'Pursue & price',
      desc: 'Benchmark a proposal against a cohort, or compare up to five side by side — fee, team mix, rates, scope.' },
    { href: 'Proposal Analytics.html',       label: 'Proposal Analytics',  group: 'Pursue & price',
      desc: 'Pipeline and win/loss analytics — where proposals come from and why we win or lose.' },
    // ── 2 · Plan the people (admins: everything; a revenue leader: their team) ──
    { href: 'Staffing Matrix.html',          label: 'Staffing, Bandwidth & Clockify', group: 'Plan the people',
      desc: 'Who is working on what and how loaded they are, in the order the work happens — Allocations, Staffing, Tracking — with the data up top. A revenue leader sees it scoped to their team from the org chart.' },
    { href: 'PPM Directory.html',            label: 'PPM Directory',       group: 'Plan the people',
      desc: 'The org chart and our clients and awarded projects, with headshots: search a person, project or client and see who is on what. Read-only, and open to everyone with the Box Intranet folder.' },
    // ── 3 · Commit the number ──
    { href: 'Revenue Projections.html',      label: 'Revenue Projections', group: 'Commit the number',
      desc: 'Monthly revenue outlook across the whole portfolio — booked plus probability-weighted pipeline.' },
    { href: 'Monthly Confirmed Book.html',   label: 'Monthly Confirmed Book', group: 'Commit the number',
      desc: 'Confirm your book once a month, see who has and who has not, and (admins) open and lock each month.' },
    // ── 4 · Track the money (admin) ──
    { href: 'Revenue Reconciliation.html',   label: 'Financial Tracking',  group: 'Track the money', admin: true,
      desc: 'Finance\'s monthly book, built from the fee tool: a status on every fee, pass-through and fee-share line, the monthly flash, and a lock per month — a project edit that moves a locked month is flagged red.' },
    { href: 'Financial Tracking (TEST).html', label: 'Financial Tracking (TEST)', group: 'Track the money', admin: true,
      desc: 'The rework in progress: Finance\'s working sheet by work-performed month — earned locked, accrued and billed with their own months and amounts, Flash / Final / EOM snapshots, fee shares as their own rows. Keeps its own records; the original page is untouched.' },
    { href: 'Profitability.html',            label: 'Profitability Analysis', group: 'Track the money', admin: true,
      desc: 'Revenue with Clockify burn (hours × cost rate) laid against it — margin per project, per month.' },
    // ── Keep it clean — everyone owns their own data ──
    { href: 'Data Entry Status.html',        label: 'Data Entry Status',   group: 'Keep it clean',
      desc: 'Completeness tracker — your projects by revenue leader, with the fields still missing.' },
    { href: 'Change Log.html',               label: 'Change Log',          group: 'Keep it clean',
      desc: 'Who changed what, and when, on the projects you can see — every create, edit, status change and deletion — and who has the system open now.' },
    { href: 'Getting Started.html',          label: 'Getting Started',     group: 'Keep it clean',
      desc: 'The 5-minute orientation — how the tools fit together and what you are expected to keep current.' },
    { href: 'Revenue Leader Guide.html',     label: 'Revenue Leader Guide', group: 'Keep it clean',
      desc: 'What a revenue leader is asked to do each month, page by page.' },
    // ── Admin — keeping the data right ──
    { href: 'Bulk Editor.html',              label: 'Bulk Editor (Excel)', group: 'Admin', admin: true,
      desc: 'Superuser only — export the whole project book to Excel, scrub it (including rosters and monthly revenue), and put it back with a full diff. Includes the maintenance lock that pauses everyone else’s saves while you work.' },
    { href: 'Rate Grid Reconciliation.html', label: 'Rate Reconciliation', group: 'Admin', admin: true,
      desc: 'Dry-run a new rate grid against every project to see what would change before committing it.' },
    { href: 'Data Repair.html',              label: 'Data Repair',         group: 'Admin', admin: true,
      desc: 'Scan-and-fix for known data damage — duplicates, stale renames, sparse months. Preview first, then repair.' },
    { href: 'Import Small Works.html',       label: 'Import Small Works',  group: 'Admin', admin: true,
      desc: 'Drop the monthly Excel export of the JPMC Macro Fee Tracking sheet: every row reconciled to the book by Project ID, reviewed and approved before anything is written.' },
    { href: 'Maintainers Runbook.html',      label: 'Maintainer’s Runbook', group: 'Admin', admin: true,
      desc: 'Deep technical reference — architecture, data flow, and the exact fee math. The migration guide, roadmap and readiness report live in the repo under docs/.' },
    // ── 5 · Report — leadership only. Gated on the sees-all-projects list
    //    (store.js ADMINS), NOT the wider admin-tools role, and hidden until
    //    identity confirms so it never flashes for anyone else. Last, as asked. ──
    { href: 'Executive Reporting.html',      label: 'Executive Reporting', group: 'Report', exec: true,
      desc: 'Pipeline against budget, clients, leaders, rates and delivery, read live from the shared data files. Restricted access.' },
  ];
  const ADMIN_GROUPS = ['Track the money', 'Admin'];   // Plan the people is open to revenue leaders (their team view)
  const NAVY = '#25273A', YEL = '#FFDF00', TEAL = '#0E7C7B';
  const here = (location.pathname.split('/').pop() || '').toLowerCase();

  const css = `
  #ppm-nav-btn{position:fixed;top:16px;right:16px;z-index:100000;width:44px;height:44px;border:0;cursor:pointer;
    background:${NAVY};color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;box-shadow:0 3px 12px rgba(37,39,58,.28);}
  #ppm-nav-btn span{display:block;width:20px;height:2px;background:#fff;transition:.2s;}
  #ppm-nav-btn:hover{background:${TEAL};}
  #ppm-nav-ov{position:fixed;inset:0;background:rgba(37,39,58,.45);z-index:100000;opacity:0;pointer-events:none;transition:opacity .2s;}
  #ppm-nav-ov.open{opacity:1;pointer-events:auto;}
  #ppm-nav-panel{position:fixed;top:0;right:0;height:100%;width:300px;max-width:84vw;background:#fff;z-index:100001;
    transform:translateX(102%);transition:transform .22s ease;box-shadow:-6px 0 30px rgba(37,39,58,.22);display:flex;flex-direction:column;
    font-family:"Helvetica Neue",Arial,sans-serif;}
  #ppm-nav-panel.open{transform:translateX(0);}
  #ppm-nav-panel .pn-head{background:${NAVY};color:#fff;padding:20px 22px;display:flex;justify-content:space-between;align-items:center;}
  #ppm-nav-panel .pn-head a.pn-home{color:inherit;text-decoration:none;display:block;}
  #ppm-nav-panel .pn-head a.pn-home:hover .pn-t{color:${YEL};}
  #ppm-nav-panel .pn-head .pn-t{font-weight:800;font-size:14px;letter-spacing:.04em;}
  #ppm-nav-panel .pn-head .pn-s{font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:rgba(255,255,255,.6);margin-top:3px;}
  #ppm-nav-panel .pn-x{background:0;border:0;color:#fff;font-size:22px;cursor:pointer;line-height:1;}
  #ppm-nav-list{overflow-y:auto;padding:8px 0 24px;}
  #ppm-nav-list .pn-grp{font-size:9.5px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:#9aa0aa;padding:16px 22px 5px;display:flex;align-items:center;gap:8px;}
  #ppm-nav-list .pn-grp .pn-adm{font-size:8px;font-weight:800;letter-spacing:.1em;color:#8a6d00;background:#fdf3d7;padding:2px 6px;}
  #ppm-nav-list .pn-grp.pn-subgrp{font-size:8.5px;color:#b3b8c2;padding:12px 22px 3px 34px;}
  #ppm-nav-list a{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 22px;color:${NAVY};text-decoration:none;font-size:14px;font-weight:600;border-left:3px solid transparent;}
  #ppm-nav-list a:hover{background:#f4f2ef;}
  #ppm-nav-list a.here{border-left-color:${TEAL};background:#f0efec;color:${TEAL};}
  #ppm-nav-list a.here::after{content:'●';color:${TEAL};font-size:9px;}
  #ppm-nav-list a.pn-sub{padding-left:34px;font-weight:500;font-size:13px;color:#5a6070;}
  #ppm-nav-list a.pn-cta{margin:6px 22px 4px;padding:11px 16px;background:${YEL};color:${NAVY};font-weight:800;letter-spacing:.03em;border-left:0;justify-content:center;}
  #ppm-nav-list a.pn-cta:hover{background:#ffe94d;}
  #ppm-nav-list a.pn-cta.here{background:${YEL};color:${NAVY};}
  #ppm-nav-list a.pn-cta.here::after{content:'';}
  #ppm-nav-list a.pn-exec{margin:6px 22px 4px;padding:12px 16px;background:${TEAL};color:#fff;font-weight:800;letter-spacing:.04em;border-left:0;justify-content:center;}
  #ppm-nav-list a.pn-exec:hover{background:#0a5f5e;}
  #ppm-nav-list a.pn-exec.here{background:${TEAL};color:#fff;}
  #ppm-nav-list a.pn-exec.here::after{content:'';}
  #ppm-nav-search{padding:12px 16px 4px;}
  #ppm-nav-search input{width:100%;box-sizing:border-box;padding:9px 12px;border:1px solid rgba(37,39,58,.25);font-size:13px;font-family:inherit;outline:none;}
  #ppm-nav-search input:focus{border-color:${TEAL};}
  #ppm-proj-hits{padding:0;}
  #ppm-proj-hits .ph-grp{font-size:9.5px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:#9aa0aa;padding:12px 22px 5px;}
  #ppm-proj-hits a{display:block;padding:9px 22px;text-decoration:none;border-left:3px solid transparent;}
  #ppm-proj-hits a:hover{background:#f4f2ef;border-left-color:${TEAL};}
  #ppm-proj-hits .ph-n{font-size:13px;font-weight:700;color:${NAVY};}
  #ppm-proj-hits .ph-m{font-size:11px;color:#79828C;margin-top:2px;}
  #ppm-nav-list .pn-grp.pn-docs{border-top:1px solid rgba(37,39,58,.12);margin-top:12px;padding-top:16px;}
  #ppm-nav-list a.pn-doc{font-weight:500;font-size:13px;color:#6a707c;}
  @media print{#ppm-nav-btn,#ppm-nav-ov,#ppm-nav-panel{display:none!important;}}
  `;

  function build() {
    if (document.getElementById('ppm-nav-btn')) return;
    const style = document.createElement('style'); style.textContent = css; document.head.appendChild(style);

    const btn = document.createElement('button');
    btn.id = 'ppm-nav-btn'; btn.setAttribute('aria-label', 'Open menu');
    btn.innerHTML = '<span></span><span></span><span></span>';
    const ov = document.createElement('div'); ov.id = 'ppm-nav-ov';
    const panel = document.createElement('nav'); panel.id = 'ppm-nav-panel';

    const groups = [...new Set(LINKS.map(l => l.group))];
    let inner = `<div class="pn-head"><a class="pn-home" href="Fee Generator.html" title="Home — the Fee &amp; Revenue System landing page"><div class="pn-t">PPM · Fee &amp; Revenue System</div><div class="pn-s">Navigate</div></a><button class="pn-x" aria-label="Close">×</button></div>
      <div id="ppm-nav-search"><input type="search" placeholder="Jump to a tool or project…" aria-label="Filter tools and search projects"></div><div id="ppm-proj-hits"></div><div id="ppm-nav-list">`;
    groups.forEach(g => {
      const adminGrp = ADMIN_GROUPS.includes(g);
      inner += `<div class="pn-grp${(g === 'Keep it clean' || g === 'Report') ? ' pn-docs' : ''}"${adminGrp ? ' data-admin="1"' : ''}>${g}${(adminGrp && g !== 'Admin') ? '<span class="pn-adm">admin only</span>' : ''}</div>`;
      let subShown = null;
      LINKS.filter(l => l.group === g).forEach(l => {
        if (l.sub && l.sub !== subShown) {
          subShown = l.sub;
          inner += `<div class="pn-grp pn-subgrp" data-admin="${l.admin ? 1 : 0}">${l.sub}</div>`;
        }
        const cur = l.href.split('?')[0].toLowerCase() === here ? ' here' : '';   // ?mode=… entries still highlight on their page
        const cls = (l.sub ? 'pn-sub ' : '') + (l.cta ? 'pn-cta ' : '') + (l.exec ? 'pn-exec ' : '');
        // admin and exec entries start hidden (data-role-hidden) so they cannot
        // flash before the identity check runs - fail closed, reveal on proof.
        inner += `<a href="${l.href}" data-admin="${l.admin ? 1 : 0}" data-exec="${l.exec ? 1 : 0}"${(l.exec || l.admin) ? ' data-role-hidden="1" style="display:none"' : ''} class="${(cls + cur).trim()}" title="${l.desc || ''}">${l.label}</a>`;
      });
    });
    inner += `</div>`;
    panel.innerHTML = inner;

    document.body.appendChild(btn); document.body.appendChild(ov); document.body.appendChild(panel);
    const search = panel.querySelector('#ppm-nav-search input');
    const open = () => { ov.classList.add('open'); panel.classList.add('open'); search.value = ''; applyFilter(); setTimeout(() => search.focus(), 220); };
    const close = () => { ov.classList.remove('open'); panel.classList.remove('open'); };
    btn.addEventListener('click', open);
    ov.addEventListener('click', close);
    panel.querySelector('.pn-x').addEventListener('click', close);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });

    // Project search: match the user's visible projects by name / client /
    // number / leader and offer them above the tool list. Respects the access
    // wall — members only ever see their own book.
    function projectHits(q) {
      try {
        const S = window.UFC_Store;
        if (!S || !S.listProjects || q.length < 2) return [];
        const vis = S.visibleProjects(S.listProjects(), S.getCurrentUser());
        const score = (p) => {
          const pj = p.project || {};
          const hay = [pj.name, pj.client, pj.projectNumber, pj.code,
                       S.leaderDisplay ? S.leaderDisplay(pj.leadId || pj.lead) : (pj.lead || '')]
            .map(x => String(x || '').toLowerCase());
          if (hay.some(x => x.startsWith(q))) return 2;
          if (hay.some(x => x.includes(q))) return 1;
          return 0;
        };
        return vis.map(p => ({ p, s: score(p) })).filter(x => x.s)
          .sort((a, b) => b.s - a.s).slice(0, 8).map(x => x.p);
      } catch (e) { return []; }
    }
    function paintProjectHits(q) {
      const box = panel.querySelector('#ppm-proj-hits');
      if (!box) return;
      const hits = projectHits(q);
      if (!hits.length) { box.innerHTML = ''; return; }
      box.innerHTML = '<div class="ph-grp">Projects</div>' + hits.map(p => {
        const pj = p.project || {};
        const S = window.UFC_Store;
        const lead = (S && S.leaderDisplay) ? S.leaderDisplay(pj.leadId || pj.lead) : (pj.lead || '');
        const meta = [pj.client, pj.projectNumber || pj.code, lead].filter(Boolean).join(' · ');
        return `<a href="Universal Fee Calculator.html?id=${encodeURIComponent(p.id)}" title="Open in the fee calculator">
          <div class="ph-n">${esc(pj.name || 'Untitled')}</div>${meta ? `<div class="ph-m">${esc(meta)}</div>` : ''}</a>`;
      }).join('');
    }

    // Quick-search: filter links as you type; groups hide when emptied; Enter
    // opens the single remaining match.
    function applyFilter() {
      const q = search.value.trim().toLowerCase();
      paintProjectHits(q);
      panel.querySelectorAll('#ppm-nav-list a').forEach(a => {
        const hidden = a.dataset.roleHidden === '1' || (q && !a.textContent.toLowerCase().includes(q));
        a.style.display = hidden ? 'none' : '';
      });
      panel.querySelectorAll('.pn-grp').forEach(h => {
        // A sub-heading owns links until the NEXT heading of any kind; a main
        // group heading owns everything (incl. sub-headings' links) until the
        // next MAIN heading — so filtering can't strand either kind of header.
        const isSub = h.classList.contains('pn-subgrp');
        let el = h.nextElementSibling, any = false;
        while (el && !(el.classList.contains('pn-grp') && (isSub || !el.classList.contains('pn-subgrp')))) {
          if (el.tagName === 'A' && el.style.display !== 'none') any = true;
          el = el.nextElementSibling;
        }
        h.style.display = any ? '' : 'none';
      });
    }
    applyFilter();   // first paint: hidden items hide their now-empty group headings too
    search.addEventListener('input', applyFilter);
    search.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const vis = [...panel.querySelectorAll('#ppm-nav-list a')].filter(a => a.style.display !== 'none');
      const proj = [...panel.querySelectorAll('#ppm-proj-hits a')];
      if (vis.length === 1 && !proj.length) location.href = vis[0].href;
      else if (proj.length && !vis.length) location.href = proj[0].href;   // best project match
    });

    // Hide admin-only items for non-admins once identity is known.
    function applyRole() {
      try {
        const S = window.UFC_Store; if (!S || !S.getCurrentUser) return;
        const admin = S.isAdmin(S.getCurrentUser());
        // an admin page a member holds a grant for (store.canUseTool) shows for them too
        panel.querySelectorAll('a[data-admin="1"]').forEach(a => { let ok = admin; if (!ok && S.canUseTool) { try { ok = S.canUseTool(decodeURIComponent(a.getAttribute('href') || '')); } catch (e3) {} } a.dataset.roleHidden = ok ? '0' : '1'; });
        // Executive Reporting reveals ONLY for the sees-all-projects list
        // (the store's rule for data visibility) - tool admins stay hidden.
        let seesAll = false;
        try { seesAll = !!(S.seesAllProjects && S.seesAllProjects(S.getCurrentUser())); } catch (e2) {}
        panel.querySelectorAll('a[data-exec="1"]').forEach(a => { a.dataset.roleHidden = seesAll ? '0' : '1'; });
        applyFilter();
      } catch (e) {}
    }
    if (window.ufcReady && window.ufcReady.then) window.ufcReady.then(applyRole); else applyRole();
    if (window.ufcReady && window.ufcReady.then) window.ufcReady.then(applyGates); else applyGates();

    /* Maintenance banner — shown on every page while a superuser is doing a
       bulk scrub, so nobody wonders why their save was refused. Re-checked
       when the tab regains focus (the flag arrives through the Box sync). */
    function paintMaintenance() {
      try {
        const S = window.UFC_Store; if (!S || !S.getMaintenance) return;
        const m = S.getMaintenance();
        let bar = document.getElementById('ppm-maint-bar');
        if (!m) { if (bar) bar.remove(); document.documentElement.style.removeProperty('--ppm-maint-h'); return; }
        const mine = S.isSuperuser && S.isSuperuser();
        if (!bar) {
          bar = document.createElement('div');
          bar.id = 'ppm-maint-bar';
          bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;padding:9px 68px 9px 20px;font-family:"Helvetica Neue",Arial,sans-serif;font-size:12.5px;font-weight:700;color:#25273A;background:#FFDF00;box-shadow:0 2px 10px rgba(37,39,58,.2)';
          document.body.appendChild(bar);
          document.body.style.paddingTop = '38px';
        }
        bar.innerHTML = mine
          ? `🔧 <b>Maintenance mode is ON</b> — everyone else is read-only right now. ${m.note ? esc(m.note) + ' · ' : ''}You can still save.`
          : `🔧 <b>The tool is down for maintenance</b>${m.note ? ' — ' + esc(m.note) : ''}. You can read, report and export as normal; saving is paused${m.by ? ' by ' + esc(m.by) : ''}.`;
      } catch (e) {}
    }
    const esc = window.UFC_UI.esc;
    if (window.ufcReady && window.ufcReady.then) window.ufcReady.then(paintMaintenance); else paintMaintenance();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) paintMaintenance(); });
    document.addEventListener('ufc:remote-updated', paintMaintenance);
  }

  /* Page controls that only some people may use carry data-gate and start
     hidden (style="display:none") so they never flash for the wrong person:
       data-gate="seesall"  — the sees-all-projects list (leadership)
       data-gate="admin"    — anyone with the admin tools, or a grant for the
                              page the control links to (store.canUseTool)
     Revealed here once identity is known. A page whose identity can change
     without a reload (Projects Index "Viewing as") calls UFC_Nav.applyGates()
     again after the switch, so a preview shows exactly what that person sees. */
  function applyGates() {
    try {
      const S = window.UFC_Store; if (!S || !S.getCurrentUser) return;
      const u = S.getCurrentUser();
      let seesAll = false, admin = false;
      try { seesAll = !!(S.seesAllProjects && S.seesAllProjects(u)); } catch (e) {}
      try { admin = !!(S.isAdmin && S.isAdmin(u)); } catch (e) {}
      document.querySelectorAll('[data-gate]').forEach(el => {
        const g = el.getAttribute('data-gate');
        let ok = false;
        if (g === 'seesall') ok = seesAll;
        else if (g === 'admin') {
          ok = admin;
          const href = el.getAttribute('href');
          if (!ok && href && S.canUseTool) { try { ok = S.canUseTool(decodeURIComponent(href), u); } catch (e) {} }
        }
        el.style.display = ok ? '' : 'none';
      });
    } catch (e) {}
  }
  window.UFC_Nav = Object.assign(window.UFC_Nav || {}, { applyGates });

  if (document.body) build(); else document.addEventListener('DOMContentLoaded', build);
})();
