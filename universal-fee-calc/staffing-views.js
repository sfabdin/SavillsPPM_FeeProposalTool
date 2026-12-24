/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — By Project, By Person, Compare
   ------------------------------------------------------------
   The read views over the plan: the project and person roll-ups, their
   drawers, and planned hours against Clockify actuals.
   ============================================================ */
(function () {
  'use strict';
  const P = window.UFC_StaffPage;
  const { $, $$, adminHere, allocU, apiHeaders, bridgeGapsCached, esc, fmtH, fmtH0, groupShort, hrsMode,
    isPursuitAlloc, months, openAllocModal, ownsFee, resolveTyped, S, searchBox, state, uCls } = P;


  /* ---------- BY PROJECT ---------- */
  /* ---------- SHARED: what the By Project / By Person cells show ----------
     Projected = the allocations (the plan). Actual = Clockify hours, read
     as FTE (By Project) or % of the person's capacity (By Person). Variance
     = actual − projected, so a positive number is more time than planned.
     Months Clockify has not covered are hatched, never zero. */
  function gridMetric() { return S.hasActuals() ? (state.gridMetric || 'plan') : 'plan'; }
  function actualsIndex(ms) {
    // months Clockify can speak for: pulled, and not in the future (a pulled range often runs past today)
    const nowYm = S.currentYM(); const byProj = {}, byPerson = {}, byPP = {}; const covered = new Set((S.actualsMeta().months || []).filter(m => m <= nowYm));
    if (S.hasActuals()) S.varianceMatrix(ms, {}).forEach(r => {
      ms.forEach(m => { const a = r.byMonth[m] ? r.byMonth[m].a : 0; if (!a) return;
        (byProj[r.project] = byProj[r.project] || {})[m] = (byProj[r.project][m] || 0) + a;
        (byPerson[r.person.id] = byPerson[r.person.id] || {})[m] = (byPerson[r.person.id][m] || 0) + a;
        const pp = byPP[r.person.id] = byPP[r.person.id] || {}; (pp[r.project] = pp[r.project] || { client: r.client || '', m: {} }).m[m] = ((pp[r.project].m[m]) || 0) + a; });
    });
    // the current month is judged against the part of the plan that has elapsed
    const ex = S.currentMonthExpectation ? S.currentMonthExpectation(new Date()) : { frac: 1, early: false };
    if (ex.early) covered.delete(nowYm);                       // too early in the month to judge
    const planFrac = (m) => m === nowYm ? ex.frac : 1;
    return { byProj, byPerson, byPP, covered, nowYm, planFrac };
  }
  function metricToggle(tabId) {
    const m = gridMetric(); const has = S.hasActuals();
    const btn = (key, label, tip) => `<button type="button" class="seg-btn ${m === key ? 'active' : ''}" data-metric="${key}" ${!has && key !== 'plan' ? 'disabled title="Pull Clockify hours in Data Sources first"' : `title="${tip}"`}>${label}</button>`;
    return `<div class="seg-toggle" role="group" aria-label="What the cells show">${btn('plan', 'Projected · allocations', 'The staffing plan — allocation % by month')}${btn('actual', 'Actual · Clockify', 'Hours actually logged in Clockify')}${btn('var', 'Variance · actual − projected', 'More time than planned reads positive')}</div>`;
  }
  function wireMetric(tabId, rerender) { $$(`${tabId} [data-metric]`).forEach(b => b.onclick = () => { if (b.disabled) return; state.gridMetric = b.dataset.metric; rerender(); }); }
  const vCls = (v, base) => { if (v == null) return 'nodata'; const ref = Math.max(Math.abs(base || 0), 1e-6); if (!v && !base) return 'v0'; if (Math.abs(v) <= 0.1 * ref) return 'vok'; if (v > 0) return v > 0.5 * ref ? 'vover2' : 'vover'; return 'vunder'; };
  const fmtSigned = (v, d) => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(d);

  function renderProjects() {
    const restore = P.keepScroll();
    const ms = months();
    const metric = gridMetric();
    const AX = actualsIndex(ms); const MH = S.monthHours();
    let rows = S.projectRollup(ms, { includePursuit: state.incPursuit });
    // Actual / variance views also show projects that have hours but no plan
    if (metric !== 'plan') {
      const have = new Set(rows.map(r => r.project));
      Object.keys(AX.byProj).forEach(pn => { if (have.has(pn) || S.isLeaveProject(pn)) return; const ppl = Object.keys(AX.byPP).filter(pid => AX.byPP[pid][pn]); const client = (ppl.length && AX.byPP[ppl[0]][pn].client) || ''; rows.push({ project: pn, client, headcount: ppl.length, peakFte: 0, byMonth: {}, allocs: [], feeProject: (S.projectLabel(pn, client).fee[0] || null), noPlan: true }); });
      rows.sort((a, b) => a.project.localeCompare(b.project));
    }
    const q = state.projSearch.toLowerCase();
    if (q) rows = rows.filter(r => (r.project + ' ' + r.client + ' ' + S.projectLabel(r.project, r.client).name).toLowerCase().includes(q));
    if (state.projClient) rows = rows.filter(r => r.client === state.projClient);
    // the number each cell shows, per project per month — FTE in every mode
    const cellVal = (r, m) => {
      const plan = r.byMonth[m] || 0;
      if (metric === 'plan') return plan;
      if (!AX.covered.has(m)) return null;
      const act = ((AX.byProj[r.project] || {})[m] || 0) / MH;
      return metric === 'actual' ? act : act - plan * AX.planFrac(m);
    };
    rows.forEach(r => { r.vals = {}; let pk = 0; ms.forEach(m => { const v = cellVal(r, m); r.vals[m] = v; if (v != null && Math.abs(v) > Math.abs(pk)) pk = v; }); r.peakShown = pk; });
    const feeOpts = S.listFeeProjects().map(p => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
    const intOpts = S.INTERNAL_ORDER.map(k => `<option value="int:${k}">${esc(S.INTERNAL_LINES[k].label)}</option>`).join('');
    const unassignedByProj = {};
    S.unassignedRoles(ms).forEach(u => { (unassignedByProj[u.project] = unassignedByProj[u.project] || []).push(u); });

    const unCount = Object.keys(unassignedByProj).length;
    const linked = rows.filter(r => r.feeProject).length;
    const avgPeak = rows.length ? rows.reduce((s, r) => s + Math.abs(r.peakShown), 0) / rows.length : 0;
    const peakLbl = (metric === 'plan' ? 'Avg peak · projected' : metric === 'actual' ? 'Avg peak · actual (Clockify)' : 'Avg peak |variance|') + (hrsMode() ? ' · hours' : ' · FTE');
    const kpis = `<div class="kpi-strip">
      <div class="kpi-card"><div class="k-num">${rows.length}</div><div class="k-lbl">Projects in view${metric !== 'plan' ? ' · incl. hours with no plan' : ''}</div></div>
      <div class="kpi-card"><div class="k-num">${linked}</div><div class="k-lbl">Linked to fee tool</div></div>
      <div class="kpi-card ${unCount ? 'warn' : ''}"><div class="k-num">${unCount}</div><div class="k-lbl">With unassigned contract roles</div></div>
      <div class="kpi-card accent"><div class="k-num">${hrsMode() ? fmtH0(avgPeak * MH) : avgPeak.toFixed(2)}</div><div class="k-lbl">${peakLbl}</div></div>
    </div>`;

    const clientOpts = ['<option value="">All clients</option>'].concat(S.distinctClients().map(c => `<option ${state.projClient === c ? 'selected' : ''}>${esc(c)}</option>`)).join('');
    const allProjExpanded = rows.length > 0 && rows.every(r => state.expandedProjects.has(r.project));
    const explain = metric === 'plan' ? 'Cells are <b>projected FTE</b> from the allocations (Σ allocation % ÷ 100).' : metric === 'actual' ? 'Cells are <b>actual FTE</b> from Clockify (hours ÷ ' + MH + ' h). Hatched = no Clockify data for that month.' : 'Cells are <b>actual − projected</b> in FTE. <span class="var-over">+</span> more time than planned, <span class="var-under">−</span> less. The current month is judged month-to-date. Hatched = no Clockify data yet.';
    const toolbar = `<div class="toolbar">${metricToggle('#p-projects')}<input type="search" id="pj-search" placeholder="Filter project or client…" value="${esc(state.projSearch)}"><select id="pj-client">${clientOpts}</select><button class="btn btn-ghost" id="pj-expand-toggle">${allProjExpanded ? '▾ Collapse all' : '▸ Expand all'}</button><span class="grow"></span><span class="note-txt">${rows.length} projects · ${linked} linked to the fee tool</span></div>
      <div class="note-txt" style="margin:-6px 0 10px">${explain}${hrsMode() ? ' Shown as <b>hours per month</b> (FTE × ' + MH + ' h).' : ''}</div>`;

    const nowYm = S.currentYM();
    const unitHead = (metric === 'plan' ? 'Projected ' : metric === 'actual' ? 'Actual ' : 'Variance ') + (hrsMode() ? 'hours' : 'FTE');
    let head = `<tr><th class="who">Project <span class="vmini" style="text-transform:none;letter-spacing:0;font-weight:400">· ${unitHead}</span></th>` + ms.map(m => `<th${m < nowYm ? ' style="opacity:.6"' : ''}>${esc(S.ymLabel(m))}</th>`).join('') + `<th>Headcount</th><th class="pk">${metric === 'var' ? 'Largest gap' : 'Peak FTE'}</th></tr>`;
    let body = '';
    const fmtCell = (v) => v == null ? '·' : hrsMode() ? (Math.round(v * MH) ? (metric === 'var' ? fmtSigned(Math.round(v * MH), 0) : fmtH0(v * MH)) : '·') : (metric === 'var' ? (v ? fmtSigned(v, 2) : '·') : (v ? v.toFixed(2) : '·'));
    rows.forEach(r => {
      const L = S.projectLabel(r.project, r.client);
      // Every planned row sits on a fee project or an internal line. The two
      // exceptions are fixable right here: hours from a Clockify project no
      // fee project claims, and rows still under an old matrix name.
      const link = r.feeProject
        ? `<a class="link-fee" href="Universal Fee Calculator.html?id=${encodeURIComponent(r.feeProject.id)}" title="Open in fee tool">fee ↗</a>`
        : L.internal ? `<span class="badge" style="background:#e7eef0;color:#4a5560" title="Internal line — no fee project, by design">internal</span>`
        : L.unmapped ? `<select class="fee-link-sel" data-ck-map="${esc(r.project)}" title="A Clockify project with hours and no fee project — pick where its hours belong"><option value="">Clockify project · map to…</option>${feeOpts}${intOpts}<option value="__ignore__">— ignore these hours —</option></select>`
        : `<select class="fee-link-sel" data-legacy-move="${esc(r.project)}" title="Rows under an old matrix name — move them onto the fee project they staff"><option value="">needs a project · move to…</option>${feeOpts}${intOpts}</select>`;
      const un = unassignedByProj[r.project];
      const unBadge = un ? ` <span class="badge" style="color:#8f2418;background:#fbe9e7" title="${esc(un.map(u => u.role + ' — ' + fmtH(u.hours) + 'h unstaffed').join(' · '))}">⚠ ${un.length} unassigned</span>` : '';
      const noPlanBadge = r.noPlan ? ' <span class="badge" style="color:#8a6d00;background:#fdf3d7" title="Clockify hours exist for this project but nothing is allocated">hours, no plan</span>' : '';
      const peak = Math.max(1e-6, Math.abs(r.peakShown));
      body += `<tr><td class="who"><div class="who-name" data-exp="${esc(r.project)}">${esc(L.name)}</div><div class="who-meta">${esc(r.client || L.client || '—')} ${link}${unBadge}${noPlanBadge}</div></td>`;
      ms.forEach(m => {
        const v = r.vals[m]; const plan = r.byMonth[m] || 0;
        const hasPursuit = metric === 'plan' && r.allocs.some(a => isPursuitAlloc(a) && S.allocActiveIn(a, m));
        const cls = metric === 'var' ? vCls(v, plan) : (v == null ? 'nodata' : uCls(Math.round(Math.abs(v) / peak * 100)));
        const tip = v == null ? (m === AX.nowYm ? 'Too early in the month to judge' : 'No Clockify data for this month') : metric === 'plan' ? `${v.toFixed(2)} FTE projected` : metric === 'actual' ? `${v.toFixed(2)} FTE actual · projected ${plan.toFixed(2)}` : `${fmtSigned(v, 2)} FTE vs a projected ${(plan * AX.planFrac(m)).toFixed(2)}${m === AX.nowYm ? ' (month to date)' : ''}`;
        body += `<td><span class="cell ${cls} ${hasPursuit ? 'has-pursuit' : ''} ${m < nowYm ? 'past' : ''}" title="${tip}${hasPursuit ? ' · includes pursuit hours' : ''}">${fmtCell(v)}</span></td>`;
      });
      body += `<td>${r.headcount}</td><td class="pk">${metric === 'var' ? fmtSigned(r.peakShown, 2) : r.peakShown.toFixed(2)}</td></tr>`;
      if (state.expandedProjects.has(r.project)) {
        let pr = '';
        /* Only rows with a month in the window are listed. A row that lives
           entirely outside it (next year's staffing, last year's) used to
           print as a line of dots that looked empty and invited a delete. */
        const inWinAllocs = r.allocs.filter(a => ms.some(m => S.allocActiveIn(a, m)));
        const outside = r.allocs.length - inWinAllocs.length;
        const outsideNote = outside ? `<tr class="drawer-tr"><td class="who dproj" colspan="${ms.length + 3}"><em class="note-txt">${outside} allocation${outside === 1 ? '' : 's'} on this project ${outside === 1 ? 'sits' : 'sit'} outside this window${(() => { const o = r.allocs.filter(a => !inWinAllocs.includes(a)).map(a => a.start).filter(Boolean).sort(); return o.length ? ' · ' + esc([...new Set(o.map(x => S.ymLabel(x)))].slice(0, 3).join(', ')) + (o.length > 3 ? '…' : '') : ''; })()} — move the window to see or edit ${outside === 1 ? 'it' : 'them'}.</em></td></tr>` : '';
        if (metric === 'plan') {
          /* Alphabetical by person, then by start month — so a person who
             appears twice (ramping up, ramping down) sits on adjacent rows. */
          const nameOf = (a) => ((S.getPerson(a.personId) || {}).name || a.personName || a.personId || '').toLowerCase();
          let prevPerson = null;
          inWinAllocs.slice().sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || String(a.start || '').localeCompare(String(b.start || '')) || (b.pct - a.pct)).forEach(a => {
            const person = S.getPerson(a.personId) || { name: a.personId };
            const isP = isPursuitAlloc(a);
            const stat = isP ? ' <span class="status-p">pursuit</span>' : '';
            const note = a.note ? ` <span class="vmini" title="${esc(a.note)}">— ${esc(a.note.length > 40 ? a.note.slice(0, 40) + '…' : a.note)}</span>` : '';
            const again = a.personId === prevPerson; prevPerson = a.personId;
            pr += `<tr class="drawer-tr alloc-row ${isP ? 'pursuit-row' : ''} ${again ? 'same-again' : ''}" data-edit-alloc="${esc(a.id)}" title="Click to edit this allocation${again ? ' · same person as the row above' : ''}"><td class="who dproj">${again ? '<span class="again">↳ </span>' : ''}${esc(person.name)}${person.isNewHire ? ' <span class="nh-tag">NH</span>' : ''}${stat}${contractTag(a)}${note}</td>${ms.map(m => `<td class="dcell">${S.allocActiveIn(a, m) ? allocU(person, a.pct) : '·'}</td>`).join('')}<td class="dcell dacts" colspan="2">${drawerActs(a)}</td></tr>`;
          });
        } else {
          // one row per person who is planned OR logged time here
          const pids = new Set(inWinAllocs.map(a => a.personId)); Object.keys(AX.byPP).forEach(pid => { if (AX.byPP[pid][r.project]) pids.add(pid); });
          const prow = [...pids].map(pid => { const person = S.getPerson(pid) || { name: pid }; const planM = {}, actM = {}; ms.forEach(m => { planM[m] = r.allocs.filter(a => a.personId === pid && S.allocActiveIn(a, m)).reduce((t, a) => t + (parseFloat(a.pct) || 0) / 100, 0) * AX.planFrac(m); actM[m] = (((AX.byPP[pid] || {})[r.project] || { m: {} }).m[m] || 0) / MH; }); return { pid, person, planM, actM, tot: ms.reduce((t, m) => t + actM[m], 0) }; }).sort((a, b) => String(a.person.name || '').localeCompare(String(b.person.name || '')));
          prow.forEach(x => {
            const alloc = inWinAllocs.find(a => a.personId === x.pid) || r.allocs.find(a => a.personId === x.pid);
            const cells = ms.map(m => { if (!AX.covered.has(m)) return '<td class="dcell" style="color:#c9cdd3">·</td>'; const v = metric === 'actual' ? x.actM[m] : x.actM[m] - x.planM[m]; const txt = hrsMode() ? (Math.round(v * MH) ? (metric === 'actual' ? fmtH0(v * MH) : fmtSigned(Math.round(v * MH), 0)) : '·') : (metric === 'actual' ? (v ? v.toFixed(2) : '·') : (v ? fmtSigned(v, 2) : '·')); const col = metric === 'var' && v ? (v > 0.1 * Math.max(x.planM[m], 0.05) ? 'color:#7a5600' : v < -0.1 * Math.max(x.planM[m], 0.05) ? 'color:#4a5560' : '') : ''; return `<td class="dcell" style="${col}" title="${metric === 'actual' ? `${x.actM[m].toFixed(2)} FTE actual · ${x.planM[m].toFixed(2)} projected` : `${fmtSigned(v, 2)} vs ${x.planM[m].toFixed(2)} projected`}">${txt}</td>`; }).join('');
            pr += `<tr class="drawer-tr ${alloc ? 'alloc-row' : ''}" ${alloc ? `data-edit-alloc="${esc(alloc.id)}" title="Click to edit this person's allocation"` : 'title="Logged time, no allocation"'}><td class="who dproj">${esc(x.person.name)}${alloc ? '' : ' <span class="nh-tag" style="background:#fdf3d7;color:#8a6d00">no plan</span>'}</td>${cells}<td class="dcell dacts" colspan="2">${alloc ? drawerActs(alloc) : ''}</td></tr>`;
          });
        }
        if (!pr) pr = `<tr class="drawer-tr"><td class="who dproj"><em class="note-txt">No allocations in this window.</em></td>${ms.map(() => '<td class="dcell">·</td>').join('')}<td class="dcell"></td><td class="dcell"></td></tr>`;
        pr += outsideNote;
        pr += drawerAddRow(ms, { project: r.project, client: r.client || '' }, '+ Add someone to this project');
        body += pr;
      }
    });
    const table = rows.length ? `<div class="hm-wrap"><table class="hm"><thead>${head}</thead><tbody>${body}</tbody></table></div>` : `<div class="empty">No projects match.</div>`;
    const legend = metric === 'var'
      ? `<div class="legend"><span><span class="sw" style="background:#cfe6e4"></span>within ±10% of plan</span><span><span class="sw" style="background:#fce7c2"></span>more than planned</span><span><span class="sw" style="background:#f6c9c2"></span>far more (&gt;50% over)</span><span><span class="sw" style="background:#eef4f4"></span>less than planned</span><span><span class="sw nodata" style="background:repeating-linear-gradient(45deg,#f7f6f3 0 4px,#fff 4px 8px)"></span>no Clockify data</span><span style="margin-left:auto">Click a project for who; edit, delete or add rows right in the drawer.</span></div>`
      : `<div class="legend"><span>Cell shade = that month relative to the project's own peak.</span>${metric === 'plan' ? '<span><span class="sw sw-stripe"></span>includes pursuit hours — not yet signed</span>' : '<span><span class="sw" style="background:repeating-linear-gradient(45deg,#f7f6f3 0 4px,#fff 4px 8px)"></span>no Clockify data</span>'}<span style="margin-left:auto">Click a project for its staffing; edit, delete or add rows right in the drawer.</span></div>`;
    $('#p-projects').innerHTML = kpis + toolbar + table + legend;
    wireMetric('#p-projects', renderProjects);
    $('#pj-search').oninput = searchBox('#pj-search', v => { state.projSearch = v; renderProjects(); });
    const pjc = $('#pj-client'); if (pjc) pjc.onchange = (e) => { state.projClient = e.target.value; renderProjects(); };
    $('#pj-expand-toggle').onclick = () => {
      if (allProjExpanded) state.expandedProjects.clear();
      else rows.forEach(r => state.expandedProjects.add(r.project));
      renderProjects();
    };
    $$('#p-projects .who-name').forEach(el => el.onclick = () => { const p = el.dataset.exp; if (state.expandedProjects.has(p)) state.expandedProjects.delete(p); else state.expandedProjects.add(p); renderProjects(); });
    $$('#p-projects [data-ck-map]').forEach(sel => sel.onchange = () => { if (!sel.value) return; try { S.setProjectMapping(sel.dataset.ckMap, sel.value); toast('Mapped — saved for everyone; the hours land there now.'); } catch (e) { toast(e.message || String(e)); } P.renderAll(); });
    $$('#p-projects [data-legacy-move]').forEach(sel => sel.onchange = () => { if (!sel.value) return; try { const r = S.placeName(sel.dataset.legacyMove, sel.value); state._gapsKey = null; toast(`Moved ${r.rows} allocation${r.rows === 1 ? '' : 's'} onto ${r.label}.`); } catch (e) { toast(e.message || String(e)); } P.renderAll(); });
    $$('#p-projects [data-edit-alloc]').forEach(tr => tr.onclick = () => openAllocModal(tr.dataset.editAlloc));
    wireDrawerActs('#p-projects');
    restore();
  }

  /* ---------- BY PERSON ---------- */
  /* Mirror of By Project: one row per person with headcount-equivalent
     (concurrent project count), peak/avg load and a load sparkline, drawer
     expands to their project mix plus a Gantt-style timeline of each
     allocation's start/end so you can see people transfer project → project. */
  function renderPeople() {
    const restore = P.keepScroll();
    const ms = months();
    const metric = gridMetric();
    const AX = actualsIndex(ms);
    let rows = S.bandwidthGrid(ms, { includePursuit: state.incPursuit }).filter(r => r.activeMonths > 0 || (metric !== 'plan' && AX.byPerson[r.person.id]));
    const q = state.pplSearch.toLowerCase();
    if (q) rows = rows.filter(r => r.person.name.toLowerCase().includes(q));
    rows.sort((a, b) => a.person.name.localeCompare(b.person.name));
    if (!state.pplExpandInit) { rows.forEach(r => state.expandedRoster.add(r.person.id)); state.pplExpandInit = true; }
    // the number each cell shows — % of the person's own capacity in every mode
    const capOf = (p) => Math.max(S.capacityHours(p), 1e-6);
    const cellVal = (r, m) => {
      const plan = r.byMonth[m] || 0;
      if (metric === 'plan') return plan;
      if (!AX.covered.has(m)) return null;
      const act = ((AX.byPerson[r.person.id] || {})[m] || 0) / capOf(r.person) * 100;
      return metric === 'actual' ? act : act - plan * AX.planFrac(m);
    };
    rows.forEach(r => { r.vals = {}; let pk = 0, sum = 0, n = 0; ms.forEach(m => { const v = cellVal(r, m); r.vals[m] = v; if (v != null) { if (Math.abs(v) > Math.abs(pk)) pk = v; if (v) { sum += v; n++; } } }); r.peakShown = pk; r.avgShown = n ? sum / n : 0; });
    // A group (e.g. Savills Relocation Management) is several heads on one row: 250% is
    // two and a half people, so it is shown at its true level but never counted as over.
    rows.forEach(r => { r.isGroup = S.isGroupPerson(r.person); });
    const isOver = (r) => !r.isGroup && (metric === 'var' ? r.peakShown > 10 : r.peakShown > 100);
    const over = rows.filter(isOver).length;
    const nh = rows.filter(r => r.person.isNewHire).length;
    const ppl1 = rows.filter(r => !r.isGroup);   // a group's 250% is heads, not one person's load
    const avgLoad = ppl1.length ? ppl1.reduce((s, r) => s + r.avgShown, 0) / ppl1.length : 0;
    const overLbl = metric === 'plan' ? 'Over-allocated (peak &gt; 100%)' : metric === 'actual' ? 'Logged over capacity (peak &gt; 100%)' : 'Logged well over plan (&gt; +10 pts)';
    const avgLbl = metric === 'plan' ? 'Avg projected load, active months' : metric === 'actual' ? 'Avg actual load, months with hours' : 'Avg variance, actual − projected';
    const kpis = `<div class="kpi-strip">
      <div class="kpi-card"><div class="k-num">${rows.length}</div><div class="k-lbl">People in view</div></div>
      <div class="kpi-card ${over ? 'warn' : ''}"><div class="k-num">${over}</div><div class="k-lbl">${overLbl}</div></div>
      <div class="kpi-card accent"><div class="k-num">${metric === 'var' ? fmtSigned(Math.round(avgLoad), 0) : Math.round(avgLoad)}%</div><div class="k-lbl">${avgLbl}</div></div>
      <div class="kpi-card"><div class="k-num">${nh}</div><div class="k-lbl">Planned new hires in view</div></div>
    </div>`;

    const allExpanded = rows.length > 0 && rows.every(r => state.expandedRoster.has(r.person.id));
    const explain = metric === 'plan' ? 'Cells are <b>projected load</b> — allocation % summed across projects.' : metric === 'actual' ? 'Cells are <b>actual load</b> — Clockify hours as a % of the person\'s own capacity (part-timers against their percentage). Hatched = no Clockify data for that month.' : 'Cells are <b>actual − projected</b>, in points of capacity. <span class="var-over">+</span> more time than planned, <span class="var-under">−</span> less. The current month is judged month-to-date. Hatched = no Clockify data yet.';
    const toolbar = `<div class="toolbar">${metricToggle('#p-people')}<input type="search" id="ppl-search" placeholder="Filter person…" value="${esc(state.pplSearch)}"><button class="btn btn-ghost" id="ppl-expand-toggle">${allExpanded ? '▾ Collapse all' : '▸ Expand all'}</button><span class="grow"></span><span class="note-txt">${rows.length} people ${metric === 'plan' ? 'active' : 'with plan or hours'} in this window</span></div>
      <div class="note-txt" style="margin:-6px 0 10px">${explain}${hrsMode() ? ' Shown as <b>hours per month</b> (a person\'s % × their capacity hours).' : ''}</div>`;

    const nowYm = S.currentYM();
    const leaveByPerson = {};
    S.leaveStatus().forEach(l => { if (l.status !== 'past' && !leaveByPerson[l.person.id]) leaveByPerson[l.person.id] = l; });
    const unitHead = hrsMode() ? (metric === 'plan' ? 'Projected hours' : metric === 'actual' ? 'Actual hours' : 'Variance, hours') : (metric === 'plan' ? 'Projected load %' : metric === 'actual' ? 'Actual load %' : 'Variance, pts');
    let head = `<tr><th class="who">Person <span class="vmini" style="text-transform:none;letter-spacing:0;font-weight:400">· ${unitHead}</span></th>` + ms.map(m => `<th${m < nowYm ? ' style="opacity:.6"' : ''}>${esc(S.ymLabel(m))}</th>`).join('') + `<th>Projects</th><th class="pk">${metric === 'var' ? 'Largest gap' : 'Peak'}</th></tr>`;
    let body = '';
    rows.forEach(r => {
      // the cell's value is a % of this person's capacity; in hours mode it is shown as the hours that means
      const toU = (v) => hrsMode() ? v * capOf(r.person) / 100 : v;
      const fmtCell = (v) => { if (v == null) return '·'; const u = Math.round(toU(v)); return metric === 'var' ? (u ? fmtSigned(u, 0) : '·') : (u ? u : '·'); };
      const allocs = S.listAllocations().filter(a => a.personId === r.person.id && (state.incPursuit || (a.status !== 'Pursuit' && a.type !== 'Opportunity')));
      const inWin = allocs.filter(a => ms.some(m => S.allocActiveIn(a, m)));
      const projSet = new Set(inWin.map(a => a.project)); if (metric !== 'plan') Object.keys(AX.byPP[r.person.id] || {}).forEach(pn => projSet.add(pn));
      const projectCount = projSet.size;
      const lv = leaveByPerson[r.person.id];
      const lvTag = lv ? `<span class="nh-tag" style="background:${lv.returningSoon ? '#fdf3d7' : '#efe6f7'};color:${lv.returningSoon ? '#8a6d00' : '#6b3fa0'}" title="${lv.status === 'out' ? `On leave — back ${esc(S.ymLabel(S.ymAdd(lv.end, 1)))}${lv.returningSoon ? ' (soon — plan their staffing)' : ''}` : `Leave starts ${esc(S.ymLabel(lv.start))}`}">🌴 ${lv.status === 'out' ? `until ${esc(S.ymLabel(lv.end))}` : `from ${esc(S.ymLabel(lv.start))}`}</span>` : '';
      const empTag = r.person.nonBillable ? '<span class="nh-tag" style="background:#e7eef0;color:#4a5560" title="Internal / overhead">INT</span>'
        : ((r.person.capacityPct != null && r.person.capacityPct < 100) ? `<span class="nh-tag" style="background:#e3ecf7;color:#2f5d8f" title="Part time — measured against ${r.person.capacityPct}% of a full month (≈${Math.round(S.monthHours() * r.person.capacityPct / 100)} h/mo)">PT · ${r.person.capacityPct}%</span>` : '');
      const grp = S.personGroup(r.person);
      const grpTag = (!state.group && grp !== S.DEFAULT_GROUP) ? `<span class="nh-tag" style="background:#e7f0ee;color:#0E7C7B" title="Practice group — set on the Mapping tab">${esc(groupShort(grp))}</span>` : '';
      const headsTag = r.isGroup ? `<span class="nh-tag" style="background:#dff0ee;color:#0E7C7B" title="A group, not one person: each 100% is one head, up to ${S.GROUP_MAX_PCT}% on a row. Never flagged as over-allocated.">GROUP · heads</span>` : '';
      const meta = [grpTag, headsTag, r.person.isNewHire ? '<span class="nh-tag">New hire</span>' : '', r.person.isPool ? '<span class="nh-tag" style="background:#dff0ee;color:#0E7C7B" title="Shared contract pool — several people can bill toward this line">POOL</span>' : '', empTag, lvTag, r.person.title ? esc(r.person.title) : ''].filter(Boolean).join(' ');
      body += `<tr><td class="who"><div class="who-name" data-exp="${esc(r.person.id)}">${esc(r.person.name)}</div>${meta ? `<div class="who-meta">${meta}</div>` : ''}</td>`;
      ms.forEach(m => {
        const v = r.vals[m]; const plan = r.byMonth[m] || 0;
        const hasPursuit = metric === 'plan' && inWin.some(a => isPursuitAlloc(a) && S.allocActiveIn(a, m));
        const cls = metric === 'var' ? vCls(v, plan) : (v == null ? 'nodata' : uCls(r.isGroup ? Math.min(Math.round(v), 100) : Math.round(v)));
        const tip = v == null ? (m === AX.nowYm ? 'Too early in the month to judge' : 'No Clockify data for this month') : metric === 'plan' ? `${Math.round(v)}% projected` : metric === 'actual' ? `${Math.round(v)}% actual · ${Math.round(plan)}% projected` : `${fmtSigned(Math.round(v), 0)} pts vs ${Math.round(plan * AX.planFrac(m))}% projected${m === AX.nowYm ? ' (month to date)' : ''}`;
        body += `<td><span class="cell ${cls} ${hasPursuit ? 'has-pursuit' : ''} ${m < nowYm ? 'past' : ''}" title="${tip}${hasPursuit ? ' · includes pursuit hours' : ''}">${fmtCell(v)}</span></td>`;
      });
      body += `<td>${projectCount}</td><td class="pk ${isOver(r) ? 'over' : ''}">${metric === 'var' ? fmtSigned(Math.round(toU(r.peakShown)), 0) + (hrsMode() ? ' h' : '') : Math.round(toU(r.peakShown)) + (hrsMode() ? ' h' : '%')}</td></tr>`;
      if (state.expandedRoster.has(r.person.id)) {
        let pr = '';
        if (metric === 'plan') {
          /* Jeff's structure from the Aug 13 review: the signed work totalled on
             its own, the pursuits totalled on their own, then the combined line —
             so "what are they actually committed to" and "what if it all lands"
             are two separate readings rather than one blended number. */
          let prevLabel = null;
          const rowFor = (a) => {
            const isP = isPursuitAlloc(a);
            const stat = isP ? ' <span class="status-p">pursuit</span>' : '';
            const note = a.note ? ` <span class="vmini" title="${esc(a.note)}">— ${esc(a.note.length > 40 ? a.note.slice(0, 40) + '…' : a.note)}</span>` : '';
            const lbl = labelOf(a); const again = lbl === prevLabel; prevLabel = lbl;
            return `<tr class="drawer-tr alloc-row ${isP ? 'pursuit-row' : ''} ${again ? 'same-again' : ''}" data-edit-alloc="${esc(a.id)}" title="Click to edit this allocation${again ? ' · same project as the row above' : ''}"><td class="who dproj">${again ? '<span class="again">↳ </span>' : ''}${pLbl(a.project, a.client)}${stat}${contractTag(a)}${note}</td>${ms.map(m => `<td class="dcell">${S.allocActiveIn(a, m) ? allocU(r.person, a.pct) : '·'}</td>`).join('')}<td class="dcell dacts" colspan="2">${drawerActs(a)}</td></tr>`;
          };
          const sumRow = (label, list, style, title) => {
            const cells = ms.map(m => {
              const v = list.reduce((t, a) => t + (S.allocActiveIn(a, m) ? (parseFloat(a.pct) || 0) : 0), 0);
              return `<td class="dcell" style="${style}">${v ? allocU(r.person, v) : '·'}</td>`;
            }).join('');
            return `<tr class="drawer-tr"${title ? ` title="${esc(title)}"` : ''}><td class="who dproj" style="${style}">${esc(label)}</td>${cells}<td class="dcell"></td><td class="dcell"></td></tr>`;
          };
          /* Alphabetical by project, then by start month — a project that
             appears twice (ramping up, ramping down) sits on adjacent rows.
             The signed / pursuit split and its subtotals stay. */
          const labelOf = (a) => String((S.projectLabel(a.project, a.client) || {}).name || a.project || '').toLowerCase();
          const byProj = (a, b) => labelOf(a).localeCompare(labelOf(b)) || String(a.start || '').localeCompare(String(b.start || '')) || (b.pct - a.pct);
          const firm = inWin.filter(a => !isPursuitAlloc(a)).sort(byProj);
          const purs = inWin.filter(a => isPursuitAlloc(a)).sort(byProj);
          const SUB = 'font-weight:700;background:#f4f6f7';
          const ALL = 'font-weight:800;background:#eceff1;border-top:1px solid rgba(37,39,58,0.25)';
          prevLabel = null; pr += firm.map(rowFor).join('');
          if (firm.length && purs.length) pr += sumRow('Subtotal · signed work', firm, SUB, 'Confirmed commitments only — what they are actually on the hook for');
          if (purs.length) {
            prevLabel = null; pr += purs.map(rowFor).join('');
            pr += sumRow('Subtotal · pursuits', purs, SUB, 'Unsigned work — only lands if these convert');
            pr += sumRow('Total · if every pursuit lands', inWin, ALL, 'Signed plus pursuit — the worst case for their capacity');
          } else if (firm.length > 1) {
            pr += sumRow('Total', firm, ALL, '');
          }
        } else {
          // one row per project they are planned on OR logged time to, in % of their capacity
          const cap = capOf(r.person);
          const names = [...projSet].map(pn => { const planM = {}, actM = {}; ms.forEach(m => { planM[m] = inWin.filter(a => a.project === pn && S.allocActiveIn(a, m)).reduce((t, a) => t + (parseFloat(a.pct) || 0), 0) * AX.planFrac(m); actM[m] = (((AX.byPP[r.person.id] || {})[pn] || { m: {} }).m[m] || 0) / cap * 100; }); const alloc = inWin.find(a => a.project === pn); return { pn, client: alloc ? alloc.client : (((AX.byPP[r.person.id] || {})[pn] || {}).client || ''), planM, actM, alloc, tot: ms.reduce((t, m) => t + actM[m], 0) }; }).sort((a, b) => String((S.projectLabel(a.pn, a.client) || {}).name || a.pn).toLowerCase().localeCompare(String((S.projectLabel(b.pn, b.client) || {}).name || b.pn).toLowerCase()));
          names.forEach(x => {
            const cells = ms.map(m => { if (!AX.covered.has(m)) return '<td class="dcell" style="color:#c9cdd3">·</td>'; const v = metric === 'actual' ? x.actM[m] : x.actM[m] - x.planM[m]; const rv = Math.round(v); const ru = Math.round(toU(v)); const txt = metric === 'actual' ? (ru ? ru + (hrsMode() ? ' h' : '%') : '·') : (ru ? fmtSigned(ru, 0) + (hrsMode() ? ' h' : '') : '·'); const col = metric === 'var' && rv ? (v > Math.max(0.1 * x.planM[m], 5) ? 'color:#7a5600' : v < -Math.max(0.1 * x.planM[m], 5) ? 'color:#4a5560' : '') : ''; return `<td class="dcell" style="${col}" title="${metric === 'actual' ? `${Math.round(x.actM[m])}% actual · ${Math.round(x.planM[m])}% projected` : `${fmtSigned(rv, 0)} pts vs ${Math.round(x.planM[m])}% projected`}">${txt}</td>`; }).join('');
            pr += `<tr class="drawer-tr ${x.alloc ? 'alloc-row' : ''}" ${x.alloc ? `data-edit-alloc="${esc(x.alloc.id)}" title="Click to edit this allocation"` : 'title="Logged time, no allocation"'}><td class="who dproj">${pLbl(x.pn, x.client)}${x.alloc ? '' : ' <span class="nh-tag" style="background:#fdf3d7;color:#8a6d00">no plan</span>'}</td>${cells}<td class="dcell dacts" colspan="2">${x.alloc ? drawerActs(x.alloc) : ''}</td></tr>`;
          });
          if (names.length > 1) { const tot = ms.map(m => { if (!AX.covered.has(m)) return '<td class="dcell" style="color:#c9cdd3">·</td>'; const v = r.vals[m]; const ru = Math.round(toU(v || 0)); return `<td class="dcell" style="font-weight:800;background:#eceff1">${ru ? (metric === 'var' ? fmtSigned(ru, 0) + (hrsMode() ? ' h' : '') : ru + (hrsMode() ? ' h' : '%')) : '·'}</td>`; }).join(''); pr += `<tr class="drawer-tr"><td class="who dproj" style="font-weight:800;background:#eceff1">Total</td>${tot}<td class="dcell"></td><td class="dcell"></td></tr>`; }
        }
        if (!pr) pr = `<tr class="drawer-tr"><td class="who dproj"><em class="note-txt">${metric === 'plan' ? 'No allocations in this window.' : 'Nothing planned or logged in this window.'}</em></td>${ms.map(() => '<td class="dcell">·</td>').join('')}<td class="dcell"></td><td class="dcell"></td></tr>`;
        { const out = allocs.length - inWin.length; if (out) pr += `<tr class="drawer-tr"><td class="who dproj" colspan="${ms.length + 3}"><em class="note-txt">${out} allocation${out === 1 ? '' : 's'} for ${esc(r.person.name)} ${out === 1 ? 'sits' : 'sit'} outside this window — move the window to see or edit ${out === 1 ? 'it' : 'them'}.</em></td></tr>`; }
        pr += drawerAddRow(ms, { person: r.person.name }, '+ Add a project for ' + r.person.name);
        body += pr;
      }
    });
    const table = rows.length ? `<div class="hm-wrap"><table class="hm"><thead>${head}</thead><tbody>${body}</tbody></table></div>` : `<div class="empty">No people match.</div>`;
    const legend = metric === 'var'
      ? `<div class="legend"><span><span class="sw" style="background:#cfe6e4"></span>within ±10% of plan</span><span><span class="sw" style="background:#fce7c2"></span>more time than planned</span><span><span class="sw" style="background:#f6c9c2"></span>far more (&gt;50% over)</span><span><span class="sw" style="background:#eef4f4"></span>less than planned</span><span><span class="sw" style="background:repeating-linear-gradient(45deg,#f7f6f3 0 4px,#fff 4px 8px)"></span>no Clockify data</span><span style="margin-left:auto">Click a name for the project split, click a planned row to edit it.</span></div>`
      : `<div class="legend">
      <span><span class="sw" style="background:#eef4f4"></span>≤85% headroom</span>
      <span><span class="sw" style="background:#cfe6e4"></span>86–100% full</span>
      <span><span class="sw" style="background:#fce7c2"></span>101–120% over</span>
      <span><span class="sw" style="background:#f6c9c2"></span>121–150%</span>
      <span><span class="sw" style="background:#e4453a"></span>&gt;150% critical</span>
      ${metric === 'plan' ? '<span><span class="sw sw-stripe"></span>includes pursuit hours — not yet signed</span>' : '<span><span class="sw" style="background:repeating-linear-gradient(45deg,#f7f6f3 0 4px,#fff 4px 8px)"></span>no Clockify data</span>'}
      <span style="margin-left:auto">Click a name for their allocations; edit, delete or add rows right in the drawer.</span>
    </div>`;
    $('#p-people').innerHTML = kpis + toolbar + table + legend;
    wireMetric('#p-people', renderPeople);
    $('#ppl-search').oninput = searchBox('#ppl-search', v => { state.pplSearch = v; renderPeople(); });
    $('#ppl-expand-toggle').onclick = () => {
      if (allExpanded) state.expandedRoster.clear();
      else rows.forEach(r => state.expandedRoster.add(r.person.id));
      renderPeople();
    };
    $$('#p-people .who-name').forEach(el => el.onclick = () => { const id = el.dataset.exp; if (state.expandedRoster.has(id)) state.expandedRoster.delete(id); else state.expandedRoster.add(id); renderPeople(); });
    $$('#p-people [data-edit-alloc]').forEach(tr => tr.onclick = () => openAllocModal(tr.dataset.editAlloc));
    wireDrawerActs('#p-people');
    restore();
  }

  /* ---------- edit · delete · add straight from a drawer ----------
     The By Project and By Person drawers are where the plan is READ, so
     they are where it gets changed too — no round trip to the Allocations
     tab. Same modal, same verbs, same trail. */
  function drawerActs(a) {
    return `<span class="row-act" onclick="event.stopPropagation()"><button type="button" data-dedit="${esc(a.id)}" title="Edit this allocation">Edit</button><button type="button" class="del" data-ddel="${esc(a.id)}" title="Delete this allocation — the plan only; logged hours stay">Del</button></span>`;
  }
  function drawerAddRow(ms, preset, label) {
    return `<tr class="drawer-tr drawer-add"><td class="who dproj" colspan="${ms.length + 3}"><a href="#" class="drawer-add-link" data-dadd="${esc(JSON.stringify(preset))}">${esc(label)}</a></td></tr>`;
  }
  function wireDrawerActs(scope) {
    $$(`${scope} [data-dedit]`).forEach(b => b.onclick = (e) => { e.stopPropagation(); openAllocModal(b.dataset.dedit); });
    $$(`${scope} [data-ddel]`).forEach(b => b.onclick = (e) => {
      e.stopPropagation();
      const a = S.listAllocations().find(x => x.id === b.dataset.ddel); if (!a) return;
      const who = (S.getPerson(a.personId) || {}).name || a.personName || '';
      if (!confirm(`Delete ${who}'s allocation on ${a.project}?\n\n${S.ymLabel(a.start)}${a.end && a.end !== a.start ? ' – ' + S.ymLabel(a.end) : ''} at ${Math.round(parseFloat(a.pct) || 0)}%.\n\nOnly the plan goes — logged Clockify hours stay.`)) return;
      S.deleteAllocation(a.id); state._gapsKey = null; toast('Allocation deleted.'); P.renderAll();
    });
    $$(`${scope} [data-dadd]`).forEach(a => a.onclick = (e) => { e.preventDefault(); e.stopPropagation(); let preset = {}; try { preset = JSON.parse(a.dataset.dadd); } catch (err) {} openAllocModal(null, preset); });
  }

  /** Where an allocation came from: a contract tag, and the contract's own
      figure when someone has since changed the row. */
  function contractTag(a) {
    if (!a) return '';
    const d = S.allocContractDrift(a);
    if (d) {
      const win = (x, y) => x ? S.ymLabel(x) + (y && y !== x ? ' – ' + S.ymLabel(y) : '') : '';
      const bits = [];
      if (d.pctChanged) bits.push(`${d.pct}% → ${a.pct}%`);
      if (d.datesChanged) bits.push(`${win(d.start, d.end)} → ${win(a.start, a.end)}`);
      return ` <span class="nh-tag ct-tag changed" title="Accepted from the contract at ${d.pct}%${d.start ? ' for ' + win(d.start, d.end) : ''}; the plan was changed since. The contract itself is unchanged.">📄 contract ${esc(bits.join(' · '))}</span>`;
    }
    if (a.contract || a.contractRole || a.contractResource) return ` <span class="nh-tag ct-tag" title="Accepted from the contract staffing${a.contract ? ' at ' + a.contract.pct + '%' + (a.contract.want && a.contract.want !== a.contract.pct ? ' (contract total ' + a.contract.want + '%)' : '') : ''}">📄 contract</span>`;
    return '';
  }
  function pLbl(name, client) { const L = S.projectLabel(name, client); return esc(L.name) + (L.legacy ? ' <span class="nh-tag" style="background:#fbe9e7;color:#8f2418" title="An old matrix name with no fee project chosen yet — move it from the banner at the top of Allocations">needs a project</span>' : ''); }
  /* Rows the move to fee keys could not place: still under their old matrix
     name, counted toward nobody's contract. One picker per name moves every
     row at once; the engine's best guess is offered as a one-click take. */
  function legacySectionHtml() {
    const legacy = S.legacyProjects(); if (!legacy.length) return '';
    return `<div style="background:#fff;border:1px solid rgba(37,39,58,0.12);border-left:4px solid #C0392B;padding:12px 16px;margin-bottom:14px">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px"><span style="font-family:var(--font-display);font-size:10px;font-weight:800;letter-spacing:0.1em;text-transform:uppercase;color:#8f2418">⚠ ${legacy.length} allocation project name${legacy.length === 1 ? ' is' : 's are'} not fee-tool names</span><span class="note-txt">Rows planned under a name the fee tool does not know. Map each to the fee project (or internal line) it staffs and every row moves at once; until then they count toward nobody's contract.</span></div>
      <table class="dt"><thead><tr><th>Name in the allocations</th><th class="num">Rows</th><th class="num">People</th><th>Looks like</th><th style="width:34%">Map to fee-tool project</th></tr></thead><tbody>
      ${legacy.map(g => `<tr><td class="pname">${esc(g.name)}<div class="vmini">${esc(g.client || '')}</div></td><td class="num">${g.rows}</td><td class="num">${g.people}</td><td>${g.suggest ? `<span class="badge pursuit">${esc(g.suggest.label)}</span> <button class="btn sm" data-legacy-take="${esc(g.name)}" data-key="${esc(g.suggest.key)}">Use this</button>` : '<span class="vmini">no match</span>'}</td><td><input list="target-dl" data-legacy-move="${esc(g.name)}" class="fee-link-sel" style="width:95%" placeholder="type the fee project…"></td></tr>`).join('')}
      </tbody></table>${targetDatalist()}</div>`;
  }
  /** Fee projects and internal lines, as a datalist every "where does this go" box shares. */
  function targetDatalist() { return `<datalist id="target-dl">${S.listFeeProjects().map(p => `<option value="${esc(p.label)}"></option>`).join('')}${S.INTERNAL_ORDER.map(k => `<option value="${esc(S.INTERNAL_LINES[k].label)}" label="internal line"></option>`).join('')}</datalist>`; }
  /** What someone typed in a target box → { feeId } | { internal } | null. */
  function mapTargetFor(v) { const t = S.projectRefToTarget(v); if (t) return t; const h = resolveTyped(v, S.listFeeProjects(), ['label', 'name', 'client']); return h ? { feeId: h.id } : null; }
  function wireLegacy(scope, rerender) {
    const done = (r) => { state._gapsKey = null; toast(`Moved ${r.rows} allocation${r.rows === 1 ? '' : 's'} onto ${r.label}${r.pinned ? ' — and the Clockify hours under that name land there too' : ''}.`); rerender(); };
    $$(`${scope} [data-legacy-move]`).forEach(inp => inp.onchange = () => { const v = inp.value.trim(); if (!v) return; const t = mapTargetFor(v); if (!t) { inp.style.borderColor = '#C0392B'; inp.title = 'Pick a fee project or internal line from the list — or type more of the name/client, it only needs to be unique.'; return; } done(S.placeName(inp.dataset.legacyMove, t)); });
    $$(`${scope} [data-legacy-take]`).forEach(b => b.onclick = () => { const t = S.projectRefToTarget(b.dataset.key); if (!t) return; done(S.placeName(b.dataset.legacyTake, t)); });
  }

  /* ---------- ACTUALS vs EXPECTED ----------
     Just the comparison now. The Clockify import card, the ①②③ glossary and
     the data-health notices that used to stack above it live on Data Sources
     (import + health) and in the header glossary button — this tab opens on
     the thing it's named after. */
  function renderActuals() {
    const has = S.hasActuals();
    let html = '';
    let cmpParts = null;   // { beforeHtml, toolbarHtml, sig } when the view has a toolbar to keep
    if (!has) {
      const meta = S.actualsMeta();
      html += `<div class="note-txt" style="margin:0 0 12px;padding:10px 14px;background:#fdf6e3;border-left:3px solid #e8b563">③ Actuals aren't loaded${meta.importedAt ? '' : ' yet'} — the comparison below shows ① Plan vs ② Contract only. <a href="#" data-goto-tab="sources" style="font-weight:700">Load them in Data Sources →</a></div>`;
    }

    const cat = window.RATES_CATALOG;
    const canDollars = !!(cat && cat.hydrated);
    const dollars = state.varUnit === 'dollars' && canDollars;
    const mineOnly = dollars && P.viewMode === 'team' && !adminHere();
    const ownsProjectRef = (ref) => { const pL = S.projectLabel(ref); return !!(pL.feeId && ownsFee(pL.feeId)); };
    /* Two ways to price the hours in dollars mode, both against ② Savills
       revenue (the fee less the fee share): at each person's internal COST
       rate — did we make money — or at the CONTRACTED rate their title bills
       at on that project — did the hours we spent bill out at what we priced. */
    const basis = dollars ? (state.varRate === 'contract' ? 'contract' : 'cost') : null;
    const atContract = basis === 'contract';
    const L2 = '② Savills revenue', L2s = 'fee less fee share';
    const L3 = atContract ? '③ Hours at contracted rate' : '③ Cost of hours logged';
    const L3s = atContract ? 'hours × the rate the role bills at' : 'hours × cost rate';
    const marginWord = atContract ? 'Realization' : 'Margin';
    const _fmtHours = fmtH;
    const fmtD = (n) => window.UFC_UI.money(n || 0);
    {
      const fmtH = dollars ? fmtD : _fmtHours;   // shadow: every figure below follows the unit toggle
      const noRate = new Set(); const _rateCache = {};
      const noRateProj = new Map();   // contract basis: project → why it has no contracted rate (projects, not people — the list stays readable)
      const rateOf = (person, project) => {
        if (!person) return 0;
        const key = person.id + '|' + (atContract ? project : '');
        if (_rateCache[key] != null) return _rateCache[key];
        let r = 0;
        if (atContract) {
          const pL = S.projectLabel(project);
          r = pL.feeId && S.personContractRate ? (S.personContractRate(person, pL.feeId) || 0) : 0;
          if (!r) { noRate.add(person.name); noRateProj.set(pL.name || project, pL.feeId ? 'roles not priced' : 'internal line'); }
        } else {
          r = S.personCostRate(person) || 0;
          if (!r) noRate.add(person.name + (person.title ? ' — ' + person.title : ' — no title yet'));
        }
        return (_rateCache[key] = r);
      };
      // ② in dollars is SAVILLS REVENUE — the fee less the fee share — not the fee billed
      const cpM = (cp, m) => dollars ? ((cp.revByMonth || {})[m] || 0) : (cp.byMonth[m] || 0);
      const cpTot = (cp) => dollars ? (cp.revTotal || 0) : cp.total;
      const msAsc = months();
      const ms = msAsc;
      // Display order: chronological, Jan → Dec (matches the chart above)
      const msDesc = msAsc.slice();
      const showMonths = true;
      const projFilter = state.varProject;
      let rows = S.varianceMatrix(ms, { project: projFilter || undefined, person: state.varPerson || undefined });
      // Leaves consume capacity but bill nothing — plan-vs-actual noise here.
      rows = rows.filter(r => !S.isLeaveProject(r.project));
      // A Clockify project nothing in the fee tool claims is not a project to
      // compare against — it lives on the Mapping tab until someone maps it.
      rows = rows.filter(r => !r.unmapped);
      // A revenue leader's team view: dollars only for the projects they own.
      // Another leader's project their people are on stays in Hours, never priced.
      if (mineOnly) rows = rows.filter(r => ownsProjectRef(r.project));
      // Type-to-search narrows live; Enter (or a pick from the list) locks it as a chip.
      const pq = String(state.varProjectQ || '').trim().toLowerCase(), qq = String(state.varPersonQ || '').trim().toLowerCase();
      // every word typed has to appear somewhere — "fanatics mir" finds "Fanatics — Miramar Commerce Warehouse"
      const words = (q) => q.split(/\s+/).filter(Boolean);
      const hasAll = (hay, q) => { const h = hay.toLowerCase(); return words(q).every(w => h.includes(w)); };
      if (pq) rows = rows.filter(r => hasAll(r.project + ' ' + (r.client || '') + ' ' + S.projectLabel(r.project, r.client).name, pq));
      if (qq) rows = rows.filter(r => hasAll(String(r.person.name || ''), qq));
      // Dollars mode: ①③ become hours × the person's internal COST rate (by title)
      if (dollars) rows = rows.map(r => { const k = rateOf(r.person, r.project); const bm = {}; ms.forEach(m => { const c = r.byMonth[m]; bm[m] = { e: c.e * k, a: c.a * k }; }); return { ...r, expected: r.expected * k, actual: r.actual * k, variance: r.variance * k, byMonth: bm }; });
      const byPerson = state.varGroup === 'person';
      // group by project or by person
      const byProj = {};
      rows.forEach(r => { const k = byPerson ? r.person.id : r.project; (byProj[k] = byProj[k] || []).push(r); });
      // Roll every Macro/Time-Off-named project into one combined row instead
      // of cluttering the list with each overhead line item separately — the
      // chart above already shows the true billable/macro/PTO split. The
      // "Include Macro / Time Off" checkbox controls whether that combined
      // row shows at all (unchecked = hide it from this list entirely).
      if (!byPerson) {
        const macroKeys = Object.keys(byProj).filter(k => S.isTimeOffProject(k) || S.isMacroProject(k));
        if (macroKeys.length) {
          const combined = [];
          macroKeys.forEach(k => { combined.push(...byProj[k]); delete byProj[k]; });
          if (state.showMacro) byProj['Macro / Time Off'] = combined;
        }
      }
      // EVERYTHING with Savills revenue in the window is on this list — a
      // project nobody has allocated or logged against still has a fee to
      // earn, and leaving it off made the view look complete when it wasn't.
      const unstaffed = new Set();
      if (!byPerson && !qq && !state.varPerson) {
        let univ = []; try { univ = S.revenueUniverse(ms); } catch (e) { console.warn('revenue universe', e); }
        univ.forEach(u => {
          if (byProj[u.label]) return;
          if (mineOnly && !ownsFee(u.feeId)) return;
          if (projFilter && S.rollKey(S.keyForRef(projFilter)) !== u.key) return;
          if (pq && !hasAll(u.label + ' ' + (u.client || ''), pq)) return;
          byProj[u.label] = []; unstaffed.add(u.label);
        });
      }
      const projNames = Object.keys(byProj).sort((a, b) => byPerson ? (S.getPerson(a) || { name: a }).name.localeCompare((S.getPerson(b) || { name: b }).name) : a.localeCompare(b));
      const totExp = rows.reduce((s, r) => s + r.expected, 0), totAct = rows.reduce((s, r) => s + r.actual, 0);

      const projList = S.distinctProjects().filter(x => !S.isLeaveProject(x));
      const pplList = S.listPeople().filter(S.inView).sort((a, b) => a.name.localeCompare(b.name));
      const lockedPerson = state.varPerson ? (S.getPerson(state.varPerson) || { name: state.varPerson }).name : '';
      const findBox = (id, q, list, chip, unlockKey, ph) => `<span class="cmp-find">${chip ? `<span class="lock-chip" title="Locked — click × to clear">🔒 ${esc(chip)}<button type="button" data-unlock="${unlockKey}" aria-label="Clear">×</button></span>` : `<input type="search" id="${id}" list="${id}-list" placeholder="${ph}" value="${esc(q)}" autocomplete="off"><datalist id="${id}-list">${list.map(v => typeof v === 'string' ? `<option value="${esc(v)}">` : `<option value="${esc(v.value)}" label="${esc(v.label)}">`).join('')}</datalist>`}</span>`;
      // Suggestions carry the fee name (what people know) with the matrix name as the value that locks.
      const projSuggest = projList;
      const findProject = findBox('var-project-q', state.varProjectQ, projSuggest, projFilter ? S.projectLabel(projFilter).name : '', 'project', 'Project or client…');
      const findPerson = findBox('var-person-q', state.varPersonQ, pplList.map(x => x.name), lockedPerson, 'person', 'Person…');
      // Contract only applies when grouped by project (the contract has no names)
      let totContract = 0; const contractByProj = {};
      (byPerson ? [...new Set(rows.map(r => r.project))] : projNames).forEach(pn => { const cl = (rows.find(r => r.project === pn) || {}).client || ''; const cp = S.contractPlan(pn, ms, cl); if (cp) { contractByProj[pn] = cp; totContract += cpTot(cp); } });
      // monthly sums for the trend chart — macroM/ptoM track how much of actM
      // is Macro/non-billable vs Time Off specifically, so the chart can show
      // billable actuals separately from overhead instead of blending them.
      const planM = {}, actM = {}, conM = {}, macroM = {}, ptoM = {};
      ms.forEach(m => { planM[m] = 0; actM[m] = 0; conM[m] = 0; macroM[m] = 0; ptoM[m] = 0; });
      rows.forEach(r => {
        const isPto = S.isTimeOffProject(r.project);
        const isMacro = !isPto && S.isMacroProject(r.project);
        ms.forEach(m => { const c = r.byMonth[m]; planM[m] += c.e; actM[m] += c.a; if (isPto) ptoM[m] += c.a; else if (isMacro) macroM[m] += c.a; });
      });
      Object.values(contractByProj).forEach(cp => ms.forEach(m => { conM[m] += cpM(cp, m); }));
      html += dollars ? `<div class="kpi-strip">
        <div class="kpi-card"><div class="k-num">${fmtH(totContract)}</div><div class="k-lbl">${L2} (${L2s})</div></div>
        <div class="kpi-card accent"><div class="k-num">${fmtH(totAct)}</div><div class="k-lbl">${L3} (${L3s})</div></div>
        <div class="kpi-card"><div class="k-num">${fmtH(totExp)}</div><div class="k-lbl">① Matrix plan at the same rate · reference</div></div>
        <div class="kpi-card ${totContract - totAct < 0 ? 'warn' : ''}"><div class="k-num">${atContract ? (totAct ? Math.round(totContract / totAct * 100) + '%' : '—') : fmtH(totContract - totAct)}</div><div class="k-lbl">${atContract ? 'Realization · ② revenue ÷ ③ hours at contracted rate' + (totContract - totAct ? ' · ' + (totContract - totAct < 0 ? '−' : '+') + fmtH(Math.abs(totContract - totAct)) : '') : 'Margin · ② revenue − ③ cost' + (totContract ? ' · ' + Math.round((totContract - totAct) / totContract * 100) + '%' : '')}</div></div>
      </div>${noRate.size ? (atContract
        ? (() => { const unpriced = [...noRateProj].filter(([, why]) => why === 'roles not priced').map(([n]) => n).sort(); const internal = [...noRateProj].filter(([, why]) => why === 'internal line').map(([n]) => n).sort(); const show = (arr) => esc(arr.slice(0, 10).join(' · ')) + (arr.length > 10 ? ` · +${arr.length - 10} more` : ''); return `<div class="note-txt" style="margin:-8px 0 12px;color:#8a6d00">⚠ Hours with no contracted rate count as $0 here${unpriced.length ? ` — <b>${unpriced.length} project${unpriced.length === 1 ? ' has' : 's have'} no priced roles</b> (price the roster in the calculator): ${show(unpriced)}` : ''}${internal.length ? ` — and internal lines never have one: ${show(internal)}` : ''}.</div>`; })()
        : `<div class="note-txt" style="margin:-8px 0 12px;color:#8a6d00">⚠ No cost rate for: ${esc([...noRate].join(' · '))} — their hours count as $0. Fix the title on the roster (Clockify carries it in on the next pull).</div>`) : ''}` : `<div class="kpi-strip">
        <div class="kpi-card accent"><div class="k-num">${fmtH(totExp)}</div><div class="k-lbl">① Matrix plan (JS sheet) · hrs</div></div>
        <div class="kpi-card"><div class="k-num">${fmtH(totContract)}</div><div class="k-lbl">② Per contract (fee tool) · hrs</div></div>
        <div class="kpi-card"><div class="k-num">${fmtH(totAct)}</div><div class="k-lbl">③ Actual (Clockify) · hrs</div></div>
        <div class="kpi-card ${Math.abs(totAct - totExp) > totExp * 0.1 ? 'warn' : ''}"><div class="k-num">${totAct >= totExp ? '+' : ''}${fmtH(totAct - totExp)}</div><div class="k-lbl">Actual − matrix plan</div></div>
      </div>`;
      // Bridge nudge — contract roles the matrix hasn't staffed yet.
      if (!byPerson && !projFilter) {
        const bg = bridgeGapsCached();
        if (bg.length) html += `<div class="note-txt" style="margin:0 0 10px;padding:8px 12px;background:#e7f0ee;border-left:3px solid var(--sav-teal)">🤝 <b>${bg.length}</b> contract role${bg.length === 1 ? ' isn’t' : 's aren’t'} fully staffed in the matrix — <a href="#" data-goto-tab="allocations" style="font-weight:700">review &amp; confirm in Allocations →</a></div>`;
      }
      const beforeHtml = html; html = '';
      html += `<div class="toolbar">
        <div class="seg-toggle" role="group" aria-label="Group by">
          <button type="button" class="seg-btn ${!byPerson ? 'active' : ''}" data-group="project">By Project</button>
          <button type="button" class="seg-btn ${byPerson ? 'active' : ''}" data-group="person">By Person</button>
        </div>
        ${findProject}${findPerson}
        ${canDollars ? `<div class="seg-toggle" role="group" aria-label="Units" title="Hours, or the same hours priced at each person’s cost rate against the contracted fee"><button type="button" class="seg-btn ${!dollars ? 'active' : ''}" data-unit="hours">Hours</button><button type="button" class="seg-btn ${dollars ? 'active' : ''}" data-unit="dollars">$ vs Savills revenue</button></div>` : ''}
        ${mineOnly ? `<span class="note-txt" style="font-weight:700">Dollars cover only the projects you lead. Other projects your people are on stay in Hours.</span>` : ''}
        ${dollars ? `<div class="seg-toggle" role="group" aria-label="Rate basis" title="Price the logged hours at each person’s internal cost rate (margin), or at the rate their title bills at on the project (realization)"><button type="button" class="seg-btn ${!atContract ? 'active' : ''}" data-rate="cost">At cost rate</button><button type="button" class="seg-btn ${atContract ? 'active' : ''}" data-rate="contract">At contracted rate</button></div>` : ''}
        ${!byPerson ? `<label class="chk" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px"><input type="checkbox" id="var-showmacro" ${state.showMacro ? 'checked' : ''}> Include Macro / Time Off</label>` : ''}
        <button type="button" class="seg-btn" id="cmp-expand-all" style="border:1px solid rgba(37,39,58,0.25)">Expand all</button>
        <span class="grow"></span><span class="note-txt">${dollars ? (atContract ? '② = Savills revenue — the fee less the fee share. ③ = hours × the CONTRACTED rate each person’s title bills at on that project (blended rate when the title is not on the contract). ③ above ② means the hours spent are worth more than the revenue earned: over-servicing. Realization = ② ÷ ③.' : '② = Savills revenue — the fee less the fee share. ③ = hours × the internal COST rate for each person’s title. Every project total compares ③ against ②; ① is the matrix plan priced at cost, kept as a reference row. Profitable = ③ below ②.') : `▲ over plan · ▼ under plan · ● on plan (±10%) — ① who we PLAN to staff (names) · ② what the CONTRACT is priced at (titles, no names) · ③ what actually got logged. Expected = ${S.monthHours()} hrs/mo × cap% × allocation%.`}</span></div>`;
      cmpParts = { beforeHtml, toolbarHtml: html, sig: [byPerson, dollars, atContract, canDollars, !!projFilter, !!state.varPerson, S.distinctProjects().length, S.listPeople().filter(S.inView).length].join('|') }; html = '';
      html += `<div class="legend" style="margin:-4px 0 10px"><span><span class="sw" style="background:#cfe6e4"></span>on plan (85–110%)</span><span><span class="sw" style="background:#fce7c2"></span>over plan${dollars ? ' / over the fee' : ''}</span><span><span class="sw" style="background:#eef4f4"></span>under plan</span><span><span class="sw" style="background:#f4f2ef"></span>logged with no plan</span><span>·&nbsp; nothing either way</span><span style="margin-left:auto">${dollars ? 'Each cell: what the hours cost (hours × cost rate), over what was planned. Project totals read against the fee billed, and a Margin row shows fee − cost by month.' : 'Each cell: the hours that happened, over what was planned.'}</span></div>`;
      html += compareChart(ms, planM, conM, actM, macroM, ptoM, projFilter, dollars, basis);

      if (!projNames.length) html += `<div class="empty">No matched allocations or actuals in this window.</div>`;
      const cmpHead = (firstCol) => `<thead><tr><th class="sticky-col">${firstCol}</th>${msDesc.map(m => `<th class="num">${esc(S.ymLabel(m))}<div class="vmini" style="text-transform:none;letter-spacing:0">${dollars ? (atContract ? 'at contract · of plan' : 'cost · of plan') : 'actual · of plan'}</div></th>`).join('')}<th class="num">${dollars ? '① Plan $' : '① Plan hrs'}</th><th class="num">${dollars ? (atContract ? '③ At contract' : '③ Actual cost') : '③ Actual hrs'}</th><th class="num">Variance${dollars ? '<div class="vmini" style="text-transform:none;letter-spacing:0">people vs ① · totals vs ② revenue</div>' : ''}</th><th class="num">${dollars ? '% of ① / ② revenue' : '% of plan'}</th></tr></thead>`;
      // One cell = one number you read (what happened), the plan beneath it,
      // the variance as the tint — no arrows, no slashes.
      const mcell = (ref, act, refWord) => {
        const w = refWord || 'of';
        if (!ref && !act) return '<td class="num cmp-c cmp-e">·</td>';
        if (!ref) return `<td class="num cmp-c cmp-noplan" title="${fmtH(act)} logged, nothing planned"><div class="cmp-a">${fmtH(act)}</div><div class="cmp-p">no plan</div></td>`;
        const cls = varCls(ref, act); const pct = Math.round(act / ref * 100);
        return `<td class="num cmp-c ${cls}" title="${fmtH(act)} against ${fmtH(ref)} · ${pct}%"><div class="cmp-a">${act ? fmtH(act) : '0'}</div><div class="cmp-p">${w} ${fmtH(ref)} · ${pct}%</div></td>`;
      };
      // Dollars: the line that answers the question — fee billed less cost, by month.
      const pctWord = atContract ? ((f, c) => c ? Math.round(f / c * 100) + '% realized' : 'no hours') : ((f, c) => f ? Math.round((f - c) / f * 100) + '% of revenue' : 'no revenue');
      const marginRow = (feeM, costM, feeTot, costTot) => `<tr style="background:#fff"><td class="pname sticky-col" style="font-weight:800">${marginWord} <span class="vmini" style="font-weight:600">· ② revenue − ③ ${atContract ? 'at contract' : 'cost'}</span></td>${msDesc.map(m => { const f = feeM(m) || 0, c = costM(m) || 0; if (!f && !c) return '<td class="num cmp-c cmp-e">·</td>'; const mg = f - c; return `<td class="num cmp-c" style="color:${mg < 0 ? '#A6131A' : '#1f5a3e'};font-weight:800" title="revenue ${fmtH(f)} − ${atContract ? 'hours at contract' : 'cost'} ${fmtH(c)}"><div class="cmp-a">${mg < 0 ? '−' : ''}${fmtH(Math.abs(mg))}</div><div class="cmp-p">${pctWord(f, c)}</div></td>`; }).join('')}<td class="num"></td><td class="num"></td><td class="num" style="font-weight:800;color:${feeTot - costTot < 0 ? '#A6131A' : '#1f5a3e'}">${feeTot - costTot < 0 ? '−' : ''}${fmtH(Math.abs(feeTot - costTot))}</td><td class="num vmini" style="font-weight:700">${atContract ? (costTot ? Math.round(feeTot / costTot * 100) + '% realized' : '—') : (feeTot ? Math.round((feeTot - costTot) / feeTot * 100) + '% margin' : '—')}</td></tr>`;
      const refRow = (label, refM, refTot, act, tip) => `<tr style="background:#f4f6f7"><td class="vmini sticky-col" style="font-weight:700" title="${esc(tip || '')}">${label}</td>${msDesc.map(m => `<td class="num vmini">${refM(m) ? fmtH(refM(m)) : '·'}</td>`).join('')}<td class="num vmini" style="font-weight:700">${fmtH(refTot)}</td><td class="num vmini">${fmtH(act)}</td><td class="num vmini ${varCls(refTot, act)}">${act >= refTot ? '+' : ''}${fmtH(act - refTot)}</td><td class="num vmini">${refTot ? Math.round(act / refTot * 100) + '%' : '—'}</td></tr>`;
      projNames.forEach(pn => {
        const list = byProj[pn].sort((a, b) => b.actual - a.actual);
        const pe = list.reduce((s, r) => s + r.expected, 0), pa = list.reduce((s, r) => s + r.actual, 0);
        const first = list[0] || {};
        const pL = byPerson ? null : S.projectLabel(pn, first.client || '');
        const cardTitle = byPerson ? (S.getPerson(pn) || { name: pn }).name : pL.name;
        const cardSub = byPerson ? ((S.getPerson(pn) || {}).title || '') : (first.client || pL.client || '');
        const bare = unstaffed.has(pn);   // revenue in the window, but nobody allocated and no hours logged
        // planned in the fee tool, but no Clockify project lands here yet — the hours cannot arrive
        const noCk = !byPerson && pL.feeId && !S.clockifyNamesFor(pL.key).length;
        const noCkTag = noCk ? ' <span class="badge" style="background:#fbe9e7;color:#8f2418;font-weight:800" title="No Clockify project is mapped to this fee project — logged hours cannot land here. Map one on the Mapping tab.">no Clockify project mapped</span>' : '';
        const bareTag = bare ? ' <span class="badge" style="background:#fff3cd;color:#7a5a00;font-weight:800" title="This project has Savills revenue in the window but no one is allocated to it and no Clockify hours have landed on it. Allocate people on the Allocations tab; map its Clockify project on Mapping.">revenue · no one allocated · no hours</span>' : '';
        const rowLabel = (r) => byPerson ? pLbl(r.project, r.client) : esc(r.person.name);
        const cp = byPerson ? null : contractByProj[pn];
        // Dollars: the yardstick is the FEE — what the client pays — not the
        // matrix hours priced at cost. The plan stays as a reference row.
        const feeRef = !!(dollars && cp && cpTot(cp) > 0);
        const fee = feeRef ? cpTot(cp) : 0;
        let b = '';
        list.forEach(r => {
          const vcls = varCls(r.expected, r.actual);
          const mcells = msDesc.map(m => { const c = r.byMonth[m]; return mcell(c.e, c.a); }).join('');
          b += `<tr><td class="pname sticky-col" style="font-weight:600">${rowLabel(r)}</td>${mcells}<td class="num">${fmtH(r.expected)}</td><td class="num">${fmtH(r.actual)}</td><td class="num ${vcls}">${varArrow(r.expected, r.actual)} ${r.variance >= 0 ? '+' : ''}${fmtH(r.variance)}</td><td class="num vmini">${r.expected ? Math.round(r.actual / r.expected * 100) + '%' : '—'}</td></tr>`;
        });
        // TOTAL row — per-month plan/actual/% summed over people; in dollars,
        // against the fee for the month when the project has one.
        const planMo = (m) => list.reduce((s, r) => s + r.byMonth[m].e, 0), actMo = (m) => list.reduce((s, r) => s + r.byMonth[m].a, 0);
        const refTot = feeRef ? fee : pe, refMo = feeRef ? (m) => cpM(cp, m) : planMo;
        const pcls = varCls(refTot, pa);
        const totCells = msDesc.map(m => mcell(refMo(m), actMo(m), feeRef ? 'of fee' : 'of')).join('');
        const totRow = `<tr style="background:#faf9f7;border-top:2px solid rgba(37,39,58,0.18)"><td class="pname sticky-col" style="font-weight:800">Total${feeRef ? ' <span class="vmini" style="font-weight:600">· vs ② revenue</span>' : ''}</td>${totCells}<td class="num" style="font-weight:800">${fmtH(pe)}</td><td class="num" style="font-weight:800">${fmtH(pa)}</td><td class="num ${pcls}" style="font-weight:800">${varArrow(refTot, pa)} ${pa >= refTot ? '+' : ''}${fmtH(pa - refTot)}</td><td class="num vmini" style="font-weight:700">${refTot ? Math.round(pa / refTot * 100) + '%' : '—'}</td></tr>`;
        // Trust marker: a pinned Mapping link and a fuzzy auto-match look the
        // same everywhere else — say which one this ② number is riding on.
        const autoMatched = cp && (cp.feeProjects || []).some(f => f.via !== 'mapped');
        const coN = cp && cp.changeOrders ? cp.changeOrders.length : 0;
        const coTag = coN ? ` <span class="badge" style="background:#e7eef0;color:var(--sav-navy);font-weight:700" title="${esc(cp.changeOrders.map(id => (S.projectLabel(id) || {}).name || id).join(' · '))}">+ ${coN} change order${coN === 1 ? '' : 's'}</span>` : '';
        const linkBadge = cp ? (autoMatched
          ? ` <span title="Fee link is auto-matched by name — confirm it in Mapping" style="color:#8a6d00;cursor:help">≈ auto</span>`
          : ` <span title="Fee link confirmed in Mapping" style="color:#0E7C7B;cursor:help">🔗</span>`) : '';
        const contractCell = cp ? `contract <b style="color:var(--sav-navy)">${fmtH(cpTot(cp))}</b>${linkBadge}` : (byPerson ? `<span style="color:#b0b5bc">no contract staffing</span>`
            : pL.feeId ? `<a href="Universal Fee Calculator.html?id=${encodeURIComponent(pL.feeId)}" style="color:#b0b5bc" title="The fee record has no priced roles — staff it in the calculator and the contract line appears here">no contract staffing priced ↗</a>`
            : `<a href="#" data-goto-tab="allocations" style="color:#b0b5bc" title="These rows are under a name the fee tool does not know — map them from the banner on Allocations">no contract staffing — needs a fee project</a>`);
        const summaryLine = feeRef
          ? `② revenue <b style="color:var(--sav-navy)">${fmtH(fee)}</b>${linkBadge} · ③ ${atContract ? 'at contract rate' : 'actual cost'} <b style="color:var(--sav-navy)">${fmtH(pa)}</b> · <span class="${pcls}">${atContract ? (pa ? Math.round(fee / pa * 100) + '% realized' : 'no hours') + ' · ' + (fee - pa >= 0 ? '+' : '') + fmtH(fee - pa) : (fee - pa >= 0 ? '+' : '') + fmtH(fee - pa) + ' margin · ' + Math.round(pa / fee * 100) + '% of revenue spent'}</span> · <span style="color:#8a94a0">① plan ${fmtH(pe)}</span>`
          : (atContract && !pe && !pa && !byPerson && noRateProj.has(pL.name)) ? `<span style="color:#8a6d00">no contracted rate — ${esc(noRateProj.get(pL.name))}</span> · ${contractCell}`
          : `① matrix <b style="color:var(--sav-navy)">${fmtH(pe)}</b> · ${contractCell} · ③ actual <b style="color:var(--sav-navy)">${fmtH(pa)}</b> · <span class="${pcls}">${pa >= pe ? '+' : ''}${fmtH(pa - pe)} vs plan</span>`;
        let contractTbl = '';
        if (cp && cp.roles.length) {
          contractTbl = `<div style="padding:8px 16px 12px;border-top:1px dashed rgba(37,39,58,0.12);background:#faf9f7">
            <div style="font-family:var(--font-display);font-size:9.5px;letter-spacing:0.05em;text-transform:uppercase;color:var(--sav-steel);margin-bottom:5px">② Per contract · ${esc((cp.feeProjects || []).map(f => f.name).join(' + '))} ${autoMatched ? '<span style="text-transform:none;letter-spacing:0;color:#8a6d00">≈ auto-matched — confirm in Mapping</span>' : '<span style="text-transform:none;letter-spacing:0;color:#0E7C7B">🔗 confirmed link</span>'} <span style="text-transform:none;letter-spacing:0">(titles — match people to these when staffing)</span></div>
            <div style="display:flex;flex-wrap:wrap;gap:6px">${cp.roles.map(r => `<span class="mv-chip" style="background:#e7eef0"><b>${_fmtHours(r.hours)}h</b> ${esc(r.title)} · ${r.fteMonths} FTE-mo</span>`).join('')}</div>
          </div>`;
        }
        const refRows = feeRef
          ? marginRow((m) => cpM(cp, m), actMo, fee, pa) + refRow('① Plan (matrix × rate)', planMo, pe, pa, 'The matrix plan priced at the same rate — a reference, not the yardstick')
          : (cp ? refRow(dollars ? '② Savills revenue $' : '② Contract (titles)', (m) => cpM(cp, m), cpTot(cp), pa, '') : '');
        html += `<details class="cmp-card" style="background:#fff;border:1px solid rgba(37,39,58,0.12);margin-bottom:12px">
          <summary style="display:flex;justify-content:space-between;align-items:center;padding:11px 16px;cursor:pointer">
            <div class="pname" style="font-size:14px">${esc(cardTitle)} <span class="note-txt">· ${esc(cardSub)}</span>${noCkTag}${bareTag}${coTag}</div>
            <div class="note-txt">${summaryLine}</div>
          </summary>
          <div style="border-top:1px solid rgba(37,39,58,0.1)">
          ${bare ? '<div class="note-txt" style="padding:8px 16px;color:#7a5a00">No one is allocated to this project and no Clockify hours have landed on it — the revenue below is being earned by nobody on record.</div>' : ''}
          <div class="cmp-scroll"><table class="dt cmp-table">${cmpHead(byPerson ? 'Project' : 'Person')}<tbody>${b}${totRow}${refRows}
          </tbody></table></div>
          ${contractTbl}
          </div>
        </details>`;
      });
      if (projNames.length) {
        const feeRefAll = !!(dollars && totContract > 0);
        const refTot = feeRefAll ? totContract : totExp, refMo = feeRefAll ? (m) => conM[m] || 0 : (m) => planM[m] || 0;
        const gtCells = msDesc.map(m => mcell(refMo(m), actM[m] || 0, feeRefAll ? 'of fee' : 'of')).join('');
        const gtCls = varCls(refTot, totAct);
        const gtSummary = feeRefAll
          ? `② revenue <b style="color:var(--sav-navy)">${fmtH(totContract)}</b> · ③ ${atContract ? 'at contract rate' : 'actual cost'} <b style="color:var(--sav-navy)">${fmtH(totAct)}</b> · <span class="${gtCls}">${atContract ? (totAct ? Math.round(totContract / totAct * 100) + '% realized' : 'no hours') + ' · ' + (totContract - totAct >= 0 ? '+' : '') + fmtH(totContract - totAct) : (totContract - totAct >= 0 ? '+' : '') + fmtH(totContract - totAct) + ' margin · ' + Math.round(totAct / totContract * 100) + '% of revenue spent'}</span> · <span style="color:#8a94a0">① plan ${fmtH(totExp)}</span>`
          : `① matrix <b style="color:var(--sav-navy)">${fmtH(totExp)}</b> · ② contract <b style="color:var(--sav-navy)">${fmtH(totContract)}</b> · ③ actual <b style="color:var(--sav-navy)">${fmtH(totAct)}</b> · <span class="${gtCls}">${totAct >= totExp ? '+' : ''}${fmtH(totAct - totExp)} vs plan</span>`;
        const gtRef = feeRefAll
          ? marginRow((m) => conM[m] || 0, (m) => actM[m] || 0, totContract, totAct) + refRow('① Plan (matrix × rate)', (m) => planM[m] || 0, totExp, totAct, 'The matrix plan priced at the same rate — a reference, not the yardstick')
          : (totContract ? refRow(dollars ? '② Savills revenue $' : '② Contract (titles)', (m) => conM[m] || 0, totContract, totAct, '') : '');
        html += `<div class="cmp-card" style="background:#fff;border:2px solid var(--sav-navy);margin-bottom:12px">
          <div style="display:flex;justify-content:space-between;align-items:center;padding:11px 16px;border-bottom:1px solid rgba(37,39,58,0.1)">
            <div class="pname" style="font-size:14px">Grand total <span class="note-txt">· ${projNames.length} ${byPerson ? 'people' : 'projects'} in view — matches the chart above</span></div>
            <div class="note-txt">${gtSummary}</div>
          </div>
          <div class="cmp-scroll"><table class="dt cmp-table">${cmpHead('All ' + (byPerson ? 'people' : 'projects'))}<tbody>
            <tr style="background:#faf9f7;border-top:2px solid rgba(37,39,58,0.18)"><td class="pname sticky-col" style="font-weight:800">Total${feeRefAll ? ' <span class="vmini" style="font-weight:600">· vs ② revenue</span>' : ''}</td>${gtCells}<td class="num" style="font-weight:800">${fmtH(totExp)}</td><td class="num" style="font-weight:800">${fmtH(totAct)}</td><td class="num ${gtCls}" style="font-weight:800">${varArrow(refTot, totAct)} ${totAct >= refTot ? '+' : ''}${fmtH(totAct - refTot)}</td><td class="num vmini" style="font-weight:700">${refTot ? Math.round(totAct / refTot * 100) + '%' : '—'}</td></tr>
            ${gtRef}
          </tbody></table></div>
        </div>`;
      }
    }
    /* The toolbar holds the search boxes. Rebuilding it on every keystroke
       threw the typist out of the box (focus, caret and the suggestion
       list all went with the old element), so it is kept in place while
       its shape is unchanged and only the parts around it are redrawn. */
    const panel = $('#p-actuals');
    const keepToolbar = !!(cmpParts && panel.querySelector('#cmp-toolbar') && panel.dataset.cmpSig === cmpParts.sig);
    if (keepToolbar) {
      $('#cmp-before').innerHTML = cmpParts.beforeHtml;
      $('#cmp-after').innerHTML = html;
    } else if (cmpParts) {
      panel.innerHTML = `<div id="cmp-before">${cmpParts.beforeHtml}</div><div id="cmp-toolbar">${cmpParts.toolbarHtml}</div><div id="cmp-after">${html}</div>`;
      panel.dataset.cmpSig = cmpParts.sig;
    } else { panel.innerHTML = html; delete panel.dataset.cmpSig; }
    wireImport();
    wireCompareFind(keepToolbar);
    $$('#p-actuals [data-group]').forEach(b => b.onclick = () => { state.varGroup = b.dataset.group; renderActuals(); });
    $$('#p-actuals [data-unit]').forEach(b => b.onclick = () => { state.varUnit = b.dataset.unit; renderActuals(); });
    $$('#p-actuals [data-rate]').forEach(b => b.onclick = () => { state.varRate = b.dataset.rate; renderActuals(); });
    const vsm = $('#var-showmacro'); if (vsm) vsm.onchange = (e) => { state.showMacro = e.target.checked; renderActuals(); };
    $$('#p-actuals [data-goto-tab]').forEach(a => a.onclick = (e) => { e.preventDefault(); e.stopPropagation(); const t = document.querySelector(`#tabs .tab[data-tab="${a.dataset.gotoTab}"]`); if (t) t.click(); });
    const xa = $('#cmp-expand-all'); if (xa) xa.onclick = () => {
      const ds = $$('#p-actuals details.cmp-card');
      const anyClosed = ds.some(d => !d.open);
      ds.forEach(d => { d.open = anyClosed; });
      xa.textContent = anyClosed ? 'Collapse all' : 'Expand all';
    };
  }

  /* Grouped-bar trend chart: ① plan / ② contract / ③ actual per month. The
     ③ Actual bar is itself stacked — billable (yellow, bottom) + macro/
     non-billable (tan) + Time Off (striped tan, top) — so overhead and PTO
     never masquerade as billable actuals in the total bar height. Every
     segment's value is printed INSIDE the segment (when tall enough to hold
     it) rather than floating above the bar. */
  /* Type-to-search with a lock. Typing narrows the comparison live; Enter
     (or picking from the list) locks the best match as a chip, so you can
     lock a project, then type a person and lock that too. × clears a lock. */
  let cmpFindTimer = null, cmpRefocus = null;
  function wireCompareFind(kept) {
    const resolveProject = (q) => { const list = S.distinctProjects(); const lq = q.trim().toLowerCase(); if (!lq) return ''; const fee = (x) => S.projectLabel(x).name.toLowerCase(); return list.find(x => x.toLowerCase() === lq || fee(x) === lq) || list.find(x => x.toLowerCase().includes(lq) || fee(x).includes(lq)) || ''; };
    const resolvePerson = (q) => { const list = S.listPeople().filter(S.inView); const lq = q.trim().toLowerCase(); if (!lq) return ''; const hit = list.find(x => x.name.toLowerCase() === lq) || list.find(x => x.name.toLowerCase().includes(lq)); return hit ? hit.id : ''; };
    const wire = (id, qKey, lockKey, resolve) => {
      const el = $('#' + id); if (!el) return;
      if (el.dataset.wired) return;   // the box survived the render: its handlers are live and its text is the filter
      el.dataset.wired = '1';
      el.oninput = () => { clearTimeout(cmpFindTimer); cmpFindTimer = setTimeout(() => { if (state[qKey] === el.value) return; state[qKey] = el.value; cmpRefocus = { id, pos: el.selectionStart }; renderActuals(); }, 160); };
      el.onkeydown = (e) => {
        // Enter keeps the text as the live filter — a client name keeps every project of that client on screen (it used to lock to the first match)
        if (e.key === 'Enter') { e.preventDefault(); clearTimeout(cmpFindTimer); state[qKey] = el.value; state[lockKey] = ''; cmpRefocus = { id, pos: el.value.length }; renderActuals(); }
        if (e.key === 'Escape') { el.value = ''; state[qKey] = ''; renderActuals(); }
      };
      el.onchange = () => { clearTimeout(cmpFindTimer); state[qKey] = el.value; cmpRefocus = { id, pos: el.value.length }; renderActuals(); };   // a pick from the list is just text too
    };
    wire('var-project-q', 'varProjectQ', 'varProject', resolveProject);
    wire('var-person-q', 'varPersonQ', 'varPerson', resolvePerson);
    $$('#p-actuals [data-unlock]').forEach(b => b.onclick = () => { state[b.dataset.unlock === 'project' ? 'varProject' : 'varPerson'] = ''; renderActuals(); });
    if (cmpRefocus && !kept) { const el = $('#' + cmpRefocus.id); if (el) { el.focus(); try { el.setSelectionRange(cmpRefocus.pos, cmpRefocus.pos); } catch (e) {} } }
    cmpRefocus = null;
  }
  function compareChart(ms, planM, conM, actM, macroM, ptoM, projFilter, dollars, basis) {
    const W = Math.max(560, ms.length * 110), H = 210, padL = 48, padT = 14, padB = 30, padR = 8;
    const max = Math.max(1, ...ms.map(m => Math.max(planM[m] || 0, conM[m] || 0, actM[m] || 0)));
    const y = (v) => padT + (H - padT - padB) * (1 - v / max);
    const gw = (W - padL - padR) / ms.length;
    const tf = (v) => (dollars ? '$' : '') + Math.round(v).toLocaleString();
    // Label INSIDE a segment, centered — only when the segment is tall enough
    // to hold readable text; otherwise it's skipped (never floated elsewhere).
    const segLabel = (xx, bw, yTop, yBot, val, color) => {
      if (!val || (yBot - yTop) < 13) return '';
      return `<text x="${xx + bw / 2}" y="${(yTop + yBot) / 2 + 3}" text-anchor="middle" font-size="7.5" fill="${color}">${tf(val)}</text>`;
    };
    let s = `<defs><pattern id="pto-stripe" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <rect width="6" height="6" fill="#EDE6D6"></rect>
      <line x1="0" y1="0" x2="0" y2="6" stroke="#25273A" stroke-width="2" stroke-opacity="0.3"></line>
    </pattern></defs>`;
    for (let i = 0; i <= 4; i++) { const v = max * i / 4, yy = y(v); s += `<line x1="${padL}" x2="${W - padR}" y1="${yy}" y2="${yy}" stroke="rgba(37,39,58,.08)"></line><text x="${padL - 6}" y="${yy + 3}" text-anchor="end" font-size="9" fill="#79828C">${tf(v)}</text>`; }
    const bw = Math.max(8, Math.min(26, (gw - 26) / 3));
    const names = dollars ? ['① Plan', '② Savills revenue', basis === 'contract' ? '③ Hours at contract rate' : '③ Actual cost'] : ['① Matrix plan', '② Contract', '③ Actual'];
    let totBillable = 0, totMacro = 0, totPto = 0;
    ms.forEach((m, i) => {
      const x0 = padL + i * gw + (gw - 3 * bw - 8) / 2;
      const yBase = H - padB;
      [[planM[m] || 0, '#0E7C7B', '#fff'], [conM[m] || 0, '#9aa3ad', '#25273A']].forEach(([v, c, txt], j) => {
        const xx = x0 + j * (bw + 4), yy = y(v);
        s += `<rect x="${xx}" y="${yy}" width="${bw}" height="${Math.max(0, yBase - yy)}" fill="${c}" stroke="#25273A" stroke-width="0.5"><title>${names[j]} · ${S.ymLabel(m)}: ${tf(v)}${dollars ? '' : ' h'}</title></rect>`;
        s += segLabel(xx, bw, yy, yBase, v, txt);
      });
      // ③ Actual — stacked: billable (bottom) + macro/non-billable (middle) + Time Off (top, striped)
      const pto = Math.max(0, ptoM[m] || 0);
      const macro = Math.max(0, macroM[m] || 0);
      const billable = Math.max(0, (actM[m] || 0) - macro - pto);
      totBillable += billable; totMacro += macro; totPto += pto;
      const xx = x0 + 2 * (bw + 4);
      const yBillTop = y(billable), yMacroTop = y(billable + macro), yPtoTop = y(billable + macro + pto);
      if (billable > 0) { s += `<rect x="${xx}" y="${yBillTop}" width="${bw}" height="${Math.max(0, yBase - yBillTop)}" fill="#FFDF00" stroke="#25273A" stroke-width="1"><title>③ Actual (billable) · ${S.ymLabel(m)}: ${tf(billable)}${dollars ? '' : ' h'}</title></rect>`; s += segLabel(xx, bw, yBillTop, yBase, billable, '#25273A'); }
      if (macro > 0) { s += `<rect x="${xx}" y="${yMacroTop}" width="${bw}" height="${Math.max(0, yBillTop - yMacroTop)}" fill="#E5DCC0" stroke="#25273A" stroke-width="1"><title>③ Actual (macro / non-billable) · ${S.ymLabel(m)}: ${tf(macro)}${dollars ? '' : ' h'}</title></rect>`; s += segLabel(xx, bw, yMacroTop, yBillTop, macro, '#25273A'); }
      if (pto > 0) { s += `<rect x="${xx}" y="${yPtoTop}" width="${bw}" height="${Math.max(0, yMacroTop - yPtoTop)}" fill="url(#pto-stripe)" stroke="#25273A" stroke-width="1"><title>③ Actual (Time Off) · ${S.ymLabel(m)}: ${tf(pto)}${dollars ? '' : ' h'}</title></rect>`; s += segLabel(xx, bw, yPtoTop, yMacroTop, pto, '#25273A'); }
      s += `<text x="${padL + i * gw + gw / 2}" y="${H - 10}" text-anchor="middle" font-size="10" fill="#25273A" font-weight="600">${esc(S.ymLabel(m))}</text>`;
    });
    return `<div style="background:#fff;border:1px solid rgba(37,39,58,0.12);padding:14px 16px;margin-bottom:16px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;flex-wrap:wrap;gap:8px">
        <div style="font-family:var(--font-display);font-weight:700;font-size:12px;color:var(--sav-navy)">${dollars ? 'Dollars' : 'Hours'} by month — ${projFilter ? esc(S.projectLabel(projFilter).name) : 'all projects'}</div>
        <div class="note-txt"><span style="color:#0E7C7B">■</span> ${names[0]}&nbsp;&nbsp;<span style="color:#9aa3ad">■</span> ${names[1]}&nbsp;&nbsp;<span style="color:#e8c400">■</span> ${names[2]} billable&nbsp;&nbsp;<span style="color:#E5DCC0;border:1px solid rgba(37,39,58,0.3)">■</span> ${names[2]} macro&nbsp;&nbsp;<span style="display:inline-block;width:12px;height:12px;vertical-align:-2px;border:1px solid rgba(37,39,58,0.3);background-color:#EDE6D6;background-image:repeating-linear-gradient(45deg, rgba(37,39,58,0.35) 0 3px, transparent 3px 7px)"></span> ${names[2]} Time Off · hover a bar for the number</div>
      </div>
      <div class="note-txt" style="margin-bottom:8px">③ Actual, this window: <b style="color:var(--sav-navy)">${tf(totBillable)}</b> billable + <b style="color:var(--sav-navy)">${tf(totMacro)}</b> macro + <b style="color:var(--sav-navy)">${tf(totPto)}</b> Time Off = <b style="color:var(--sav-navy)">${tf(totBillable + totMacro + totPto)}</b> total</div>
      <svg viewBox="0 0 ${W} ${H}" style="width:100%;display:block">${s}</svg></div>`;
  }

  function varCls(exp, act) { if (!exp && !act) return ''; if (!exp) return 'var-over'; const r = act / exp; if (r > 1.1) return 'var-over'; if (r < 0.85) return 'var-under'; return 'var-ok'; }
  /** Arrow vs the plan: ▲ over allocation, ▼ under, — on plan (±10%). */
  function varArrow(exp, act) { if (!exp && !act) return ''; if (!exp) return '<span class="var-over">▲</span>'; const r = act / exp; if (r > 1.1) return '<span class="var-over">▲</span>'; if (r < 0.85) return '<span class="var-under">▼</span>'; return '<span class="var-ok">●</span>'; }

  function importCard(has, meta) {
    const metaLine = has ? `<div class="meta-line">Loaded <b>${meta.rows}</b> actual rows across <b>${(meta.months || []).length}</b> month(s)${meta.importedAt ? ` · last import ${new Date(meta.importedAt).toLocaleString()}` : ''}. <a href="#" id="clear-actuals">Clear actuals</a></div>` : '';
    return `<div class="import-card">
      <h3>${has ? 'Update actual hours' : 'Load actual hours (Clockify)'}</h3>
      <p>Three ways in — all the same small, pre-aggregated file (hours by <em>user × project × month</em>), never raw time entries or a live API crawl: <strong>① drop a CSV</strong> exported from Clockify by hand, <strong>② pull via API</strong> (a serverless proxy asks Clockify's Reports API for the aggregated summary — one request), or <strong>③ the daily drop</strong> (the first person to open this page each day pulls the same file and saves it to Box, and everyone after takes it on its own). Users match by name, projects by name — anything unmatched is listed so you can fix it at source. Clockify project names that carry a <strong>Salesforce ID</strong> match through it automatically — the most reliable join, immune to renames.</p>
      ${metaLine}
      <div class="drop" id="drop"><div class="big">Drop Clockify CSV here, or click to choose</div><div class="sm">Detailed report → group by User, or Summary report by User + Project. Needs a duration column and (ideally) a date.</div></div>
      <div class="imp-actions" style="margin-top:12px">
        <button class="btn btn-secondary" id="pull-api">⟳ Pull from Clockify (API)</button>
        <button class="btn btn-ghost" id="retake-drop" title="Forget which daily drop this book took and commit today's again — it replaces every month the drop covers. The repair when two browsers show different hours.">↻ Re-take today's drop</button>
        <span class="note-txt" id="pull-note">API pull uses the aggregated summary report for the current window — one small request, never raw entries.</span>
      </div>
    </div>`;
  }

  function reportBlock(rep) {
    if (rep.error) return `<div class="import-card" style="border-color:#e0b4ae"><p style="color:#8f2418;margin:0"><strong>Couldn't read that file.</strong> ${esc(rep.error)}</p></div>`;
    const uu = rep.unmatchedUsers, up = rep.unmatchedProjects;
    const pplSel = (name) => `<select data-map-user="${esc(name)}" style="font-size:11px;max-width:170px"><option value="">map to…</option><option value="__ignore__">Ignore (not delivery)</option><option value="__add__">＋ Add as new person</option>${S.listPeople().map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select>`;
    const projSel = (name) => `<input list="imp-proj-dl" data-map-proj="${esc(name)}" style="font-size:11px;max-width:190px;border:1px dashed rgba(37,39,58,0.3);padding:2px 5px" placeholder="type to map… (or Ignore)">`;
    const umUsers = `<div class="um ${uu.length ? '' : 'empty-ok'}"><h5>${uu.length ? uu.length + ' unmatched people — map once, remembered forever' : 'All people matched ✓'}</h5>${uu.length ? `<ul>${uu.slice(0, 30).map(u => `<li><span style="flex:1;color:var(--sav-navy)">${esc(u.name || '(blank)')}</span><span>${fmtH(u.hours)} h</span>&nbsp;${pplSel(u.name)}</li>`).join('')}</ul>` : '<div class="note-txt">Every Clockify user maps to a roster name.</div>'}</div>`;
    const umProj = `<div class="um ${up.length ? '' : 'empty-ok'}"><h5>${up.length ? up.length + ' unmatched projects — map once, remembered forever' : 'All projects matched ✓'}</h5>${up.length ? `<ul>${up.slice(0, 30).map(u => `<li><span style="flex:1;color:var(--sav-navy)">${esc(u.name || '(blank)')}</span><span>${fmtH(u.hours)} h</span>&nbsp;${projSel(u.name)}</li>`).join('')}</ul>` : '<div class="note-txt">Every Clockify project maps to the matrix.</div>'}</div>`;
    return `<div class="import-card">
      <div class="report" style="border-top:0;padding-top:0">
        <div class="rrow">
          <div class="rstat"><b>${fmtH(rep.totalHours)}</b><span>Total hours</span></div>
          <div class="rstat"><b>${rep.rowCount.toLocaleString()}</b><span>Source rows</span></div>
          <div class="rstat"><b>${(rep.months || []).length}</b><span>Months</span></div>
          ${rep.sfHits ? `<div class="rstat"><b>${rep.sfHits.toLocaleString()}</b><span>Matched via Salesforce ID</span></div>` : ''}
          <div class="rstat"><b>${rep.months && rep.months.length ? esc(S.ymLabel(rep.months[0]) + ' – ' + S.ymLabel(rep.months[rep.months.length - 1])) : '—'}</b><span>Period</span></div>
        </div>
        <div class="unmatched">${umUsers}${umProj}</div>
        <datalist id="imp-proj-dl"><option value="Ignore"></option>${S.listFeeProjects().map(p => `<option value="${esc(p.label)}"></option>`).join('')}${S.INTERNAL_ORDER.map(k => `<option value="${esc(S.INTERNAL_LINES[k].label)}" label="internal line"></option>`).join('')}</datalist>
        ${matchAudit(rep)}
        <div class="imp-actions">
          <button class="btn btn-primary" id="commit-merge">Commit — replace these months</button>
          <button class="btn btn-ghost" id="commit-add">Add to existing</button>
          <button class="btn btn-ghost" id="commit-cancel">Cancel</button>
          <span class="note-txt">Unmatched people are skipped (they carry no capacity). Pick a mapping next to any unmatched name — it re-checks instantly and the mapping is saved for every future import.</span>
        </div>
      </div>
    </div>`;
  }

  /* Full audit: every Clockify project → where its hours landed, with a remap
     select on every row (not just unmatched) — catches WRONG matches, e.g.
     sibling JPMC projects collapsing into one. */
  function matchAudit(rep) {
    if (!rep.matchDetail || !rep.matchDetail.length) return '';
    const viaBadge = (v) => v === 'name' ? '<span class="badge active">exact</span>' : v === 'mapped' ? '<span class="badge active">pinned</span>' : v === 'salesforce' ? '<span class="badge active">SF ID</span>' : v === 'rule' ? '<span class="badge active">internal</span>' : (v === 'unmatched' || v === 'unmapped') ? '<span class="badge" style="color:#8f2418;background:#fbe9e7">unmapped</span>' : `<span class="badge pursuit" title="matched on words alone — confirm it on Mapping">≈ ${esc(v)}</span>`;
    const rows = rep.matchDetail.map(d => `<tr>
      <td>${esc(d.from)}</td><td>${viaBadge(d.via)}</td>
      <td>${esc(d.to)}</td>
      <td class="num">${fmtH(d.hours)}</td>
      <td><input list="imp-proj-dl" data-map-proj="${esc(d.from)}" style="font-size:11px;max-width:190px;border:1px dashed rgba(37,39,58,0.3);padding:2px 5px" placeholder="type to remap…"></td>
    </tr>`).join('');
    return `<details style="margin-bottom:16px"><summary style="cursor:pointer;font-family:var(--font-display);font-weight:700;font-size:12px;color:var(--sav-navy)">Where every Clockify project landed (${rep.matchDetail.length}) — check this if a project's actuals look wrong</summary>
      <table class="dt" style="margin-top:10px"><thead><tr><th>Clockify project</th><th>Match</th><th>→ Fee project / internal line</th><th class="num">Hours</th><th>Fix</th></tr></thead><tbody>${rows}</tbody></table></details>`;
  }

  function wireImport() {
    const drop = $('#drop'), fileInput = $('#clockify-file');
    if (drop) {
      drop.onclick = () => fileInput.click();
      drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
      drop.ondragleave = () => drop.classList.remove('over');
      drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) readClockify(e.dataTransfer.files[0]); };
    }
    if (fileInput) fileInput.onchange = () => { if (fileInput.files[0]) readClockify(fileInput.files[0]); fileInput.value = ''; };
    const ca = $('#clear-actuals'); if (ca) ca.onclick = (e) => { e.preventDefault(); if (confirm('Clear all imported Clockify hours?\n\nBandwidth and profitability lose their actuals until the next import. Project mappings and title pins are kept.')) { S.clearActuals(); state.clockifyReport = null; P.renderSources(); P.renderFreshness(); } };
    const cm = $('#commit-merge'); if (cm) cm.onclick = () => { const r = S.commitClockify(state.clockifyReport, 'replace'); state.clockifyReport = null; state.clockifyRaw = null; P.renderSources(); P.renderFreshness(); toast(`Imported ${r.written} rows${r.skipped ? ` · ${r.skipped} skipped (unmatched)` : ''}.`); };
    const cadd = $('#commit-add'); if (cadd) cadd.onclick = () => { const r = S.commitClockify(state.clockifyReport, 'merge'); state.clockifyReport = null; state.clockifyRaw = null; P.renderSources(); P.renderFreshness(); toast(`Added ${r.written} rows${r.skipped ? ` · ${r.skipped} skipped` : ''}.`); };
    const cc = $('#commit-cancel'); if (cc) cc.onclick = () => { state.clockifyReport = null; state.clockifyRaw = null; P.renderSources(); };
    // mapping selects — save + instantly re-analyze the same file
    const reanalyze = () => { if (state.clockifyRaw) { state.clockifyReport = S.analyzeClockify(state.clockifyRaw, months()[0]); P.renderSources(); } };
    $$('#p-sources [data-map-user]').forEach(sel => sel.onchange = () => {
      if (!sel.value) return;
      if (sel.value === '__add__') { const p = S.addPersonFromClockify({ name: sel.dataset.mapUser }); toast(p ? `${p.name} added to the roster and mapped.` : 'Could not add.', 'ok'); reanalyze(); return; }
      S.setUserMapping(sel.dataset.mapUser, sel.value); toast('Mapping saved — re-checked.'); reanalyze();
    });
    $$('#p-sources [data-map-proj]').forEach(inp => inp.onchange = () => {
      const v = inp.value.trim(); if (!v) return;
      const isIgnore = v.toLowerCase() === 'ignore';
      const hit = isIgnore ? '__ignore__' : mapTargetFor(v);
      if (!hit) { inp.style.borderColor = '#C0392B'; inp.title = 'Pick a fee project or internal line from the list (or type Ignore)'; return; }
      S.setProjectMapping(inp.dataset.mapProj, hit); toast('Mapping saved — re-checked.'); reanalyze();
    });
    const note = $('#pull-note');
    const setNote = (msg, bad) => { if (note) { note.textContent = msg; note.style.color = bad ? '#8f2418' : ''; } };
    { const rt = $('#retake-drop'); if (rt) rt.onclick = async () => { if (!confirm('Re-take today\'s Clockify drop?\n\nEvery month the drop covers is replaced with the drop\'s hours — the same thing the daily take does. Use this when two browsers show different hours.')) return; rt.disabled = true; try { S.resetClockifyDrop(); state.drop = null; await P.takeClockifyDrop(); if (!(S.readDb().meta || {}).clockifyDropTakenAt) toast('No drop in Box to take — pull from the API or drop a CSV instead.'); } catch (e) { toast('Could not re-take the drop: ' + (e.message || e)); } finally { rt.disabled = false; P.renderAll(); } }; }
    const pa = $('#pull-api');
    if (pa) pa.onclick = async () => {
      const ms = months();
      const start = ms[0] + '-01';
      const [ey, em] = ms[ms.length - 1].split('-').map(Number);
      const end = ey + '-' + String(em).padStart(2, '0') + '-' + new Date(Date.UTC(ey, em, 0)).getUTCDate();
      setNote('Pulling summary report…'); pa.disabled = true;
      try {
        const res = await fetch('/api/clockify?start=' + start + '&end=' + end, { headers: await apiHeaders() });
        if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.detail || j.error || ('HTTP ' + res.status)); }
        state.clockifyRaw = await res.text();
        state.clockifyReport = S.analyzeClockify(state.clockifyRaw, ms[0]);
        P.renderSources();
      } catch (e) { setNote('Clockify pull failed: ' + e.message + (String(e.message).includes('configured') || String(e.message).includes('501') ? ' — set CLOCKIFY_API_KEY + CLOCKIFY_WORKSPACE_ID in Vercel.' : ''), true); pa.disabled = false; }
    };
  }

  function readClockify(file) {
    const rd = new FileReader();
    rd.onload = () => {
      const defMonth = months()[0];
      state.clockifyRaw = String(rd.result);
      state.clockifyReport = S.analyzeClockify(state.clockifyRaw, defMonth);
      P.renderSources();
    };
    rd.readAsText(file);
  }

  function toast(msg) {
    let t = document.getElementById('toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--sav-navy);color:#fff;padding:12px 20px;font-family:var(--font-display);font-weight:700;font-size:13px;z-index:300;box-shadow:0 6px 24px rgba(0,0,0,.25)'; document.body.appendChild(t); }
    t.textContent = msg; t.style.opacity = '1'; clearTimeout(t._h); t._h = setTimeout(() => { t.style.transition = 'opacity .4s'; t.style.opacity = '0'; }, 2600);
  }

  // used by the other staffing-*.js files
  Object.assign(P, { renderProjects, renderPeople, contractTag, pLbl, legacySectionHtml, targetDatalist,
    mapTargetFor, wireLegacy, renderActuals, importCard, reportBlock, wireImport, toast });
})();
