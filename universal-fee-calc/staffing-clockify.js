/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — Clockify Reporting
   ------------------------------------------------------------
   Who logs time and who is behind, the status email, and the daily
   Clockify drop.
   ============================================================ */
(function () {
  'use strict';
  const P = window.UFC_StaffPage;
  const { $, $$, apiHeaders, esc, fmtH, months, pullClockifyNames, S, searchBox, state, STORE, toast, wireGoto } = P;


  /* ---------- TIME ENTRY COMPLIANCE — who logs, who's behind ----------
     Works off committed Clockify actuals (person × project × month). A month
     counts as "logged" against capacity (monthHours × cap%); people with
     allocations in a month but no hours are behind. The current month is
     judged by working days elapsed less a one-week grace, and is not judged
     at all until that grace is used up; the previous month is always fully
     due (staff.js currentMonthExpectation). ---------- */
  /* ---------- CLOCKIFY REPORTING (was "Time Entry") ----------
     Rebuilt to answer one question first — who do I need to chase, and by
     how much — instead of opening on a wall of percentages. The month grid
     survives one click away under "Month detail". Same engine
     (staff.js complianceRows) drives this tab AND the Excel export, so the
     two can never disagree. */
  /** Lateness rows (from the API pull) folded per person over a month window. */
  function latenessByPerson(ms, lateRowsAll) {
    const lateRows = (lateRowsAll || S.getLateness().rows).filter(r => ms.includes(r.ym));
    const latePP = {};
    lateRows.forEach(r => {
      const person = S.listPeople().find(p => S.namesMatch(p.name, r.user));
      if (state.group && !(person && S.inView(person))) return;   // team lag is the viewed group's lag
      const pid = person ? person.id : 'x:' + r.user;
      const a = latePP[pid] || (latePP[pid] = { name: person ? person.name : r.user, entries: 0, lagW: 0, maxLag: 0, w3: 0, w7: 0 });
      a.entries += r.entries; a.lagW += r.avgLag * r.entries; a.maxLag = Math.max(a.maxLag, r.maxLag);
      a.w3 += r.pctWithin3 * r.entries / 100; a.w7 += r.pctWithin7 * r.entries / 100;
    });
    const lagOf = (pid) => { const a = latePP[pid]; return a && a.entries ? a.lagW / a.entries : null; };
    const teamLag = (() => { const as = Object.values(latePP); const e = as.reduce((s, a) => s + a.entries, 0); return e ? as.reduce((s, a) => s + a.lagW, 0) / e : null; })();
    return { latePP, lagOf, teamLag };
  }
  /** One sentence on why a person is on the chase list — the shortest path
      from the tab (or the email) to fixed data. Empty months first, OLDEST
      first: a whole September with nothing in it matters more than an October
      six working days old, so the current month is named last, as "so far". */
  function chaseReasonFor(r, ctx) {
    const { ms, nowYm, expect, lagOf } = ctx;
    const lastTime = () => S.lastTimeEntered(r, ms).replace(/^./, c => c.toUpperCase());
    const lag = lagOf(r.person.id);
    const expMs = ms.filter(m => r.byMonth[m] && r.byMonth[m] !== 'leave' && !r.byMonth[m].early && !r.byMonth[m].joinMonth);
    const zeroMs = expMs.filter(m => r.byMonth[m].h === 0);
    const zeroPast = zeroMs.filter(m => m !== nowYm), zeroNow = zeroMs.includes(nowYm);
    if (zeroPast.length) {
      const whole = zeroPast.length === 1 ? 'the whole month' : 'whole months';
      return `Nothing logged for ${zeroPast.map(m => S.ymLabel(m)).join(', ')} — ${whole}, ${fmtH(zeroPast.reduce((s, m) => s + r.byMonth[m].capM, 0))} h, missing outright` +
        (zeroNow ? `, and nothing yet for ${S.ymLabel(nowYm)}` : '') + '. ' + lastTime() + '.';
    }
    if (zeroNow) return `Nothing logged yet for ${S.ymLabel(nowYm)} — working day ${expect.elapsed} of ${expect.total}, ${fmtH(r.byMonth[nowYm].capM)} h expected by now. ` + lastTime() + '.';
    const under = expMs.filter(m => r.byMonth[m].pct < 0.8).length;
    if (r.compliance < 0.5 && r.expectedMonths >= 3) return `Under target ${under} of ${expMs.length} months — their projects read as under-served in Compare even if the work happened.`;
    const recent = expMs.slice(-3);
    if (recent.length === 3 && recent.every(m => r.byMonth[m].pct < 0.8)) return `Slipping — 3 months in a row under target.`;
    if (lag != null && lag > 7) return `Logs late rather than not at all — ${lag.toFixed(1)}-day average lag.`;
    return `${fmtH(r.behindHrs)} h short of their own bar across the window.`;
  }

  function renderCompliance() {
    const late = S.getLateness();
    const topBar = `<div class="toolbar">
      <span class="note-txt">${late.at ? 'Entry lateness pulled ' + new Date(late.at).toLocaleString() + ' — refresh it in <a href="#" data-goto-tab="sources" style="font-weight:700">Data Sources</a>.' : 'Lag numbers are empty until entry lateness is pulled — <a href="#" data-goto-tab="sources" style="font-weight:700">pull it in Data Sources →</a>'}</span>
      <span class="grow"></span>
      <button class="btn btn-secondary" id="email-clockify" title="Compose the Clockify status email (Excel attached) and the personal nudges — you see each one and press Send yourself">✉ Email Clockify status…</button>
      <button class="btn btn-primary" id="export-timeentry" title="Download this report as Excel — same month grid, same colour coding, plus per-person detail and the not-tracked list">⭳ Export Clockify Reporting</button>
    </div>`;
    if (!S.hasActuals()) { $('#p-compliance').innerHTML = topBar + '<div class="empty">No Clockify actuals loaded — <a href="#" data-goto-tab="sources" style="font-weight:700">load them in Data Sources →</a>. This report is computed from logged hours by month.</div>'; wireLateness(); wireGoto('#p-compliance'); return; }
    const comp = S.complianceRows(months(), { clockifyUsers: state.clockifyUsers || [] });
    const ms = comp.months, rows = comp.rows, untracked = comp.untracked;
    const nowYm = comp.nowYm, prorata = comp.prorata, expect = comp.expect || { early: false, elapsed: 0, total: 0, grace: 5 };
    const dueLbl = expect.early
      ? `${S.ymLabel(nowYm)} not yet due · counts from working day ${expect.grace + 1}`
      : `${S.ymLabel(nowYm)} to date · working day ${expect.elapsed} of ${expect.total}, less a ${expect.grace}-day grace`;
    if (!ms.length) { $('#p-compliance').innerHTML = topBar + '<div class="empty">Window is entirely in the future — step back to see logged months.</div>'; wireLateness(); wireGoto('#p-compliance'); return; }

    // ---- lateness join + chase reasons: shared with the email composer ----
    const { latePP, lagOf, teamLag } = latenessByPerson(ms, late.rows);
    const totMissing = rows.reduce((s, r) => s + r.behindHrs, 0);
    const behindRows = rows.filter(S.isBehind);   // engine sorts behind-desc already; behind = more than a month of their own hours missing
    let nowH = 0, nowEff = 0;
    // capM is ALREADY pro-rated for the current month by the engine — don't re-apply.
    rows.forEach(r => { const c = r.byMonth[nowYm]; if (c && c !== 'leave' && !c.early && !c.joinMonth) { nowH += c.h; nowEff += c.capM; } });
    const nowPct = nowEff ? Math.round(nowH / nowEff * 100) : null;
    const reasonFor = (r) => chaseReasonFor(r, { ms, nowYm, expect, lagOf });
    const chaseTop = behindRows.slice(0, 4);
    const chaseSum = chaseTop.reduce((s, r) => s + r.behindHrs, 0);
    const chaseHtml = chaseTop.length ? `
      <div class="chase"><b>Chase ${chaseTop.length === 1 ? 'this person' : 'these ' + ['', '', 'two', 'three', 'four'][chaseTop.length] + ' first'}</b> — ${chaseTop.length === 1 ? 'they account' : 'together they account'} for <b>${fmtH(chaseSum)} h</b> of the ${fmtH(totMissing)} h missing.</div>
      <table class="dt" style="margin-bottom:18px"><thead><tr><th>Person</th><th class="num">Missing</th><th>Why it matters</th></tr></thead><tbody>
        ${chaseTop.map(r => `<tr>
          <td class="pname">${esc(r.person.name)}${personTags(r)}<div class="vmini">${esc(r.person.title || '')}</div></td>
          <td class="num" style="color:#8f2418;font-weight:800">${fmtH(r.behindHrs)} h</td>
          <td style="font-size:12.5px">${esc(reasonFor(r))}</td>
        </tr>`).join('')}
      </tbody></table>` : `<div class="note-txt" style="margin:0 0 14px;padding:8px 12px;background:#e7f0ee;border-left:3px solid var(--sav-teal)">✓ Nobody is meaningfully behind their own bar this window.</div>`;

    // ---- shared bits ----
    const q2 = (state.compSearch || '').toLowerCase();
    const matches = (r) => !q2 || (r.person.name + ' ' + (r.person.title || '')).toLowerCase().includes(q2);
    const view = state.compView || 'summary';
    const segBar = `<div class="toolbar" style="margin-bottom:10px">
      <div class="seg-view"><button id="cv-summary" class="${view === 'summary' ? 'on' : ''}" type="button">Summary</button><button id="cv-grid" class="${view === 'grid' ? 'on' : ''}" type="button">Month detail</button></div>
      <input type="search" id="comp-search" placeholder="Filter person or title…" value="${esc(state.compSearch || '')}">
      <span class="grow"></span>
      <span class="note-txt">${view === 'summary' ? 'Grouped by who needs attention · sparkline = the window month by month' : 'Every month as a % of that person’s own bar — click any column header to re-sort'}</span>
    </div>`;

    let bodyHtml = '';
    if (view === 'summary') {
      // ---- SUMMARY: grouped rows + sparklines, worst first ----
      const spark = (r) => '<span class="spark">' + ms.map(m => {
        const c = r.byMonth[m];
        if (c === 'leave') return '<i class="lv" style="height:20px" title="On leave"></i>';
        if (!c) return '<i class="na" style="height:4px" title="Not here yet / not expected"></i>';
        if (c.joinMonth) return `<i class="na" style="height:6px" title="${esc(S.ymLabel(m))}: joined this month — partial month, not scored${c.h ? ' · ' + fmtH(c.h) + ' h logged' : ''}"></i>`;
        if (c.early) return `<i class="na" style="height:6px" title="${esc(S.ymLabel(m))}: not yet due${c.h ? ' · ' + fmtH(c.h) + ' h logged so far' : ''}"></i>`;
        if (c.pct === 0) return `<i class="zero" style="height:3px" title="${esc(S.ymLabel(m))}: nothing logged"></i>`;
        const h = Math.max(3, Math.round(Math.min(c.pct, 1.25) / 1.25 * 20));
        return `<i${c.pct < 0.8 ? ' class="low"' : ''} style="height:${h}px" title="${esc(S.ymLabel(m))}: ${Math.round(c.pct * 100)}%"></i>`;
      }).join('') + '</span>';
      const TONE = { bad: '#8f2418', warn: '#8a6d00', ok: '#0E7C7B', mute: 'var(--sav-steel)', leave: '#6b3fa0' };
      const trendWord = (r) => { const n = S.complianceNote(r, comp); return [n.text, TONE[n.tone] || TONE.mute]; };
      const rowHtml = (r) => {
        const [word, col] = trendWord(r);
        const lag = lagOf(r.person.id);
        return `<tr>
          <td class="pname">${esc(r.person.name)}${personTags(r)}<div class="vmini">${esc(r.person.title || '')}</div></td>
          <td>${spark(r)} <span style="font-size:11.5px;color:${col}">${esc(word)}</span></td>
          <td class="num">${fmtH(r.totLogged)}</td>
          <td class="num">${fmtH(r.totCap)}</td>
          <td class="num" ${S.isBehind(r) ? 'style="color:#8f2418;font-weight:800"' : ''}>${r.behindHrs > 1 ? fmtH(r.behindHrs) : '—'}</td>
          <td class="num">${lag != null ? lag.toFixed(1) + ' d' : '—'}</td>
        </tr>`;
      };
      const measured = rows.filter(r => r.totCap > 0);
      const notMeasured = rows.filter(r => r.totCap <= 0);
      const gBehind = measured.filter(r => S.isBehind(r) && matches(r));
      const gOk = measured.filter(r => !S.isBehind(r) && matches(r)).sort((a, b) => a.person.name.localeCompare(b.person.name));
      const gNot = notMeasured.filter(matches);
      const unShown = untracked.filter(u => !q2 || u.person.name.toLowerCase().includes(q2));
      const grp = (label, note, n) => `<tr class="grouprow"><td colspan="6">${label} · ${n} ${n === 1 ? 'person' : 'people'} <span style="font-weight:400;color:var(--sav-steel)">— ${note}</span></td></tr>`;
      let sBody = '';
      if (gBehind.length) sBody += grp('Behind', 'more than a month of their own hours missing', gBehind.length) + gBehind.map(rowHtml).join('');
      if (gOk.length) sBody += grp('On target', 'nothing to do', gOk.length) + gOk.map(rowHtml).join('');
      /* Not measured: each row has an × to take the person off the list —
         they left the firm, or they are a second record for someone already
         here ("Kyri" beside "Kyri Yerou"). A likely twin is named on the row. */
      const canTidy = P.viewMode === 'lead';   // the full module only — a revenue leader's team view reads this list, it does not edit the roster
      const nmX = (id) => !canTidy ? '' : `<button type="button" class="nm-x" data-nm-x="${esc(id)}" title="Take off this list — they left, or this is a duplicate">×</button>`;
      const twinNote = (id) => { if (!canTidy) return ''; const d = S.likelyDuplicates(id)[0]; return d ? ` · <span style="color:#8a6d00">looks like <b>${esc(d.name)}</b></span> — <a href="#" data-nm-x="${esc(id)}">same person? merge</a>` : ''; };
      const nmRow = (r) => rowHtml(r).replace('<td class="pname">', '<td class="pname">' + nmX(r.person.id));
      if (gNot.length + unShown.length) sBody += grp('Not measured', 'on leave all window, or no hours can arrive for them', gNot.length + unShown.length)
        + gNot.map(nmRow).join('')
        + unShown.map(u => `<tr><td class="pname">${nmX(u.person.id)}${esc(u.person.name)}<div class="vmini">${esc(u.person.title || '')}</div></td><td colspan="5" style="color:var(--sav-steel);font-size:12px">${esc(u.reason)} — <a href="#" data-goto-tab="mapping">fix in Mapping →</a>${twinNote(u.person.id)}</td></tr>`).join('');
      const leftN = (comp.left || []).filter(p => !q2 || p.name.toLowerCase().includes(q2)).length;
      if (leftN) sBody += `<tr><td colspan="6" style="font-size:12px;color:var(--sav-steel);padding:8px 0">${leftN} ${leftN === 1 ? 'person' : 'people'} marked as left the firm ${leftN === 1 ? 'is' : 'are'} not listed — <a href="#" data-goto-tab="mapping">see or undo in Mapping →</a></td></tr>`;
      const ph = (comp.placeholders || []).filter(p => !q2 || p.name.toLowerCase().includes(q2));
      if (ph.length) sBody += `<tr><td colspan="6" style="font-size:12px;color:var(--sav-steel);padding:8px 0">${ph.length} open ${ph.length === 1 ? 'role, placeholder or group is' : 'roles, placeholders and groups are'} not listed — they are unstaffed need or whole groups on projects, not people to chase: ${ph.map(p => `${esc(p.name)}${canTidy ? ` <a href="#" data-nm-person="${esc(p.id)}" title="This is a real person — list them again">↺</a>` : ''}`).join(' · ')}</td></tr>`;
      bodyHtml = `<div class="hm-wrap"><table class="dt"><thead><tr>
          <th style="width:24%">Person</th><th>Trend · ${ms.length} month${ms.length === 1 ? '' : 's'}</th>
          <th class="num">Logged</th><th class="num">Their bar</th><th class="num">Missing</th><th class="num">Avg lag</th>
        </tr></thead><tbody>${sBody || `<tr><td colspan="6"><div class="empty" style="border:0">Nobody matches the filter.</div></td></tr>`}</tbody></table></div>
        <div class="legend"><span>Bar height = % of their own bar that month</span><span><span class="sw" style="background:#0E7C7B"></span>≥80%</span><span><span class="sw" style="background:#e8b563"></span>under 80%</span><span><span class="sw" style="background:#e4453a"></span>zero</span><span><span class="sw" style="background:#b9a3d8"></span>🌴 leave</span><span><span class="sw" style="background:rgba(37,39,58,0.12)"></span>not here yet</span><span>"Their bar" = ${S.monthHours()} h × capacity % — part-timers are never judged against the full-time number, and months before someone's first logged hour aren't expected of them.</span></div>`;
    } else {
      // ---- MONTH DETAIL: the original grid — searchable, sortable ----
      const cellFor = (c) => {
        if (c === 'leave') return '<td title="On leave of absence — no hours expected"><span class="cell" style="background:#efe6f7;color:#6b3fa0">🌴</span></td>';
        if (!c) return '<td><span class="cell u0">·</span></td>';
        if (c.joinMonth) return `<td title="Joined this month — a partial month, shown but not scored${c.h ? '; ' + fmtH(c.h) + ' h logged' : ''}"><span class="cell u0">${c.h ? fmtH(c.h) + 'h' : 'joined'}</span></td>`;
        if (c.early) return `<td title="Not yet due — the month counts from working day ${expect.grace + 1}${c.h ? '; ' + fmtH(c.h) + ' h logged so far' : ''}"><span class="cell u0">${c.h ? fmtH(c.h) + 'h' : 'soon'}</span></td>`;
        const p = Math.round(c.pct * 100);
        const cls = p >= 100 ? 'u2' : p >= 80 ? 'u1' : p > 0 ? 'u3' : 'u5';
        return `<td title="${fmtH(c.h)} / ${fmtH(c.capM)} h"><span class="cell ${cls}" style="${p === 0 ? 'color:#fff' : ''}">${p}%</span></td>`;
      };
      const sort = state.compSort || { key: 'behind', dir: -1 };
      let shown = rows.filter(matches);
      const sortVal = (r) => {
        if (sort.key === 'name') return r.person.name.toLowerCase();
        if (sort.key === 'behind') return r.behindHrs;
        if (sort.key === 'target') return r.compliance;
        if (sort.key.startsWith('ym:')) { const c = r.byMonth[sort.key.slice(3)]; return c && c !== 'leave' ? c.pct : -1; }
        return 0;
      };
      shown.sort((a, b) => { const va = sortVal(a), vb = sortVal(b); return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * sort.dir; });
      let body = '';
      shown.forEach(r => {
        body += `<tr><td class="who"><div class="who-name" style="cursor:default">${esc(r.person.name)}${personTags(r)}</div><div class="who-meta">${esc(r.person.title || '')}</div></td>`;
        ms.forEach(ym => body += cellFor(r.byMonth[ym]));
        body += `<td class="pk ${S.isBehind(r) ? 'over' : ''}">${r.behindHrs > 1 ? fmtH(r.behindHrs) + 'h' : '—'}</td>`;
        body += `<td class="pk ${r.compliance < 0.5 ? 'over' : ''}">${Math.round(r.compliance * 100)}%</td></tr>`;
      });
      const arrow = (key) => sort.key === key ? (sort.dir > 0 ? ' ▲' : ' ▼') : '';
      const sortTh = (key, label, extra) => `<th ${extra || ''} data-csort="${key}" style="cursor:pointer" title="Click to sort">${label}${arrow(key)}</th>`;
      bodyHtml = `${untracked.length ? `<div class="note-txt" style="margin:0 0 10px;padding:8px 12px;background:#f4f2ef;border-left:3px solid #b0b5bc"><b>${untracked.length} ${untracked.length === 1 ? 'person is' : 'people are'} not tracked here</b> — no hours can arrive for them, so a 0% row would be meaningless: ${untracked.slice(0, 8).map(u => `${esc(u.person.name)} <span class="vmini">(${esc(u.reason)})</span>`).join(' · ')}${untracked.length > 8 ? ` · +${untracked.length - 8} more` : ''}. <a href="#" data-goto-tab="mapping">Map them in Mapping →</a></div>` : ''}
        <div class="hm-wrap"><table class="hm"><thead><tr>${sortTh('name', 'Person', 'class="who"')}${ms.map(m => sortTh('ym:' + m, esc(S.ymLabel(m)) + (m === nowYm ? '<div class="vmini" style="text-transform:none">' + (expect.early ? 'not yet due' : 'to date') + '</div>' : ''))).join('')}${sortTh('behind', 'Behind', 'class="pk"')}${sortTh('target', 'Months on target', 'class="pk"')}</tr></thead><tbody>${body || `<tr><td colspan="${ms.length + 3}"><div class="empty" style="border:0">Nobody matches the filter.</div></td></tr>`}</tbody></table></div>
        <div class="legend"><span><span class="sw" style="background:#cfe6e4"></span>≥100%</span><span><span class="sw" style="background:#eef4f4"></span>80–99% on target</span><span><span class="sw" style="background:#fce7c2"></span>1–79% behind</span><span><span class="sw" style="background:#e4453a"></span>0% nothing logged</span><span><span class="sw" style="background:#efe6f7"></span>🌴 on leave — not expected</span><span>· = not allocated / not here yet</span><span>Months before someone's first-ever logged hour aren't expected of them ("joined" tag)</span></div>`;
    }

    $('#p-compliance').innerHTML = topBar + `
      <div class="kpi-strip">
        <div class="kpi-card ${totMissing > 40 ? 'warn' : 'accent'}"><div class="k-num">${fmtH(totMissing)} h</div><div class="k-lbl">Hours missing · this window · vs each person's own bar</div></div>
        <div class="kpi-card ${behindRows.length ? 'warn' : ''}"><div class="k-num">${behindRows.length}<span style="font-size:14px;font-weight:400;color:var(--sav-steel)"> of ${rows.length}</span></div><div class="k-lbl">People behind (&gt;1 month of their own hours missing)</div></div>
        <div class="kpi-card ${nowPct != null && nowPct < 80 ? 'warn' : ''}"><div class="k-num">${nowPct != null ? nowPct + '%' : '—'}</div><div class="k-lbl">${expect.early ? esc(dueLbl) : 'Logged for ' + esc(dueLbl)}</div></div>
        <div class="kpi-card"><div class="k-num">${teamLag != null ? teamLag.toFixed(1) + ' d' : '—'}</div><div class="k-lbl">Avg days to log an entry${teamLag == null ? ' · pull lateness in Data Sources' : ''}</div></div>
      </div>
      ${chaseHtml}
      ${segBar}
      ${bodyHtml}`;

    const cvS = $('#cv-summary'), cvG = $('#cv-grid');
    if (cvS) cvS.onclick = () => { state.compView = 'summary'; renderCompliance(); };
    if (cvG) cvG.onclick = () => { state.compView = 'grid'; renderCompliance(); };
    const cs = $('#comp-search');
    if (cs) cs.oninput = searchBox('#comp-search', v => { state.compSearch = v; renderCompliance(); });
    $$('#p-compliance [data-csort]').forEach(th => th.onclick = () => {
      const k = th.dataset.csort;
      const cur = state.compSort || { key: 'behind', dir: -1 };
      // First click always lands on the "needs attention" end: most hours
      // behind, LOWEST months-on-target / month %, names A→Z. Click again to flip.
      const firstDir = (k === 'behind') ? -1 : 1;
      state.compSort = { key: k, dir: cur.key === k ? -cur.dir : firstDir };
      renderCompliance();
    });
    wireGoto('#p-compliance');
    wireLateness();
    wireNotMeasured();
    const em = $('#email-clockify'); if (em) em.onclick = () => openMailModal();
  }

  /* The × on a Not measured row opens a strip under it with the two honest
     reasons to take someone off: they left (a month, undoable in Mapping),
     or they are the same person as another record (merge — hours,
     allocations and the Clockify mapping move onto one record, which keeps
     the fuller name). Both save to the shared staffing file, so the row is
     gone for every admin, not only in this browser. */
  function wireNotMeasured() {
    $$('#p-compliance [data-nm-person]').forEach(a => a.onclick = (e) => {
      e.preventDefault();
      const p = S.setPersonPlaceholder(a.dataset.nmPerson, false);
      toast(`${(p && p.name) || 'They'} will be listed as a person again.`, 'ok');
      renderCompliance();
    });
    const closePanels = () => $$('#p-compliance tr.nm-panel').forEach(x => x.parentNode.removeChild(x));
    $$('#p-compliance [data-nm-x]').forEach(b => b.onclick = (e) => {
      e.preventDefault();
      const pid = b.dataset.nmX, person = S.getPerson(pid);
      const tr = b.closest('tr'); if (!person || !tr) return;
      const open = tr.nextElementSibling;
      const wasOpen = !!(open && open.classList.contains('nm-panel'));
      closePanels();
      if (wasOpen) return;
      const db = S.readDb();
      let lastYm = null;
      Object.keys(db.actuals || {}).forEach(k => { const [id, , ym] = k.split('|'); if (id === pid && (!lastYm || ym > lastYm)) lastYm = ym; });
      const defLeft = person.leftYm || lastYm || S.ymAdd(S.currentYM(), -1);
      const twins = S.likelyDuplicates(pid), twinIds = new Set(twins.map(t => t.id));
      const others = S.listPeople().filter(p => p.id !== pid && !twinIds.has(p.id) && !S.isPlaceholderPerson(p));
      const opt = (p) => `<option value="${esc(p.id)}">${esc(p.name)}${p.title ? ' — ' + esc(p.title) : ''}</option>`;
      const sel = `<select data-nm-into style="max-width:260px"><option value="">Pick who…</option>${twins.length ? `<optgroup label="Looks like">${twins.map(opt).join('')}</optgroup><optgroup label="Everyone else">` : ''}${others.map(opt).join('')}${twins.length ? '</optgroup>' : ''}</select>`;
      const panel = document.createElement('tr');
      panel.className = 'nm-panel';
      panel.innerHTML = `<td colspan="6" style="background:#f7f5f1;padding:10px 12px;border-left:3px solid var(--sav-teal)">
        <div style="font-size:12.5px;margin-bottom:8px">Take <b>${esc(person.name)}</b> off this list because…</div>
        <div style="display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center;font-size:12.5px">
          <span>they left the firm — last month <input type="month" data-nm-leftym value="${esc(defLeft)}" style="font:inherit;font-size:12px"> <button type="button" class="btn btn-secondary" data-nm-left>Mark as left</button></span>
          <span>or they are the same person as ${sel} <button type="button" class="btn btn-secondary" data-nm-merge ${twins.length ? '' : 'disabled'}>Merge</button></span>
          <span>or it is not a person — <button type="button" class="btn btn-secondary" data-nm-open>Open role / placeholder</button></span>
          <a href="#" data-nm-cancel>Cancel</a>
        </div>
        <div class="vmini" style="margin-top:6px">Marking as left also takes them off the chase list and the nudges; undo it in Mapping. Merging moves their hours, allocations and Clockify mapping onto one record, keeps the fuller name, and cannot be undone.</div>
      </td>`;
      tr.after(panel);
      const into = panel.querySelector('[data-nm-into]'), mergeBtn = panel.querySelector('[data-nm-merge]');
      if (twins.length) into.value = twins[0].id;
      into.onchange = () => { mergeBtn.disabled = !into.value; };
      panel.querySelector('[data-nm-cancel]').onclick = (ev) => { ev.preventDefault(); closePanels(); };
      panel.querySelector('[data-nm-open]').onclick = () => {
        S.setPersonPlaceholder(pid, true);
        toast(`${person.name} is an open role — off this list and the nudges; its allocations still show as need.`, 'ok');
        renderCompliance();
      };
      panel.querySelector('[data-nm-left]').onclick = () => {
        const ym = panel.querySelector('[data-nm-leftym]').value;
        if (!/^\d{4}-\d{2}$/.test(ym)) { toast('Pick the last month they were here.'); return; }
        S.setPersonLeft(pid, ym);
        toast(`${person.name} marked as left in ${S.ymLabel(ym)} — off this list, the chase list and the nudges. Undo it in Mapping.`, 'ok');
        renderCompliance();
      };
      mergeBtn.onclick = () => {
        if (!into.value) return;
        const r = S.mergeDuplicate(pid, into.value);
        if (!r) { toast('Could not merge those two.'); return; }
        toast(`Merged — ${r.dropped} is now ${r.kept}${r.hours ? ` (${Math.round(r.hours)} h moved)` : ''}.`, 'ok');
        renderCompliance();
      };
    });
  }

  /* ---------- EMAIL CLOCKIFY STATUS · composed here, sent by hand ----------
     One modal, two tabs. "Status digest" is one email to the admins (or
     whoever is typed into To) with the whole table in the body and the
     Clockify Reporting workbook attached. "Nudges" is one short email per
     person who is behind, to the address Clockify holds for them. Every
     message is previewed exactly as it will land; nothing goes until Send is
     pressed, and then it goes through the same outbox as every other notice. */
  const MAIL = { tab: 'digest', to: '', cc: '', subject: '', attach: true, picked: {}, emails: {}, emailSrc: {}, preview: null, from: '', until: '', snap: null, edits: {}, deadline: '' };
  /* The nudge deadline: a full date and time chosen on the screen, defaulting
     to the coming Friday at 5 pm. Written into the email in words
     ("Friday, October 31, 2026 at 5:00 PM EDT") and into the subject short. */
  function defaultDeadline() {
    const d = new Date(); d.setSeconds(0, 0);
    const dow = d.getDay(); let add = (5 - dow + 7) % 7;
    if (add === 0 && d.getHours() >= 17) add = 7;
    d.setDate(d.getDate() + add); d.setHours(17, 0, 0, 0);
    return d;
  }
  const toLocalInput = (d) => { const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()); };
  function deadlineDate() { const d = MAIL.deadline ? new Date(MAIL.deadline) : null; return (d && !isNaN(d)) ? d : defaultDeadline(); }
  function deadlineLabel(d) { try { return new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(d); } catch (e) { return d.toLocaleString(); } }
  function deadlineShort(d) { try { return new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(d); } catch (e) { return d.toLocaleDateString(); } }
  /* edits: hand changes to a generated email, keyed 'digest' or a person id →
     { subject, html }. The preview is the editor: whatever it shows is what
     goes. A range change throws edits away (the numbers underneath moved). */
  const htmlToText = (h) => String(h || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<\/(p|div|tr|h\d|li)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\n{3,}/g, '\n\n').trim();
  function mailFor(key, generated) {
    const e = MAIL.edits[key];
    if (!e) return { subject: generated.subject, html: generated.html, text: generated.text, edited: false };
    const html = e.html != null ? e.html : generated.html;
    return { subject: e.subject || generated.subject, html, text: htmlToText(html), edited: true };
  }
  function wireEditor(key, generated) {
    const ed = $('#mm-editor'); if (!ed) return;
    ed.oninput = () => { MAIL.edits[key] = Object.assign({}, MAIL.edits[key], { html: ed.innerHTML }); const r = $('#mm-reset'); if (r) r.style.display = ''; const l = $('#mm-edited'); if (l) l.textContent = 'edited'; };
    const r = $('#mm-reset'); if (r) r.onclick = (e) => { e.preventDefault(); delete MAIL.edits[key]; if (key !== 'digest') MAIL.subject = ''; renderMailModal(); };
    const sub = $('#mm-subject'); if (sub) sub.oninput = (e) => { MAIL.edits[key] = Object.assign({}, MAIL.edits[key], { subject: e.target.value }); if (key === 'digest') MAIL.subject = e.target.value; };
  }
  const editorHtml = (lbl, m) => `<div class="mm-preview-lbl">${lbl} · <span id="mm-edited">${m.edited ? 'edited' : 'exactly what lands in the inbox'}</span> · click into the email to change the wording <a href="#" id="mm-reset" style="${m.edited ? '' : 'display:none'}">Reset to generated</a></div>
        <div class="mm-preview" id="mm-editor" contenteditable="true" spellcheck="true">${m.html}</div>`;
  /** Months the email can cover: everything with hours, up to the current month. */
  function mailMonthChoices() {
    const db = S.readDb(); const now = S.currentYM();
    const set = new Set((db.meta && db.meta.clockifyMonths) || []);
    Object.keys(db.actuals || {}).forEach(k => set.add(k.split('|')[2]));
    return [...set].filter(m => /^\d{4}-\d{2}$/.test(m) && m <= now).sort();
  }
  /** The email's own numbers for the chosen range — not the tab's window. */
  function mailRange() {
    const all = mailMonthChoices(); if (!all.length) return [];
    const from = MAIL.from && all.includes(MAIL.from) ? MAIL.from : all[Math.max(0, all.length - 3)];
    const until = MAIL.until && all.includes(MAIL.until) ? MAIL.until : all[all.length - 1];
    MAIL.from = from <= until ? from : until; MAIL.until = until;
    return all.filter(m => m >= MAIL.from && m <= MAIL.until);
  }
  function mailSnap() {
    const ms = mailRange(); if (!ms.length) return null;
    const comp = S.complianceRows(ms, { clockifyUsers: state.clockifyUsers || [] });
    const nowYm = comp.nowYm, expect = comp.expect || { early: false, elapsed: 0, total: 0, grace: 5 };
    const dueLbl = expect.early ? `${S.ymLabel(nowYm)} not yet due · counts from working day ${expect.grace + 1}` : `${S.ymLabel(nowYm)} to date · working day ${expect.elapsed} of ${expect.total}, less a ${expect.grace}-day grace`;
    const { lagOf, teamLag } = latenessByPerson(comp.months);
    const reasonFor = (r) => chaseReasonFor(r, { ms: comp.months, nowYm, expect, lagOf });
    return { comp, ms: comp.months, rows: comp.rows, untracked: comp.untracked, nowYm, dueLbl, teamLag, expect, lagOf, reasonFor, pulledAt: (S.readDb().meta || {}).clockifyImportedAt || null };
  }
  /* The address for a nudge: the Clockify user pinned to this person, then a
     Clockify user with the same name, then the roster, then the firm's
     first-initial+surname pattern as a GUESS the sender should check. */
  function emailForPerson(p) {
    const users = state.clockifyUsers || [];
    const maps = (S.getMappings().users) || {};
    const nk = (n) => String(n || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const pinned = users.find(u => maps[nk(u.name)] === p.id && u.email);
    const hit = pinned || users.find(u => S.namesMatch(p.name, u.name) && u.email);
    if (hit) { MAIL.emailSrc[p.id] = 'clockify'; return String(hit.email).toLowerCase(); }
    const r = S.personEmail(p); MAIL.emailSrc[p.id] = r.source; return r.email;
  }
  /* Who the Clockify status digest goes to unless someone types otherwise —
     set by Sarah, 2026-12-03. The field stays editable; nothing sends until Send. */
  const DIGEST_TO = ['eglatt@savills.us', 'esobel@savills.us', 'jsantoro@savills.us', 'mglatt@savills.us', 'sabdin@savills.us'];
  async function openMailModal() {
    if (!mailSnap()) { toast('No Clockify hours loaded yet — pull them in Data Sources first.'); return; }
    const ov = $('#mail-modal'); ov.classList.add('open');
    _year = null;
    MAIL.tab = 'digest';
    MAIL.to = MAIL.to || DIGEST_TO.join('; ');
    // Cc the book watchers who are not already in To, so nobody gets it twice
    const inTo = new Set(splitAddrs(MAIL.to).map(a => a.toLowerCase()));
    MAIL.cc = MAIL.cc || (STORE.bookWatcherEmails ? STORE.bookWatcherEmails().filter(a => !inTo.has(String(a).toLowerCase())).join('; ') : '');
    renderMailModal();
    if (!(state.clockifyUsers || []).length) { try { await pullClockifyNames(); } catch (e) {} renderMailModal(); }
  }
  function closeMailModal() { $('#mail-modal').classList.remove('open'); }
  /* The year behind a nudge: the last twelve months, whatever range the
     screen shows. Share of entries logged more than a week after the day
     worked and the average lag come from the lateness pull; months short
     of the person's usual hours from the compliance rows. Built once per
     modal open — twelve months of compliance is not free. */
  let _year = null;
  function yearStats() {
    if (_year && _year.nowYm === S.currentYM()) return _year;
    const nowYm = S.currentYM(); const ms = []; for (let i = 11; i >= 0; i--) ms.push(S.ymAdd(nowYm, -i));
    let comp = null; try { comp = S.complianceRows(ms, { clockifyUsers: state.clockifyUsers || [] }); } catch (e) { comp = null; }
    const { latePP } = latenessByPerson(ms);
    const byPid = {}; ((comp && comp.rows) || []).forEach(r => { byPid[r.person.id] = r; });
    _year = { nowYm, span: 12, of: (pid) => {
      const r = byPid[pid], a = latePP[pid];
      const out = { span: 12, months: r ? r.expectedMonths : 0, shortMonths: r ? r.expectedMonths - r.okMonths : 0, latePct: null, avgLag: null };
      if (a && a.entries) { out.latePct = Math.max(0, Math.min(100, (1 - a.w7 / a.entries) * 100)); out.avgLag = a.lagW / a.entries; }
      return (out.months || out.latePct != null) ? out : null;
    } };
    return _year;
  }
  function mailCtx() { const s = mailSnap(); const dl = deadlineDate(); const yr = yearStats();
    return { nowYm: s.nowYm, expect: s.expect, dueLbl: s.dueLbl, teamLag: s.teamLag, lagOf: s.lagOf, reasonFor: s.reasonFor, lastEntry: (r) => S.lastTimeEntered(r, s.ms), toolUrl: location.origin + location.pathname, pulledAt: s.pulledAt ? new Date(s.pulledAt).toLocaleDateString() : null,
      deadline: dl, deadlineLbl: deadlineLabel(dl), deadlineShort: deadlineShort(dl), yearOf: yr.of }; }
  /* Anyone with hours missing in the range can be nudged — the list is
     everyone short, most-short first; the ones more than a month behind are
     ticked by default, the rest are a click away. */
  function behindRows() { const s = mailSnap(); return s.rows.filter(r => (r.behindHrs || 0) > 0).sort((a, b) => (S.isBehind(b) ? 1 : 0) - (S.isBehind(a) ? 1 : 0) || (b.behindHrs || 0) - (a.behindHrs || 0)); }
  function renderMailModal() {
    const s = mailSnap(); if (!s) return;
    const body = $('#mm-body'), note = $('#mm-note'), send = $('#mm-send');
    $$('#mail-modal .mm-tabs button').forEach(b => b.classList.toggle('on', b.dataset.mm === MAIL.tab));
    const behind = behindRows();
    $('#mm-nudge-n').textContent = behind.length;
    const authed = !!(window.UFC_Box && window.UFC_Box.enabled && window.UFC_Box.isAuthed && window.UFC_Box.isAuthed());
    const choices = mailMonthChoices();
    const opt = (sel) => choices.map(m => `<option value="${m}" ${m === sel ? 'selected' : ''}>${esc(S.ymLabel(m))}</option>`).join('');
    const rangeRow = `<div class="mm-row"><label>Months</label><div class="mm-range"><select id="mm-from">${opt(MAIL.from)}</select><span>to</span><select id="mm-until">${opt(MAIL.until)}</select><span class="note-txt">${s.ms.length} month${s.ms.length === 1 ? '' : 's'} · the email covers only this range</span></div></div>`;
    if (MAIL.tab === 'digest') {
      const gen = S.clockifyStatusEmail(s.comp, mailCtx());
      const mail = mailFor('digest', gen);
      MAIL.subject = mail.subject;
      $('#mm-title').textContent = 'Email Clockify status · ' + gen.counts.people + ' people';
      body.innerHTML = rangeRow + `
        <div class="mm-row"><label>To</label><input type="text" id="mm-to" value="${esc(MAIL.to)}" placeholder="addresses separated by ;"></div>
        <div class="mm-row"><label>Cc</label><input type="text" id="mm-cc" value="${esc(MAIL.cc)}"></div>
        <div class="mm-row"><label>Subject</label><input type="text" id="mm-subject" value="${esc(mail.subject)}"></div>
        <label class="mm-check"><input type="checkbox" id="mm-attach" ${MAIL.attach ? 'checked' : ''}> Attach the Clockify Reporting workbook (the same Excel as the export button)</label>
        ${editorHtml('Preview', mail)}`;
      $('#mm-to').oninput = (e) => { MAIL.to = e.target.value; };
      $('#mm-cc').oninput = (e) => { MAIL.cc = e.target.value; };
      $('#mm-attach').onchange = (e) => { MAIL.attach = e.target.checked; };
      wireEditor('digest', gen);
      send.textContent = 'Send status email'; send.disabled = !authed;
      note.textContent = authed ? 'Goes through the notifications outbox, from PPMRevenueSystem@savills.us.' : 'Sign in to Box to send.';
      wireMailRange();
    } else {
      // Nudges: who, to which address, and a preview of the highlighted one.
      behind.forEach(r => { if (!(r.person.id in MAIL.emails)) MAIL.emails[r.person.id] = emailForPerson(r.person); if (!(r.person.id in MAIL.picked)) MAIL.picked[r.person.id] = !!MAIL.emails[r.person.id] && S.isBehind(r); });
      const overN = behind.filter(S.isBehind).length;
      if (!MAIL.preview || !behind.some(r => r.person.id === MAIL.preview)) MAIL.preview = behind.length ? behind[0].person.id : null;
      const pv = behind.find(r => r.person.id === MAIL.preview);
      const gen = pv ? S.clockifyNudgeEmail(pv, mailCtx()) : null;
      const mail = pv ? mailFor(pv.person.id, gen) : null;
      const n = behind.filter(r => MAIL.picked[r.person.id] && MAIL.emails[r.person.id]).length;
      const addressable = behind.filter(r => MAIL.emails[r.person.id]).length;
      const editedN = behind.filter(r => MAIL.edits[r.person.id]).length;
      $('#mm-title').textContent = 'Nudge · ' + behind.length + ' ' + (behind.length === 1 ? 'person has' : 'people have') + ' hours missing' + (overN ? ' · ' + overN + ' more than a month behind' : '');
      const dl = deadlineDate();
      const deadlineRow = `<div class="mm-row"><label style="color:#CE181E">Due by</label><div class="mm-range"><input type="datetime-local" id="mm-deadline" value="${esc(toLocalInput(dl))}" step="900" style="border-color:#CE181E;font-weight:700"><span class="note-txt">every nudge says <b style="color:#CE181E">${esc(deadlineLabel(dl))}</b> · change it here and all ${behind.length} rebuild (reworded ones too)</span></div></div>`;
      body.innerHTML = deadlineRow + rangeRow + (behind.length ? `
        <div class="note-txt">One short email each, to the address Clockify holds for them (or the roster's). An amber address is the firm's first-initial-surname pattern guessed from the name — check it; whatever you type is kept on the roster. Everyone with hours missing in this range is listed, most-short first; the <b>&gt;1 mo</b> rows are ticked to start with, tick anyone else you want to nudge. Click a row to preview their email; click into the preview to reword it for that person only.${(state.clockifyUsers || []).length ? '' : ' Clockify addresses are loading…'}</div>
        <div class="mm-pickbar"><span><b>${n}</b> of ${addressable} with an address selected${editedN ? ` · ${editedN} reworded` : ''}</span><a href="#" id="mm-all">Select all</a><a href="#" id="mm-over" title="Only the people more than a month of their own hours behind">Select &gt;1 month behind</a><a href="#" id="mm-none">Deselect all</a></div>
        <div class="mm-people"><table><tbody>${behind.map(r => `<tr class="${r.person.id === MAIL.preview ? 'sel' : ''}" data-pid="${esc(r.person.id)}">
          <td style="width:28px"><input type="checkbox" data-pick="${esc(r.person.id)}" ${MAIL.picked[r.person.id] ? 'checked' : ''} ${MAIL.emails[r.person.id] ? '' : 'disabled'}></td>
          <td><b>${esc(r.person.name)}</b>${S.isBehind(r) ? ' <span class="nh-tag" style="background:#fbe9e7;color:#8f2418" title="More than a month of their own hours missing">&gt;1 mo</span>' : ''}${MAIL.edits[r.person.id] ? ' <span class="nh-tag" title="You changed this person\'s email">reworded</span>' : ''}<div class="vmini">${esc(r.person.title || '')}</div></td>
          <td class="num" style="color:#8f2418;font-weight:800;white-space:nowrap">${fmtH(r.behindHrs)} h<div class="vmini" style="font-weight:400">≈ ${(Math.round(S.behindMonths(r) * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 })} mo</div></td>
          <td style="width:40%"><input type="text" data-email="${esc(r.person.id)}" value="${esc(MAIL.emails[r.person.id] || '')}" placeholder="no address — type one"${MAIL.emailSrc[r.person.id] === 'guess' ? ' style="border-color:#e8b563;background:#fffbf0" title="Guessed from the name — not from Clockify or the roster"' : ''}>${MAIL.emails[r.person.id] ? (MAIL.emailSrc[r.person.id] === 'guess' ? '<div class="miss" style="color:#8a6d00">guessed from the name — check it</div>' : '') : '<div class="miss">No address on Clockify or the roster</div>'}</td>
        </tr>`).join('')}</tbody></table></div>
        <div class="mm-row"><label>Cc</label><input type="text" id="mm-cc" value="${esc(MAIL.cc)}"></div>
        ${pv ? `<div class="mm-row"><label>Subject</label><input type="text" id="mm-subject" value="${esc(mail.subject)}"></div>` : ''}
        ${mail ? editorHtml('Preview · ' + esc(pv.person.name), mail) : ''}` : '<div class="empty" style="border:0">Nobody has hours missing in this range. Nothing to nudge.</div>');
      const setAll = (v) => { behind.forEach(r => { if (MAIL.emails[r.person.id]) MAIL.picked[r.person.id] = v; }); renderMailModal(); };
      const all = $('#mm-all'); if (all) all.onclick = (e) => { e.preventDefault(); setAll(true); };
      const none = $('#mm-none'); if (none) none.onclick = (e) => { e.preventDefault(); setAll(false); };
      const over = $('#mm-over'); if (over) over.onclick = (e) => { e.preventDefault(); behind.forEach(r => { MAIL.picked[r.person.id] = !!MAIL.emails[r.person.id] && S.isBehind(r); }); renderMailModal(); };
      if (pv) wireEditor(pv.person.id, gen);
      $$('#mm-body [data-pick]').forEach(cb => cb.onchange = (e) => { MAIL.picked[cb.dataset.pick] = e.target.checked; renderMailModal(); });
      $$('#mm-body [data-email]').forEach(inp => { inp.oninput = (e) => { MAIL.emails[inp.dataset.email] = e.target.value.trim().toLowerCase(); if (!MAIL.emails[inp.dataset.email]) MAIL.picked[inp.dataset.email] = false; else if (!(inp.dataset.email in MAIL.picked)) MAIL.picked[inp.dataset.email] = true; }; inp.onchange = () => { const v = MAIL.emails[inp.dataset.email] || ''; if (v && /@/.test(v)) { S.setPersonEmail(inp.dataset.email, v); MAIL.emailSrc[inp.dataset.email] = 'roster'; } renderMailModal(); }; inp.onclick = (e) => e.stopPropagation(); });
      $$('#mm-body tr[data-pid]').forEach(tr => tr.onclick = (e) => { if (e.target.closest('input')) return; MAIL.preview = tr.dataset.pid; renderMailModal(); });
      const cc = $('#mm-cc'); if (cc) cc.oninput = (e) => { MAIL.cc = e.target.value; };
      const dlIn = $('#mm-deadline'); if (dlIn) dlIn.onchange = (e) => { const d = new Date(e.target.value); if (isNaN(d)) return; MAIL.deadline = e.target.value; MAIL.edits = {}; MAIL.subject = ''; renderMailModal(); };
      send.textContent = 'Send ' + n + ' nudge' + (n === 1 ? '' : 's'); send.disabled = !authed || !n;
      note.textContent = authed ? (n ? 'Each person gets only their own email.' : 'Tick at least one person with an address.') : 'Sign in to Box to send.';
      wireMailRange();
    }
  }
  function wireMailRange() {
    const f = $('#mm-from'), u = $('#mm-until'); if (!f || !u) return;
    const apply = () => { MAIL.from = f.value; MAIL.until = u.value; if (MAIL.from > MAIL.until) { const t = MAIL.from; MAIL.from = MAIL.until; MAIL.until = t; } MAIL.subject = ''; MAIL.picked = {}; MAIL.preview = null; MAIL.edits = {}; renderMailModal(); };
    f.onchange = apply; u.onchange = apply;
  }
  const splitAddrs = (v) => String(v || '').split(/[;,\s]+/).map(x => x.trim().toLowerCase()).filter(x => /@/.test(x));
  async function sendMail() {
    const s = mailSnap(); const B = window.UFC_Box; if (!s || !B || !B.notify) return;
    const send = $('#mm-send'); send.disabled = true; const note = $('#mm-note');
    try {
      if (MAIL.tab === 'digest') {
        const to = splitAddrs(MAIL.to); if (!to.length) { toast('Add at least one address in To.'); send.disabled = false; return; }
        const gen = S.clockifyStatusEmail(s.comp, mailCtx());
        const mail = mailFor('digest', gen);
        const attachments = [];
        if (MAIL.attach) {
          note.textContent = 'Building the workbook…';
          const wb = await window.UFC_buildTimeEntryWorkbook(s.ms, { clockifyUsers: state.clockifyUsers || [] });
          const buf = await wb.xlsx.writeBuffer();
          const bytes = new Uint8Array(buf); let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          attachments.push({ Name: wb.__fileName || 'Clockify-Reporting.xlsx', ContentBytes: btoa(bin), ContentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        }
        B.notify({ event: 'clockify-status', to, cc: splitAddrs(MAIL.cc), subject: mail.subject, html: mail.html, text: mail.text, attachments, data: gen.counts });
        try { STORE.logSystem && STORE.logSystem('clockify-email', { kind: 'status', to: to.length, people: gen.counts.people, behind: gen.counts.behind, cost: gen.counts.cost, attached: attachments.length, edited: mail.edited }); } catch (e) {}
        if (B.flushNotify) B.flushNotify().catch(() => {});
        toast('Status email queued to ' + to.length + ' address' + (to.length === 1 ? '' : 'es') + (attachments.length ? ' with the workbook attached' : '') + '.', 'ok');
      } else {
        const picked = behindRows().filter(r => MAIL.picked[r.person.id] && MAIL.emails[r.person.id]);
        if (!picked.length) { send.disabled = false; return; }
        picked.forEach(r => { const m = mailFor(r.person.id, S.clockifyNudgeEmail(r, mailCtx())); B.notify({ event: 'clockify-nudge', to: [MAIL.emails[r.person.id]], cc: splitAddrs(MAIL.cc), subject: m.subject, html: m.html, text: m.text, data: { personId: r.person.id, behindHrs: Math.round(r.behindHrs * 10) / 10, edited: m.edited } }); });
        try { STORE.logSystem && STORE.logSystem('clockify-email', { kind: 'nudge', people: picked.length, names: picked.map(r => r.person.name).join(', '), edited: picked.filter(r => MAIL.edits[r.person.id]).length }); } catch (e) {}
        if (B.flushNotify) B.flushNotify().catch(() => {});
        toast(picked.length + ' nudge' + (picked.length === 1 ? '' : 's') + ' queued.', 'ok');
      }
      closeMailModal();
    } catch (e) { toast('Could not send: ' + (e.message || e)); send.disabled = false; }
  }
  function wireMailModal() {
    const ov = $('#mail-modal'); if (!ov) return;
    $('#mm-close').onclick = closeMailModal; $('#mm-cancel').onclick = closeMailModal;
    ov.onclick = (e) => { if (e.target === ov) closeMailModal(); };
    $$('#mail-modal .mm-tabs button').forEach(b => b.onclick = () => { MAIL.tab = b.dataset.mm; renderMailModal(); });
    $('#mm-send').onclick = sendMail;
  }

  /** The little fairness tags every person-row carries (PT / INT / joined / leave). */
  function personTags(r) {
    const ptTag = (r.person.capacityPct != null && r.person.capacityPct < 100 && !r.person.nonBillable)
      ? ` <span class="nh-tag" style="background:#e3ecf7;color:#2f5d8f" title="Part time — every month here is judged against ${r.person.capacityPct}% of a full month (≈${Math.round(S.monthHours() * r.person.capacityPct / 100)} h)">PT · ${r.person.capacityPct}%</span>` : '';
    const intTag = r.person.nonBillable ? ' <span class="nh-tag" style="background:#e7eef0;color:#4a5560" title="Internal / overhead — still expected to log their hours, internal projects count">INT</span>' : '';
    const joinTag = r.joinedMid ? ` <span class="nh-tag" title="First logged hour ${esc(S.ymLabel(r.joined))} — earlier months aren't expected of them">joined ${esc(S.ymLabel(r.joined))}</span>` : '';
    const lvTag = r.leaveMonths ? ` <span class="nh-tag" style="background:#efe6f7;color:#6b3fa0" title="On a leave of absence for ${r.leaveMonths} month${r.leaveMonths === 1 ? '' : 's'} of this window — those months aren't counted">🌴 ${r.leaveMonths} mo</span>` : '';
    return ptTag + intTag + joinTag + lvTag;
  }

  function wireLateness() {
    const ex = $('#export-timeentry');
    if (ex) ex.onclick = async () => {
      const orig = ex.textContent;
      ex.disabled = true; ex.textContent = 'Building…';
      try { await window.UFC_buildAndDownloadTimeEntryExport(months(), { clockifyUsers: state.clockifyUsers || [] }); toast('Clockify Reporting exported.'); }
      catch (e) { console.error(e); UFC_UI.toast('Export failed: ' + (e && e.message ? e.message : e)); }
      finally { ex.disabled = false; ex.textContent = orig; }
    };
    const b = $('#pull-lateness'); if (!b) return;
    b.onclick = async () => {
      const ms = months().filter(m => m <= S.currentYM());
      if (!ms.length) return;
      const start = ms[0] + '-01';
      const [ey, em] = ms[ms.length - 1].split('-').map(Number);
      const end = ey + '-' + String(em).padStart(2, '0') + '-' + new Date(Date.UTC(ey, em, 0)).getUTCDate();
      b.disabled = true; const note = $('#late-note'); if (note) note.textContent = 'Pulling entry-level lateness (aggregated server-side)…';
      try {
        const res = await fetch('/api/clockify?lateness=1&start=' + start + '&end=' + end, { headers: await apiHeaders() });
        if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.detail || j.error || ('HTTP ' + res.status)); }
        const rows = S.parseCsvRows(await res.text()).map(o => ({ user: o.User, ym: o.Month, entries: +o.Entries || 0, hours: +o.Hours || 0, avgLag: +o.AvgLagDays || 0, maxLag: +o.MaxLagDays || 0, pctWithin3: +o.PctWithin3d || 0, pctWithin7: +o.PctWithin7d || 0, lastWorked: o.LastWorked || '', lastEntered: o.LastEntered || '' }));
        S.setLateness(rows);
        P.renderActive();   // bound from Data Sources and Clockify Reporting alike
        toast('Lateness stats loaded — ' + rows.length + ' person-months.');
      } catch (e) { b.disabled = false; if (note) { note.textContent = 'Lateness pull failed: ' + e.message; note.style.color = '#8f2418'; } }
    };
  }

  /* ---------- the daily Clockify drop ----------
     The scheduled job (api/clockify-daily.js) writes clockify-latest.json
     into Box every morning: actuals CSV, lateness CSV, users, projects. The
     first staffing page to open after a newer drop commits it exactly as
     the Import button would — replace mode for the months it covers, titles
     onto the roster, lateness stats — and stamps which drop was taken, so
     a second tab or a second admin does not import it again. */
  const parseLateness = (txt) => S.parseCsvRows(txt).map(o => ({ user: o.User, ym: o.Month, entries: +o.Entries || 0, hours: +o.Hours || 0, avgLag: +o.AvgLagDays || 0, maxLag: +o.MaxLagDays || 0, pctWithin3: +o.PctWithin3d || 0, pctWithin7: +o.PctWithin7d || 0, lastWorked: o.LastWorked || '', lastEntered: o.LastEntered || '' })).filter(r => r.user && r.ym);
  /* The first open of the day pulls it (Dec 2026). The scheduled job needs a
     Box server app (CCG) that an admin has to authorise; until then — or if
     the job stops — the first staffing page to open on a new day asks
     /api/clockify-daily?pull=1 with the viewer's own Box session, writes the
     drop to Box with that session, and commits it below. Everyone after
     takes the file from Box as before. One try per browser per hour, so a
     failing pull is not repeated on every reload. */
  const FIRST_OPEN_KEY = 'ufc_ck_first_open_try_v1';
  const dropDue = (drop) => !drop || !drop.pulledAt || P.calDays(drop.pulledAt) >= 1;
  async function pullDropNow() {
    try { if (Date.now() - (+localStorage.getItem(FIRST_OPEN_KEY) || 0) < 3600e3) return null; localStorage.setItem(FIRST_OPEN_KEY, String(Date.now())); } catch (e) {}
    state.firstOpen = { at: new Date().toISOString(), status: 'pulling' };
    toast('Refreshing Clockify hours for today — about half a minute…');
    try {
      const r = await fetch('/api/clockify-daily?pull=1', { headers: await apiHeaders(), cache: 'no-store' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.drop || !j.drop.pulledAt) throw new Error((j.error || ('HTTP ' + r.status)) + (j.detail ? ' — ' + j.detail : ''));
      const Box = window.UFC_Box;
      if (!(j.box && j.box.fileId) && Box && Box.writeClockifyDrop) {
        try { await Box.writeClockifyDrop(j.drop); } catch (e) { console.warn('clockify drop write', e); state.firstOpen.saveError = String(e.message || e); }
      }
      state.firstOpen.status = 'ok';
      return j.drop;
    } catch (e) {
      console.warn('clockify first-open pull', e);
      state.firstOpen.status = 'failed'; state.firstOpen.error = String(e.message || e);
      return null;
    }
  }
  async function takeClockifyDrop() {
    const Box = window.UFC_Box; if (!(Box && Box.enabled && Box.pullClockifyDrop)) return;
    let drop = await Box.pullClockifyDrop();
    if (dropDue(drop)) { const fresh = await pullDropNow(); if (fresh) drop = fresh; }
    if (!drop || !drop.pulledAt) { state.drop = null; return; }
    state.drop = { pulledAt: drop.pulledAt, source: drop.source || '', pulledBy: drop.pulledBy || '', takenAt: (S.readDb().meta || {}).clockifyDropTakenAt || '' };
    if (!(drop.pulledAt > (S.clockifyDropAt() || ''))) return;       // already taken (by this store or a teammate's)
    const parts = [];
    if (drop.actuals && drop.actuals.csv) {
      const report = S.analyzeClockify(drop.actuals.csv, (drop.actuals.start || '').slice(0, 7));
      if (report && report.ok) { S.commitClockify(report, 'replace'); state.clockifyRaw = drop.actuals.csv; state.clockifyReport = report; parts.push((report.months || []).length + ' months of hours'); }
    }
    if (drop.users && drop.users.csv) {
      state.clockifyUsers = S.parseCsvRows(drop.users.csv).map(o => ({ name: o.User || '', email: o.Email || '', status: o.Status || '', title: o.JobTitle || '' })).filter(x => x.name);
      const n = S.applyClockifyTitles(state.clockifyUsers); if (n) parts.push(n + ' title' + (n === 1 ? '' : 's'));
    }
    if (drop.projects && drop.projects.csv) state.clockifyNames = S.parseCsvRows(drop.projects.csv).map(o => ({ name: o.Project || Object.values(o)[0] || '', client: o.Client || '' })).filter(x => x.name);
    if (drop.lateness && drop.lateness.csv) { const rows = parseLateness(drop.lateness.csv); if (rows.length) { S.setLateness(rows); parts.push('lateness for ' + rows.length + ' person-months'); } }
    S.markClockifyDrop(drop.pulledAt);
    state.drop.takenAt = new Date().toISOString();
    toast('Clockify refreshed from today\'s pull (' + new Date(drop.pulledAt).toLocaleString() + '): ' + (parts.join(', ') || 'nothing new') + '.', 'ok');
    if (state.winStart) P.renderAll();
  }

  /* The org-chart drop: org-latest.json (api/org-daily, or the Pull button
     on Data Sources). Committed into the staffing store the first time a
     page sees a newer one, like the Clockify drop. */
  async function takeOrgDrop() {
    const Box = window.UFC_Box; if (!(Box && Box.enabled && Box.pullOrgDrop)) return;
    const drop = await Box.pullOrgDrop();
    if (drop && drop.pulledAt && drop.pulledAt > (S.orgAt() || '')) {
      const org = S.setOrg(drop);
      toast('Org chart refreshed from BambooHR (' + new Date(org.pulledAt).toLocaleString() + '): ' + org.count + ' people.', 'ok');
      if (state.winStart) P.renderAll();
    }
    await refreshStaleOrg();
  }
  /* The scheduled org pull (api/org-daily) writes through the server-side Box
     app, which is not set up everywhere. So the page keeps the tree fresh
     itself: when the newest org chart it has is over a day old, it asks
     /api/org once (at most every 6 hours per browser) and writes the drop to
     Box with this session, exactly as the Pull button does. Quiet on failure:
     BambooHR not configured, or a reader without Box write, changes nothing. */
  const ORG_STALE_MS = 24 * 3600e3, ORG_TRY_KEY = 'ufc_org_autopull_v1';
  async function refreshStaleOrg() {
    const at = Date.parse(S.orgAt() || '') || 0; if (Date.now() - at < ORG_STALE_MS) return;
    let last = 0; try { last = +localStorage.getItem(ORG_TRY_KEY) || 0; } catch (e) {}
    if (Date.now() - last < 6 * 3600e3) return;
    try { localStorage.setItem(ORG_TRY_KEY, String(Date.now())); } catch (e) {}
    try { await pullOrgNow(null, { quiet: true }); } catch (e) { console.warn('org auto-pull', e); }
  }
  /** The on-demand pull: our proxy asks BambooHR, the browser writes the
      drop to Box with its own session, the store takes it. */
  async function pullOrgNow(btn, opts) {
    const quiet = !!(opts && opts.quiet);
    const orig = btn ? btn.textContent : ''; if (btn) { btn.disabled = true; btn.textContent = 'Pulling…'; }
    try {
      const r = await fetch('/api/org', { headers: await apiHeaders() });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j.error || ('HTTP ' + r.status)) + (j.detail ? ' — ' + j.detail : ''));
      const drop = j.drop || {};
      const Box = window.UFC_Box; if (Box && Box.enabled && Box.writeOrgDrop && !(j.box && j.box.fileId)) { try { await Box.writeOrgDrop(drop); } catch (e) { console.warn('org drop write', e); } }
      if (!(drop.people && drop.people.length)) throw new Error('BambooHR returned nobody');
      const org = S.setOrg(drop);
      toast('Org chart ' + (quiet ? 'refreshed from BambooHR' : 'pulled') + ': ' + org.count + ' people, ' + (drop.withSupervisor || 0) + ' with a manager.', 'ok');
      P.renderAll();
    } catch (e) { if (quiet) console.warn('org auto-pull', e); else toast('Org pull failed — ' + (e.message || e)); }
    finally { if (btn) { btn.disabled = false; btn.textContent = orig; } }
  }

  // used by the other staffing-*.js files
  Object.assign(P, { renderCompliance, wireMailModal, wireLateness, takeClockifyDrop, takeOrgDrop, pullOrgNow });
})();
