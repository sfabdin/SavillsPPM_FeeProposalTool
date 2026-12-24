/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — Mapping and Insights
   ------------------------------------------------------------
   Which fee-tool project each matrix row resolves to (admin Mapping tab),
   and the Insights view.
   ============================================================ */
(function () {
  'use strict';
  const P = window.UFC_StaffPage;
  const { $, $$, apiHeaders, esc, fmtH, groupShort, legacySectionHtml, mapTargetFor, months, pLbl, resolveTyped, S,
    searchBox, state, STORE, targetDatalist, toast, wireLegacy } = P;


  /* ---------- shell ---------- */
  /* ---------- MAPPING — one row per matrix project, its resolved fee-tool
     and Clockify links side by side, selector to fix either. Saved mappings
     live in staff.json, so a fix here applies to every import, forever. ---------- */
  async function pullClockifyNames() {
    try {
      const res = await fetch('/api/clockify?list=projects', { headers: await apiHeaders() });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.clockifyNames = S.parseCsvRows(await res.text()).map(o => ({ name: o.Project || Object.values(o)[0] || '', client: o.Client || '' })).filter(x => x.name);
    } catch (e) { state.clockifyNames = []; state.clockifyNamesError = e.message; }
    try {
      const res2 = await fetch('/api/clockify?list=users&titles=1', { headers: await apiHeaders() });
      state.clockifyUsers = res2.ok ? S.parseCsvRows(await res2.text()).map(o => ({ name: o.User || '', email: o.Email || '', status: o.Status || '', title: o.JobTitle || '' })).filter(x => x.name) : [];
      const n = S.applyClockifyTitles(state.clockifyUsers);
      if (n) toast(n + ' job title' + (n > 1 ? 's' : '') + ' pulled from Clockify onto the roster.');
    } catch (e) { state.clockifyUsers = []; }
  }

  function renderMapping() {
    const restore = P.keepScroll();
    if (state.clockifyNames === null) {
      $('#p-mapping').innerHTML = '<div class="empty">Pulling the Clockify project list…</div>';
      pullClockifyNames().then(renderMapping);
      return;
    }
    const maps = S.getMappings();
    const feeList = S.listFeeProjects();
    const ckList = state.clockifyNames;
    const ckClient = {}; ckList.forEach(c => { ckClient[c.name.toLowerCase()] = c.client || ''; });
    /* FEE PROJECTS ON THE LEFT. One row per fee-tool project (and per
       internal line); the Clockify projects feeding it sit beside it, and a
       picker over the Clockify list attaches another. Many Clockify projects
       to one fee project; nothing points the other way. */
    const ckRows = S.clockifyProjectRows(ckList.map(c => c.name));
    const q = state.mapSearch.toLowerCase();
    const ckByKey = {}; ckRows.forEach(r => (r.keys || (r.key ? [r.key] : [])).forEach(k => (ckByKey[k] = ckByKey[k] || []).push(r)));
    const AXk = S.actualsIndex().byKey;
    // rows: planned projects + anything hours land on + every fee project when asked (or when searching)
    const rowKeys = new Map();
    S.planProjects().forEach(p => { if (p.feeId || p.internal) rowKeys.set(p.key, p); });
    Object.keys(AXk).forEach(k => { if (/^(fee|int):/.test(k) && !rowKeys.has(k)) rowKeys.set(k, S.describeKey(k)); });
    S.INTERNAL_ORDER.forEach(k => { if (!rowKeys.has('int:' + k)) rowKeys.set('int:' + k, S.describeKey('int:' + k)); });
    if (state.mapAllFee || q) feeList.forEach(p => { if (!rowKeys.has('fee:' + p.id) && (!q || (p.label + ' ' + p.client).toLowerCase().includes(q) || state.mapAllFee)) rowKeys.set('fee:' + p.id, S.describeKey('fee:' + p.id)); });
    // a client or project picked in the navigator reaches past the default list
    if (state.mapClient) feeList.forEach(p => { if (!rowKeys.has('fee:' + p.id) && (p.client || '') === state.mapClient) rowKeys.set('fee:' + p.id, S.describeKey('fee:' + p.id)); });
    if (state.mapProject && !rowKeys.has(state.mapProject) && /^(fee|int):/.test(state.mapProject)) { const d = S.describeKey(state.mapProject); if (d && d.label) rowKeys.set(state.mapProject, d); }
    const feeRows = [...rowKeys.values()].sort((a, b) => (a.internal ? 1 : 0) - (b.internal ? 1 : 0) || a.label.localeCompare(b.label));
    const ckBadge = (c, rowKey) => {
      const how = c.via === 'mapped' ? 'pinned' : c.via === 'salesforce' ? 'Salesforce id' : c.via === 'rule' ? 'internal rule' : c.via === 'auto' ? 'guessed from the name — not confirmed' : 'exact name';
      const others = c.shared ? c.labels.filter((l, i) => c.keys[i] !== rowKey) : [];
      return `<div class="lv-link" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:2px 0"><span class="badge ${c.via === 'auto' ? 'pursuit' : 'active'}" title="${how}">${esc(c.name)}</span><span class="vmini">${c.hours ? fmtH(c.hours) + ' h' : 'no hours yet'} · ${c.via === 'mapped' ? 'pinned' : c.via === 'salesforce' ? 'SF id' : c.via === 'rule' ? 'rule' : c.via === 'auto' ? 'guess' : 'name'}</span>${c.via === 'auto' ? `<button class="btn sm" data-confirm-ck="${esc(c.name)}" data-fee="${esc(rowKey)}" title="Pin this match">✓ Confirm</button>` : ''}<a href="#" data-unmap-ck="${esc(c.name)}" data-from="${esc(rowKey)}" data-pinned="${c.pinned ? 1 : 0}" style="color:#8f2418;text-decoration:none;font-weight:800" title="${c.pinned && c.shared ? 'Take this Clockify project off this fee project (it stays on the others)' : 'Unmap — the hours stop landing here and show as “no project” until mapped again'}">✕</a>${others.length ? `<span class="vmini" title="A month's hours go to whichever record is active then; two active at once split by planned hours">also feeds <b>${esc(others.join(', '))}</b> · split by month</span>` : ''}${c.conflict ? `<span class="vmini" style="color:#8f2418">⚠ its Salesforce id belongs to <b>${esc(c.conflict)}</b></span>` : ''}</div>`;
    };
    let rows = ''; let problems = 0; let shown = 0;
    feeRows.forEach(p => {
      const cks = ckByKey[p.key] || [];
      const planned = S.planProjects().some(x => x.key === p.key);
      const silent = planned && !!p.feeId && !cks.length;
      const isProblem = silent || cks.some(c => c.via === 'auto' || c.conflict);
      if (isProblem) problems++;
      if (q && !(p.label + ' ' + p.client + ' ' + cks.map(c => c.name).join(' ')).toLowerCase().includes(q)) return;
      if (state.mapOnlyProblems && !isProblem) return;
      if (state.mapClient && (p.client || '') !== state.mapClient) return;
      if (state.mapProject && p.key !== state.mapProject) return;
      shown++;
      const ckCell = cks.length ? cks.map(c => ckBadge(c, p.key)).join('') : `<span class="no-link" style="margin:0">${silent ? 'planned, but no Clockify project lands here — hours cannot reach it' : p.internal ? 'nothing lands here' : 'nothing lands here'}</span>`;
      rows += `<tr>
        <td class="pname">${esc(p.label)}${p.feeId ? ` <a class="link-fee" href="Universal Fee Calculator.html?id=${encodeURIComponent(p.feeId)}" title="Open in fee tool">↗</a>` : ''}<div class="vmini">${p.internal ? 'internal line · no fee project by design' : esc(((STORE.STATUS_LABELS || {})[p.status] || p.status || '') + (planned ? ' · planned' : ''))}</div></td>
        <td>${ckCell}</td>
        <td><input list="ck-dl" data-attach="${esc(p.key)}" class="fee-link-sel" style="width:95%" placeholder="${cks.length ? 'add another Clockify project…' : 'pick the Clockify project…'}" title="Type part of a Clockify project name and pick it — the list shows where each one lands today"></td>
      </tr>`;
    });
    // the Clockify list to pick from: unmapped first, each with where it lands today
    const ckPick = ckRows.slice().sort((a, b) => (a.unmapped ? 0 : 1) - (b.unmapped ? 0 : 1) || b.hours - a.hours);
    const ckDatalist = `<datalist id="ck-dl">${ckPick.map(c => `<option value="${esc(c.name)}" label="${esc(c.ignored ? 'ignored' : c.unmapped ? 'UNMAPPED' + (c.hours ? ' · ' + fmtH(c.hours) + ' h' : '') : '→ ' + c.label)}"></option>`).join('')}</datalist>`;
    // Clockify projects with hours and no fee project — the other way in
    /* with a client (or a project) picked, keep the unmapped Clockify projects
       that look like that client — by the Clockify client or the project name */
    const pickClient = state.mapClient || (state.mapProject ? ((S.describeKey(state.mapProject) || {}).client || '') : '');
    const clientWord = String(pickClient).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).find(w => w.length > 2 && !/^(the|inc|llc|corp|co|ltd|and)$/.test(w)) || '';
    const unmappedRows = ckRows.filter(r => r.unmapped).filter(r => !q || (r.name + ' ' + (ckClient[r.name.toLowerCase()] || '')).toLowerCase().includes(q))
      .filter(r => !pickClient || (clientWord && (r.name + ' ' + (ckClient[r.name.toLowerCase()] || '')).toLowerCase().includes(clientWord)));
    problems += ckRows.filter(r => r.unmapped).length;
    const unmappedSection = unmappedRows.length ? `<h3 style="font-family:var(--font-display);font-size:13px;color:var(--sav-navy);margin:22px 0 8px">Clockify projects with no fee project <span class="note-txt" style="font-weight:400">(${unmappedRows.length} · ${fmtH(unmappedRows.reduce((t, r) => t + r.hours, 0))} h shown as “no project” until mapped — pick the fee project, or Ignore non-project time)</span></h3>
      <table class="dt"><thead><tr><th style="width:34%">③ Clockify project</th><th class="num" style="width:80px">Hours</th><th>Map to ② fee project / internal line</th></tr></thead><tbody>${unmappedRows.map(r => `<tr><td class="pname">${esc(r.name)}${r.detached ? ' <span class="nh-tag" style="background:#eee8e3;color:#79828c" title="Unmapped on purpose — no automatic match is applied">unmapped by hand</span>' : ''}<div class="vmini">${esc(ckClient[r.name.toLowerCase()] || '')}${r.plannedRows ? ` · planned under this name too (${r.plannedRows} row${r.plannedRows === 1 ? '' : 's'}) — mapping it moves both` : ''}${r.detached ? ` · <a href="#" data-automap-ck="${esc(r.name)}">try the automatic match again</a>` : ''}</div></td><td class="num">${r.hours ? fmtH(r.hours) : '—'}</td><td><input list="target-dl" data-map-ck="${esc(r.name)}" class="fee-link-sel" style="width:60%" placeholder="type the fee project…"> <button class="btn sm ghost" data-ignore-proj="${esc(r.name)}" title="Not project work — never count these hours">Ignore</button></td></tr>`).join('')}</tbody></table>` : '';
    // ---- PEOPLE mapping: roster ↔ Clockify users ----
    const ckUsers = state.clockifyUsers || [];
    const userMaps = maps.users || {};
    let pplRows = ''; let pplProblems = 0;
    const hasHours = (pid) => Object.keys(S.readDb().actuals || {}).some(k => k.startsWith(pid + '|'));
    S.listPeople().filter(p => !p.isNewHire || hasHours(p.id)).forEach(p => {
      // which clockify users resolve to this person (saved mapping or name match)
      const hits = ckUsers.filter(u => { const m = userMaps[u.name.toLowerCase().replace(/\s+/g, ' ').trim()]; if (m) return m === p.id; return S.namesMatch(p.name, u.name) && !S.userExcluded(u.name, p.id); });
      const isProblem = !hits.length;
      if (isProblem) pplProblems++;
      if (q && !p.name.toLowerCase().includes(q)) return;
      if (state.mapOnlyProblems && !isProblem) return;
      if (state.mapPerson && p.id !== state.mapPerson) return;
      if (state.mapGroup && S.personGroup(p) !== state.mapGroup) return;
      const cell = hits.length
        ? hits.map(u => { const saved = userMaps[u.name.toLowerCase().replace(/\s+/g, ' ').trim()] === p.id; return `<span class="badge active" title="${esc(u.email)}${saved ? ' · pinned mapping' : ' · name match'}">${esc(u.name)} <a href="#" data-unmap-user="${esc(u.name)}" data-unmap-pid="${esc(p.id)}" data-unmap-saved="${saved ? 1 : 0}" style="color:inherit;text-decoration:none;font-weight:800" title="Not this person — remove">✕</a></span>`; }).join(' ')
        : (ckUsers.length ? '<span class="no-link" style="margin:0">no Clockify user matches — their hours are being DROPPED at import</span>' : '<span class="vmini">user list unavailable</span>');
      const empType = S.personEmploymentType(p);
      const capPct = p.capacityPct != null ? p.capacityPct : 100;
      const leftTag = (p.joinedYm ? ` <span class="nh-tag" style="background:#fdf3d7;color:#8a6d00" title="Started ${esc(S.ymLabel(p.joinedYm))} — earlier months are not expected; that month is partial and not scored">JOINED ${esc(S.ymLabel(p.joinedYm))}</span>` : '')
        + (p.leftYm ? ` <span class="nh-tag" style="background:#eee8e3;color:#79828c" title="Left the firm — nothing is expected after ${esc(S.ymLabel(p.leftYm))}">LEFT ${esc(S.ymLabel(p.leftYm))}</span>` : '');
      const typeTag = leftTag + (empType === 'internal'
        ? ' <span class="nh-tag" style="background:#e7eef0;color:#4a5560" title="Internal / overhead — internal time is expected, excluded from burn flags and availability lists">INTERNAL</span>'
        : (empType === 'part' ? ` <span class="nh-tag" style="background:#e3ecf7;color:#2f5d8f" title="Part time — every hours bar (expected hours, time-entry compliance, burn) measures against ${capPct}% of a full month">PT · ${capPct}%</span>` : ''));
      const leftCell = `<div style="white-space:nowrap"><span class="vmini">Joined</span> <input type="month" data-joined="${esc(p.id)}" value="${esc(p.joinedYm || '')}" class="fee-link-sel" style="width:auto" title="First month with the firm. Set it when the data cannot tell — e.g. someone who started mid-way through the first month on record. Earlier months are not expected; that month is partial and not scored."></div>
        <div style="white-space:nowrap;margin-top:4px"><span class="vmini">Left</span> <input type="month" data-left="${esc(p.id)}" value="${esc(p.leftYm || '')}" class="fee-link-sel" style="width:auto" title="Last month with the firm. From the month after, no hours are expected and they drop out of the chase list. Clear it if they are back."></div>`;
      const empCell = `<select data-emp="${esc(p.id)}" class="fee-link-sel" style="width:auto" title="Sets the bar this person is measured against — Full Time = full-month hours · Part Time = the % you set · Internal = overhead, internal time expected">
          <option value="full" ${empType === 'full' ? 'selected' : ''}>Full Time · Billable</option>
          <option value="part" ${empType === 'part' ? 'selected' : ''}>Part Time</option>
          <option value="internal" ${empType === 'internal' ? 'selected' : ''}>Internal</option>
        </select>${empType === 'part' ? `<div style="margin-top:4px;white-space:nowrap"><input type="number" data-emp-cap="${esc(p.id)}" value="${capPct}" min="5" max="100" step="5" style="width:54px"> % <span class="vmini">≈ ${Math.round(S.monthHours() * capPct / 100)} h/mo bar</span></div>` : ''}`;
      const grp = S.personGroup(p);
      const grpCell = `<select data-grp="${esc(p.id)}" class="fee-link-sel" style="width:auto" title="Practice group — the group picker at the top of the page shows only this group's people, and only the contract roles tagged to it in the fee tool">
          ${S.groupList().map(g => `<option value="${esc(g)}" ${g === grp ? 'selected' : ''}>${esc(groupShort(g))}${!p.serviceLine && g === S.DEFAULT_GROUP ? ' (default)' : ''}</option>`).join('')}
        </select>`;
      pplRows += `<tr><td class="pname">${esc(p.name)}${typeTag}<div class="vmini">${esc(p.title || '')}</div></td><td>${cell}<br><input list="map-ckuser-dl" data-map-ckuser="${esc(p.id)}" class="fee-link-sel" style="margin:4px 0 0;width:90%" placeholder="${hits.length ? 'type to add another…' : 'type Clockify user…'}"></td><td>${grpCell}</td><td>${empCell}</td><td>${leftCell}</td></tr>`;
    });
    /* Clockify users with no roster person at all — new hires the JS sheet
       does not know yet. Their hours are dropped at import until they exist. */
    const nk = (n) => String(n || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const people = S.listPeople();
    const pickedPerson = state.mapPerson ? S.getPerson(state.mapPerson) : null;
    const orphans = ckUsers.filter(u => {
      if (/^(inactive|deactivated)$/i.test(u.status || '')) return false;
      const m = userMaps[nk(u.name)];
      if (m) return false;                                          // mapped to someone, or ignored
      return !people.some(p => S.namesMatch(p.name, u.name) && !S.userExcluded(u.name, p.id));
    }).filter(u => !q || u.name.toLowerCase().includes(q)).filter(u => !pickedPerson || S.namesMatch(pickedPerson.name, u.name));
    const orphanSection = orphans.length ? `<div class="note-txt" style="margin:14px 0 6px;padding:10px 14px;background:#fdf3d7;border-left:3px solid #e8b563;color:#4a4f5e">
        <b>${orphans.length} Clockify user${orphans.length === 1 ? ' is' : 's are'} not on the roster</b> — their hours are dropped at import until they are. Add them here (they land on the next pull), or ignore non-delivery staff.
        <table class="dt" style="margin-top:8px"><tbody>${orphans.map(u => `<tr><td class="pname">${esc(u.name)}<div class="vmini">${esc(u.title || '')}${u.title && u.email ? ' · ' : ''}${esc(u.email || '')}</div></td>
          <td style="white-space:nowrap"><button class="btn sm" data-add-ck="${esc(u.name)}" data-add-ck-title="${esc(u.title || '')}">＋ Add to roster</button> <button class="btn sm ghost" data-ignore-ck="${esc(u.name)}" title="Not delivery staff — never import their hours">Ignore</button></td></tr>`).join('')}</tbody></table></div>` : '';
    /* HOURS LEFT OUT — every Clockify login whose hours the last import put
       aside: ignored, or on nobody's roster row. An ignored login that looks
       like someone on the roster is almost always a mistake (Christine
       Freed, December 2026), so it leads, in red, with a one-click fix. */
    const skipped = S.skippedLogins ? S.skippedLogins().filter(u => !q || u.name.toLowerCase().includes(q)).filter(u => !pickedPerson || (u.looksLike && u.looksLike.id === pickedPerson.id) || S.namesMatch(pickedPerson.name, u.name)) : [];
    const skippedSection = skipped.length ? (() => {
      const bad = skipped.filter(u => u.looksLike).length;
      const tot = skipped.reduce((t, u) => t + u.hours, 0);
      return `<div class="note-txt" style="margin:14px 0 6px;padding:10px 14px;background:${bad ? '#fbe9e7' : '#f5f3ef'};border-left:3px solid ${bad ? '#C0392B' : '#b9b2a8'};color:#4a4f5e" id="map-skipped">
        <b>${fmtH(tot)} h in Clockify are not counted anywhere</b> — ${skipped.length} login${skipped.length === 1 ? '' : 's'} the last pull left out${bad ? ` · <b style="color:#8f2418">${bad} look${bad === 1 ? 's' : ''} like someone on the roster</b>` : ''}. Mapping a login lands its hours at once — no re-pull needed.
        <table class="dt" style="margin-top:8px"><thead><tr><th>Clockify login</th><th>Why left out</th><th class="num">Hours</th><th>Last month</th><th></th></tr></thead><tbody>${skipped.map(u => `<tr${u.looksLike ? ' style="background:#fdf0ee"' : ''}><td class="pname">${esc(u.name)}</td>
          <td>${u.reason === 'ignored' ? 'Set to Ignore' : 'Not on the roster'}${u.looksLike ? ` <span class="nh-tag" style="background:#fbe9e7;color:#8f2418">looks like ${esc(u.looksLike.name)}</span>` : ''}</td>
          <td class="num">${fmtH(u.hours)}</td><td>${esc(S.ymLabel(u.lastYm))}</td>
          <td style="white-space:nowrap">${u.looksLike ? `<button class="btn sm" data-skip-map="${esc(u.name)}" data-skip-pid="${esc(u.looksLike.id)}">Map to ${esc(u.looksLike.name)}</button>` : ''}${u.reason === 'ignored' && !u.looksLike ? `<button class="btn sm ghost" data-skip-unignore="${esc(u.name)}" title="Take the Ignore off — the login shows under 'not on the roster' until you add or map it">Un-ignore</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
    })() : '';
    const pplSection = skippedSection + orphanSection + `<h3 style="font-family:var(--font-display);font-size:13px;color:var(--sav-navy);margin:22px 0 8px">People — roster ↔ Clockify <span class="note-txt" style="font-weight:400">(${pplProblems} unmatched · unmatched people's hours are skipped at import — mapping a login lands the hours the last pull kept aside · set the Employment type so everyone is measured against the right bar: part-timers against their %, internal staff not flagged at all · set the Group so the group picker at the top scopes every tab to that practice — anyone left unset counts as PPM${state.group ? ' · this list always shows everyone, whatever group is picked above' : ''})</span></h3>
      <table class="dt"><thead><tr><th style="width:24%">Roster person (JS sheet)</th><th>③ Clockify user(s)</th><th style="width:170px">Group</th><th style="width:170px">Employment</th><th style="width:190px" title="Joiners and leavers: first and last month with the firm">Joined / left</th></tr></thead><tbody>${pplRows || '<tr><td colspan="5"><div class="empty" style="border:0">Nothing matches the filter.</div></td></tr>'}</tbody></table>
      <datalist id="map-ckuser-dl">${ckUsers.map(u => `<option value="${esc(u.name)}"${u.email ? ` label="${esc(u.email)}"` : ''}></option>`).join('')}</datalist>`;
    // ---- job titles ↔ rate grid: every distinct roster title, its resolved
    // rate family + cost rate, and a picker to pin the ones that don't match ----
    const cat = window.RATES_CATALOG;
    const tierName = { high: 'High', mid: 'Mid', low: 'Low' };
    const rateOpts = [];
    if (cat && cat.hydrated) (cat.titles || []).forEach(t => (t.tiers || []).forEach(tr => rateOpts.push({ label: (t.name || t.id) + ' — ' + (tierName[tr.id] || tr.id), titleId: t.id, tierId: tr.id, rate: tr.costFloor })));
    const rateByLabel = {}; rateOpts.forEach(o => rateByLabel[o.label.toLowerCase()] = o);
    const titleCount = {};
    S.listPeople().forEach(p => { const t = (p.title || '').trim(); if (t) { const k = t.toLowerCase(); (titleCount[k] = titleCount[k] || { title: t, n: 0 }).n++; } });
    const savedTitles = (S.getMappings().titles) || {};
    let titleRows = ''; let titleProblems = 0;
    Object.values(titleCount).sort((a, b) => a.title.localeCompare(b.title)).forEach(tc => {
      const fam = S.titleFamily(tc.title);
      const rate = S.costRateForTitle(tc.title);
      const pinned = !!savedTitles[tc.title.toLowerCase()];
      const ok = !!rate;
      if (!ok) titleProblems++;
      if (state.mapOnlyProblems && ok) return;
      const famName = fam && cat ? ((cat.titles || []).find(x => x.id === fam.titleId) || {}).name || fam.titleId : null;
      const cell = ok ? `<span class="badge active" title="${pinned ? 'pinned mapping' : 'auto-matched'}">${esc(famName)} — ${tierName[fam.tierId] || fam.tierId} · $${rate}/h</span>${pinned ? ` <a href="#" data-unmap-title="${esc(tc.title)}" style="color:#8f2418;text-decoration:none" title="Remove pinned mapping">✕</a>` : ''}` : '<span class="no-link" style="margin:0">no rate match — hours excluded from $</span>';
      titleRows += `<tr><td class="pname">${esc(tc.title)}<div class="vmini">${tc.n} ${tc.n > 1 ? 'people' : 'person'}</div></td><td>${cell}<br><input list="map-title-dl" data-map-title="${esc(tc.title)}" class="fee-link-sel" style="margin:4px 0 0;width:90%" placeholder="${ok ? 'type to override…' : 'type rate-grid title…'}"></td></tr>`;
    });
    const titleSection = (cat && cat.hydrated) ? `<h3 style="font-family:var(--font-display);font-size:13px;color:var(--sav-navy);margin:22px 0 8px">Job titles ↔ rate grid <span class="note-txt" style="font-weight:400">(${titleProblems} unmatched · unmatched titles have no cost rate, so their hours are excluded from every $ view)</span></h3>
      <table class="dt"><thead><tr><th style="width:28%">Job title (from Clockify)</th><th>Rate-grid family · tier · cost rate</th></tr></thead><tbody>${titleRows || '<tr><td colspan="2"><div class="empty" style="border:0">Nothing matches the filter.</div></td></tr>'}</tbody></table>
      <datalist id="map-title-dl">${rateOpts.map(o => `<option value="${esc(o.label)}" label="$${o.rate}/h cost"></option>`).join('')}</datalist>` : '';
    const banner = state.clockifyNamesError ? `<div class="note-txt" style="color:#8f2418;margin-bottom:10px">Couldn't pull the Clockify list (${esc(state.clockifyNamesError)}) — the rows below are the Clockify projects with hours already imported, plus saved pins.</div>` : '';
    const flags = S.mappingFlags ? S.mappingFlags() : {};
    const flagIds = Object.keys(flags);
    const flagQueue = flagIds.length ? `<div class="lv-queue"><div class="lv-queue-h">⚑ ${flagIds.length} mapping flag${flagIds.length === 1 ? '' : 's'} from revenue leaders <span class="note-txt" style="font-weight:400">— they could not fix these from their view: the Clockify project belongs to another fee project, or the link is wrong. Fix the mapping below, then resolve.</span></div>
        <table class="dt"><thead><tr><th>Fee project</th><th>Flagged by</th><th>When</th><th>Note</th><th></th></tr></thead><tbody>${flagIds.map(id => { const f = flags[id]; const fp = feeList.find(x => x.id === id); return `<tr><td class="pname">${esc(fp ? fp.label : (f.feeName || id))}</td><td>${esc(f.byName || f.by || '')}</td><td>${esc(new Date(f.at).toLocaleString())}</td><td>${esc(f.note || '')}</td><td><button class="btn sm" data-flag-resolve="${esc(id)}">Resolved</button></td></tr>`; }).join('')}</tbody></table></div>` : '';
    /* NAVIGATOR — pick which part of the tab is on screen (projects, people,
       job titles, or everything), then narrow it to a client, a project, a
       person or a group. Sticks to the top while the list scrolls. */
    const view = state.mapView;
    const showProj = view === 'projects' || view === 'all';
    const showPpl = view === 'people' || view === 'all';
    const showTitles = view === 'titles' || view === 'all';
    const pplAlerts = pplProblems + orphans.length + skipped.length;
    const navBtn = (v, label, n) => `<button type="button" class="${view === v ? 'on' : ''}" data-map-view="${v}">${label}${n ? ` <span class="map-nav-n" title="needs attention">${n}</span>` : ''}</button>`;
    const clientOpts = [...new Set(feeList.map(p => p.client || '').filter(Boolean))].sort((x, y) => x.localeCompare(y));
    const projPick = feeList.filter(p => !state.mapClient || (p.client || '') === state.mapClient).slice().sort((x, y) => (x.client || '').localeCompare(y.client || '') || x.label.localeCompare(y.label));
    const projByClient = {}; projPick.forEach(p => (projByClient[p.client || '—'] = projByClient[p.client || '—'] || []).push(p));
    const projSelect = `<select id="map-project" title="Show one fee project and the Clockify projects feeding it"><option value="">All projects${state.mapClient ? ' for this client' : ''}</option>${Object.keys(projByClient).map(c => `<optgroup label="${esc(c)}">${projByClient[c].map(p => `<option value="fee:${esc(p.id)}" ${state.mapProject === 'fee:' + p.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</optgroup>`).join('')}${state.mapClient ? '' : `<optgroup label="Internal lines">${S.INTERNAL_ORDER.map(k => `<option value="int:${esc(k)}" ${state.mapProject === 'int:' + k ? 'selected' : ''}>${esc((S.describeKey('int:' + k) || {}).label || k)}</option>`).join('')}</optgroup>`}</select>`;
    const pickers = (showProj ? `<select id="map-client" title="Show one client's fee projects"><option value="">All clients</option>${clientOpts.map(c => `<option value="${esc(c)}" ${state.mapClient === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>${projSelect}` : '')
      + (showPpl ? `<select id="map-person" title="Show one person's Clockify login, group and employment"><option value="">All people</option>${S.listPeople().slice().sort((x, y) => x.name.localeCompare(y.name)).map(p => `<option value="${esc(p.id)}" ${state.mapPerson === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select><select id="map-group" title="Show one practice group's people"><option value="">All groups</option>${S.groupList().map(g => `<option value="${esc(g)}" ${state.mapGroup === g ? 'selected' : ''}>${esc(groupShort(g))}</option>`).join('')}</select>` : '');
    const narrowed = (showProj && (state.mapClient || state.mapProject)) || (showPpl && (state.mapPerson || state.mapGroup)) || q || state.mapOnlyProblems;
    const nav = `<div class="map-nav" id="map-nav">
        <div class="map-nav-seg" role="tablist" aria-label="Mapping sections">${navBtn('projects', 'Projects', problems)}${navBtn('people', 'People', pplAlerts)}${navBtn('titles', 'Job titles', titleSection ? titleProblems : 0)}${navBtn('all', 'Everything', 0)}</div>
        ${pickers}
        <input type="search" id="map-search" placeholder="${view === 'people' ? 'Find a person or Clockify login…' : view === 'titles' ? 'Find…' : 'Find a fee project, client or Clockify project…'}" value="${esc(state.mapSearch)}">
        <label class="chk" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px"><input type="checkbox" id="map-problems" ${state.mapOnlyProblems ? 'checked' : ''}> Only problems</label>
        ${narrowed ? '<button type="button" class="btn sm ghost" id="map-clear">✕ Clear</button>' : ''}
      </div>`;
    $('#p-mapping').innerHTML = `${banner}${nav}${showProj ? `${flagQueue}
      <div class="toolbar">
        <label class="chk" style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px" title="By default only planned projects and projects with hours are listed"><input type="checkbox" id="map-all-fee" ${state.mapAllFee ? 'checked' : ''}> Every fee project (${feeList.length})</label>
        <span class="grow"></span>
        <button class="btn btn-ghost" id="map-refresh" title="Re-pull the Clockify project list">⟳ Refresh Clockify list</button>
        <span class="note-txt">Fee project on the left, the Clockify projects feeding it on the right — several can. Every pick is saved for everyone and applies to all future pulls.</span>
      </div>
      <table class="dt"><thead><tr><th style="width:32%">② Fee-tool project</th><th>③ Clockify project(s) landing here</th><th style="width:26%">Attach a Clockify project</th></tr></thead><tbody>${rows || '<tr><td colspan="3"><div class="empty" style="border:0">Nothing matches the filter.</div></td></tr>'}</tbody></table>
      <div class="note-txt" style="margin-top:6px">${shown} of ${feeRows.length} projects shown${state.mapAllFee ? '' : ' · planned projects and projects with hours; tick “Every fee project” or search to reach the rest'}.</div>
      ${ckDatalist}${targetDatalist()}
      <div style="margin-top:18px">${legacySectionHtml()}</div>
      ${unmappedSection}` : ''}
      ${showPpl ? pplSection : ''}
      ${showTitles ? (titleSection || '<div class="empty">The rate grid is not loaded, so job titles cannot be checked here.</div>') : ''}`;
    $$('#p-mapping [data-flag-resolve]').forEach(b => b.onclick = () => { S.clearMappingFlag(b.dataset.flagResolve); toast('Flag resolved.', 'ok'); renderMapping(); });
    $('#map-search').oninput = searchBox('#map-search', v => { state.mapSearch = v; renderMapping(); });
    $('#map-problems').onchange = (e) => { state.mapOnlyProblems = e.target.checked; renderMapping(); };
    const allFee = $('#map-all-fee'); if (allFee) allFee.onchange = (e) => { state.mapAllFee = e.target.checked; renderMapping(); };
    const toTop = () => { const n = $('#map-nav'); if (n && n.getBoundingClientRect().top < 0) n.scrollIntoView({ block: 'start' }); };
    $$('#p-mapping [data-map-view]').forEach(b => b.onclick = () => { state.mapView = b.dataset.mapView; try { localStorage.setItem('ufc_staff_mapview_v1', state.mapView); } catch (e) {} renderMapping(); toTop(); });
    const pick = (sel, key, also) => { const el = $(sel); if (el) el.onchange = () => { state[key] = el.value; if (also) also(); renderMapping(); toTop(); }; };
    pick('#map-client', 'mapClient', () => { state.mapProject = ''; });
    pick('#map-project', 'mapProject');
    pick('#map-person', 'mapPerson');
    pick('#map-group', 'mapGroup');
    const clr = $('#map-clear'); if (clr) clr.onclick = () => { Object.assign(state, { mapClient: '', mapProject: '', mapPerson: '', mapGroup: '', mapSearch: '', mapOnlyProblems: false }); renderMapping(); };
    const ckNames = ckRows.map(r => ({ name: r.name, client: ckClient[r.name.toLowerCase()] || '' }));
    $$('#p-mapping [data-attach]').forEach(inp => inp.onchange = () => {
      const v = inp.value.trim(); if (!v) return;
      let hit = ckNames.find(c => c.name.toLowerCase() === v.toLowerCase()) || resolveTyped(v, ckNames, ['name', 'client']);
      if (!hit) { inp.style.borderColor = '#C0392B'; inp.title = 'Pick a Clockify project from the list — or type more of its name, it only needs to be unique.'; return; }
      try { S.setProjectMapping(hit.name, inp.dataset.attach, { add: true }); let moved = 0; if (S.legacyProjects().some(g => g.name.toLowerCase() === hit.name.toLowerCase())) moved = S.retargetLegacy(hit.name, S.projectRefToTarget(inp.dataset.attach)); state._gapsKey = null; const now = S.resolveClockify(hit.name); const shared = now && now.feeIds && now.feeIds.length > 1; toast(`“${hit.name}” now lands on ${S.describeKey(inp.dataset.attach).label}${shared ? ` — shared with ${now.feeIds.filter(id => 'fee:' + id !== inp.dataset.attach).map(id => S.describeKey('fee:' + id).label).join(', ')}; each month's hours go to whichever record is active then` : ''}${moved ? ` — and ${moved} planned row${moved === 1 ? '' : 's'} under that name moved too` : ''}.`); } catch (e) { toast(e.message || String(e)); }
      renderMapping(); P.renderCounts();
    });
    const refresh = $('#map-refresh'); if (refresh) refresh.onclick = () => { state.clockifyNames = null; state.clockifyNamesError = null; renderMapping(); };
    $$('#p-mapping [data-map-ck]').forEach(inp => inp.onchange = () => {
      const v = inp.value.trim(); if (!v) return;
      const target = mapTargetFor(v);
      if (!target) { inp.style.borderColor = '#C0392B'; inp.title = 'Pick a fee project or internal line from the list — or type more of the name/client, it only needs to be unique.'; return; }
      try { S.setProjectMapping(inp.dataset.mapCk, target); let moved = 0; if (S.legacyProjects().some(g => g.name.toLowerCase() === inp.dataset.mapCk.toLowerCase())) moved = S.retargetLegacy(inp.dataset.mapCk, target); state._gapsKey = null; toast('Mapping saved — the hours land there now and on every future pull.' + (moved ? ` ${moved} planned row${moved === 1 ? '' : 's'} under that name moved too.` : '')); } catch (e) { toast(e.message || String(e)); }
      renderMapping(); P.renderCounts();
    });
    $$('#p-mapping [data-confirm-ck]').forEach(b => b.onclick = () => { S.setProjectMapping(b.dataset.confirmCk, b.dataset.fee, { add: true }); toast('Pinned — saved for everyone.'); renderMapping(); });
    $$('#p-mapping [data-unmap-ck]').forEach(a => a.onclick = (e) => {
      e.preventDefault();
      const ck = a.dataset.unmapCk, from = a.dataset.from;
      // pinned → take this fee record off the pin (the last one away detaches);
      // automatic → detach outright, so the match does not come straight back
      if (a.dataset.pinned === '1') S.setProjectMapping(ck, from, { remove: true }); else S.setProjectMapping(ck, '__detach__');
      const now = S.resolveClockify(ck);
      toast(now && now.key ? `“${ck}” no longer feeds ${S.describeKey(from).label}; it still feeds ${(now.feeIds || []).map(id => S.describeKey('fee:' + id).label).join(' + ')}.` : `“${ck}” is unmapped — its hours show as “no project” until you map it again (bottom of this tab).`);
      renderMapping();
    });
    $$('#p-mapping [data-automap-ck]').forEach(a => a.onclick = (e) => { e.preventDefault(); S.setProjectMapping(a.dataset.automapCk, null); toast('Back to the automatic match.'); renderMapping(); });
    $$('#p-mapping [data-ignore-proj]').forEach(b => b.onclick = () => { S.setProjectMapping(b.dataset.ignoreProj, '__ignore__'); toast('Ignored — those hours are not counted anywhere.'); renderMapping(); });
    wireLegacy('#p-mapping', () => { renderMapping(); P.renderCounts(); });
    $$('#p-mapping [data-unmap-user]').forEach(a => a.onclick = (e) => {
      e.preventDefault();
      const ck = a.dataset.unmapUser, pid = a.dataset.unmapPid;
      if (a.dataset.unmapSaved === '1') S.setUserMapping(ck, null);   // drop the pinned mapping
      S.setUserExclusion(ck, pid, true);                              // and block the fuzzy match
      toast('Removed — ' + ck + ' no longer maps to this person. Re-pull actuals to recompute.');
      renderMapping();
    });
    $$('#p-mapping [data-add-ck]').forEach(b => b.onclick = () => {
      const person = S.addPersonFromClockify({ name: b.dataset.addCk, title: b.dataset.addCkTitle });
      const got = person && S.readDb().meta && Object.keys(S.readDb().actuals || {}).some(k => k.startsWith(person.id + '|'));
      toast(person ? `${person.name} added to the roster and mapped — ${got ? 'the hours from the last pull landed on them now.' : 'their hours land on the next actuals pull.'}` : 'Could not add that user.', 'ok');
      renderMapping(); if (got && state.winStart) P.renderAll();
    });
    $$('#p-mapping [data-ignore-ck]').forEach(b => b.onclick = () => { S.setUserMapping(b.dataset.ignoreCk, '__ignore__'); toast('Ignored — their hours will not be imported. They stay listed under "not counted" at the top of this tab, so you can undo it.', 'ok'); renderMapping(); });
    $$('#p-mapping [data-skip-map]').forEach(b => b.onclick = () => {
      const r = S.setUserMapping(b.dataset.skipMap, b.dataset.skipPid) || {};
      const who = (S.getPerson(b.dataset.skipPid) || {}).name || 'them';
      toast(`${b.dataset.skipMap} mapped to ${who} — ${fmtH(r.backfilled || 0)} h landed now.`, 'ok');
      renderMapping(); if (state.winStart) P.renderAll();
    });
    $$('#p-mapping [data-skip-unignore]').forEach(b => b.onclick = () => { S.setUserMapping(b.dataset.skipUnignore, null); toast('Ignore removed — add or map the login to count its hours.', 'ok'); renderMapping(); });
    $$('#p-mapping [data-joined]').forEach(inp => inp.onchange = () => {
      const pid = inp.dataset.joined, ym = inp.value || null;
      const person = S.getPerson(pid) || {};
      S.setPersonJoined(pid, ym);
      toast(ym ? `${person.name || 'Person'} started ${S.ymLabel(ym)} — earlier months are not expected and that month is not scored.`
               : `${person.name || 'Person'}: start month cleared — the first month with hours is the start again.`, 'ok');
      renderMapping(); try { P.renderCompliance(); } catch (e) {}
    });
    $$('#p-mapping [data-left]').forEach(inp => inp.onchange = () => {
      const pid = inp.dataset.left, ym = inp.value || null;
      const person = S.getPerson(pid) || {};
      S.setPersonLeft(pid, ym);
      toast(ym ? `${person.name || 'Person'} marked as left in ${S.ymLabel(ym)} — nothing is expected of them after that month.`
               : `${person.name || 'Person'} is active again.`, 'ok');
      renderMapping(); try { P.renderCompliance(); } catch (e) {}
    });
    $$('#p-mapping [data-grp]').forEach(sel => sel.onchange = () => {
      const person = S.setPersonGroup(sel.dataset.grp, sel.value);
      toast(`${(person && person.name) || 'Person'} is in ${groupShort(sel.value)} — the group picker at the top now counts them there.`, 'ok');
      P.renderCounts(); renderMapping();
    });
    $$('#p-mapping [data-emp]').forEach(sel => sel.onchange = () => {
      const pid = sel.dataset.emp, type = sel.value;
      const person = S.getPerson(pid) || {};
      // switching TO part time starts at 50% unless they already had a reduced bar
      const cap = type === 'part' ? ((person.capacityPct != null && person.capacityPct < 100) ? person.capacityPct : 50) : undefined;
      S.setPersonEmployment(pid, { type, capacityPct: cap });
      toast(type === 'internal' ? 'Marked internal — their internal time is expected now; burn flags and availability lists skip them.'
        : type === 'part' ? `Part time — set their % below; every hours bar now measures against it.`
        : 'Full time billable — measured against the full-month bar again.');
      renderMapping();
    });
    $$('#p-mapping [data-emp-cap]').forEach(inp => inp.onchange = () => {
      const v = Math.max(5, Math.min(100, Math.round(+inp.value) || 50));
      S.setPersonEmployment(inp.dataset.empCap, { type: 'part', capacityPct: v });
      toast(`Bar set — ${v}% ≈ ${Math.round(S.monthHours() * v / 100)} h/mo. Expected hours, time-entry compliance and burn all measure against it.`);
      renderMapping();
    });
    $$('#p-mapping [data-map-ckuser]').forEach(inp => inp.onchange = () => {
      const v = inp.value.trim(); if (!v) return;
      let u = (state.clockifyUsers || []).find(x => x.name.toLowerCase() === v.toLowerCase());
      if (!u) u = resolveTyped(v, state.clockifyUsers || [], ['name', 'email']);
      if (!u) { inp.style.borderColor = '#C0392B'; inp.title = 'Pick a Clockify user from the list — or type more of the name/email, it only needs to be unique.'; return; }
      const r = S.setUserMapping(u.name, inp.dataset.mapCkuser) || {};
      toast(r.backfilled ? `Person mapped — ${fmtH(r.backfilled)} h from the last pull landed on them now.` : 'Person mapped — their hours land on the next pull (the last pull had none set aside for that login).');
      renderMapping(); if (r.backfilled && state.winStart) P.renderAll();
    });
    $$('#p-mapping [data-map-title]').forEach(inp => inp.onchange = () => {
      const v = inp.value.trim(); if (!v) return;
      let o = rateByLabel[v.toLowerCase()];
      if (!o) o = resolveTyped(v, rateOpts, ['label']);
      if (!o) { inp.style.borderColor = '#C0392B'; inp.title = 'Pick a rate-grid title from the list — or type more of it, it only needs to be unique.'; return; }
      S.setTitleMapping(inp.dataset.mapTitle, o.titleId, o.tierId);
      toast('Title pinned — “' + inp.dataset.mapTitle + '” now costs $' + o.rate + '/h everywhere.');
      renderMapping();
    });
    $$('#p-mapping [data-unmap-title]').forEach(a => a.onclick = (e) => {
      e.preventDefault(); S.setTitleMapping(a.dataset.unmapTitle, null); toast('Pinned title mapping removed — back to auto-match.'); renderMapping();
    });
    restore();
  }

  /* ---------- INSIGHTS — where the heat is ---------- */
  function renderInsights() {
    const ms = months();
    const nowYm = S.currentYM();
    const msPast = ms.filter(m => m <= nowYm);           // actuals only exist up to now
    const hasAct = S.hasActuals();
    const vm = S.varianceMatrix(ms, {});
    const monthHrs = S.monthHours();

    // ---- per-project burn: actual vs matrix plan AND vs contract (past months only) ----
    const proj = {};
    vm.forEach(r => {
      const p = proj[r.project] || (proj[r.project] = { project: r.project, client: r.client, plan: 0, act: 0, people: new Set() });
      msPast.forEach(m => { const c = r.byMonth[m]; p.plan += c.e; p.act += c.a; });
      if (r.actual || r.expected) p.people.add(r.person.id);
    });
    const projRows = Object.values(proj).map(p => {
      const cp = S.contractPlan(p.project, msPast, p.client);
      return { ...p, contract: cp ? cp.total : null, varPlan: p.act - p.plan, pctPlan: p.plan ? p.act / p.plan : null, varContract: cp ? p.act - cp.total : null };
    }).filter(p => p.plan > 5 || p.act > 5);
    const hot = projRows.filter(p => (p.pctPlan != null && p.pctPlan > 1.1) || (p.plan === 0 && p.act > 20)).sort((a, b) => b.varPlan - a.varPlan).slice(0, 5);
    const cold = projRows.filter(p => p.plan > 20 && (p.act / p.plan) < 0.85).sort((a, b) => a.varPlan - b.varPlan).slice(0, 5);

    // ---- people: overextension = planned load + actual burn vs capacity ----
    const bw = S.bandwidthGrid(ms, { includePursuit: state.incPursuit });
    // a group (several heads on one row) is never overextended, nor headroom
    const ppl = bw.filter(r => r.activeMonths > 0 && !S.isGroupPerson(r.person)).map(r => {
      const person = r.person;
      let act = 0; msPast.forEach(() => {});
      const mine = vm.filter(v => v.person.id === person.id);
      let actH = 0, planH = 0;
      mine.forEach(v => msPast.forEach(m => { actH += v.byMonth[m].a; planH += v.byMonth[m].e; }));
      const capH = msPast.length * S.capacityHours(person);
      return { person, peak: r.peak, avg: r.avg, actH, planH, capH, burnPct: capH ? actH / capH : 0, overMonths: ms.filter(m => (r.byMonth[m] || 0) > 100).length };
    });
    const overext = ppl.filter(p => p.peak > 100 || p.burnPct > 1.05).sort((a, b) => (b.burnPct + b.peak / 100) - (a.burnPct + a.peak / 100));
    const headroom = ppl.filter(p => p.peak > 0 && p.peak <= 85 && p.burnPct < 0.85 && !(p.person && p.person.nonBillable)).sort((a, b) => a.avg - b.avg);

    // ---- role heat: where over-plan hours concentrate, by title ----
    const roleHeat = {};
    vm.forEach(r => {
      let e = 0, a = 0; msPast.forEach(m => { e += r.byMonth[m].e; a += r.byMonth[m].a; });
      const over = a - e; if (over <= 0) return;
      const t = (r.person.title || '').trim() || 'Unknown title';
      roleHeat[t] = (roleHeat[t] || 0) + over;
    });
    const roles = Object.entries(roleHeat).map(([title, hrs]) => ({ title, hrs })).sort((a, b) => b.hrs - a.hrs).slice(0, 5);
    const maxRole = roles.length ? roles[0].hrs : 1;
    const hireSignal = roles.filter(r => r.hrs >= monthHrs).map(r => `${esc(r.title)}: ~${(r.hrs / (monthHrs * msPast.length || 1)).toFixed(1)} FTE short`).join(' · ');

    // ---- unstaffed contract work: fee projects with contract hours but thin matrix staffing ----
    const gaps = [];
    S.distinctProjects().forEach(pn => {
      const client = (S.listAllocations().find(a => a.project === pn) || {}).client || '';
      const cp = S.contractPlan(pn, ms, client); if (!cp) return;
      const planned = vm.filter(r => r.project === pn).reduce((s, r) => { let e = 0; ms.forEach(m => e += r.byMonth[m].e); return s + e; }, 0);
      if (cp.total > 100 && planned < cp.total * 0.6) gaps.push({ project: pn, contract: cp.total, planned, gap: cp.total - planned });
    });
    gaps.sort((a, b) => b.gap - a.gap);

    // ---- bandwidth coming available in the next 3 months ----
    /* Pursuits deliberately NOT passed through: this report answers "who can
       take new work", and unsigned pursuit load makes people look committed
       when they are not. No top-N cap either — Jeff asked for everyone who
       frees 25%+, not the five biggest movers. */
    const freeing = S.comingAvailable({ minFreedPct: 25 });

    // ---- pursuit exposure: how much of forward load is unsigned work ----
    const fwdMs = ms.filter(m => m >= nowYm);
    const bwAll2 = S.bandwidthGrid(fwdMs, { includePursuit: true });
    const firmBy = {}; S.bandwidthGrid(fwdMs, { includePursuit: false }).forEach(r => firmBy[r.person.id] = r);
    const pursuitPpl = bwAll2.filter(r => !S.isGroupPerson(r.person)).map(r => {
      const f = firmBy[r.person.id];
      const all = r.avg || 0, firm = (f && f.avg) || 0, pur = all - firm;
      return pur >= 10 ? { person: r.person, all, firm, pur } : null;
    }).filter(Boolean).sort((a, b) => b.pur - a.pur).slice(0, 5);

    // ---- month-over-month burn trend: last 3 COMPLETE months, flag ±30%+ swings ----
    const trends = [];
    if (hasAct && msPast.length >= 3) {
      const recent = msPast.slice(0, -1).slice(-3);
      Object.values(proj).forEach(p => {
        const series = recent.map(m => vm.filter(r => r.project === p.project).reduce((s, r) => s + r.byMonth[m].a, 0));
        const tot = series.reduce((s, v) => s + v, 0); if (tot < 30) return;
        const first = series[0], last = series[series.length - 1];
        const delta = last - first, pct = first ? delta / first : (last ? 1 : 0);
        if (Math.abs(pct) >= 0.3 && Math.abs(delta) >= 15) trends.push({ project: p.project, series, months: recent, delta, pct });
      });
      trends.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    }

    // ---- substantial macro / non-client time (> 40 h in the window) ----
    const macroTime = S.substantialMacroTime(msPast);
    const boh = macroTime.boh;
    const overheadPpl = macroTime.overhead || [];
    const macro = macroTime.flagged;

    const fH = (n) => fmtH(Math.round(n * 10) / 10);
    const noAct = hasAct ? '' : `<div class="note-txt" style="margin-bottom:14px;color:#8a6d00">No Clockify actuals loaded — burn-based insights are empty. Pull actuals on the Compare tab first.</div>`;
    const projTable = (list, dir) => list.length ? `<table class="dt"><thead><tr><th>Project</th><th class="num">③ Actual</th><th class="num">① Plan</th><th class="num">② Contract</th><th class="num">${dir}</th></tr></thead><tbody>${list.map(p => `<tr><td class="pname">${pLbl(p.project, p.client)}<div class="vmini">${esc(p.client || '')}</div></td><td class="num"><b>${fH(p.act)}</b></td><td class="num">${fH(p.plan)}</td><td class="num">${p.contract != null ? fH(p.contract) : '—'}</td><td class="num ${dir === 'Over' ? 'var-over' : 'var-under'}">${p.varPlan >= 0 ? '+' : ''}${fH(p.varPlan)}${p.pctPlan != null ? `<div class="vmini">${Math.round(p.pctPlan * 100)}% of plan</div>` : '<div class="vmini">no plan</div>'}</td></tr>`).join('')}</tbody></table>` : '<div class="empty" style="border:0">Nothing here — clean.</div>';

    const gapsShown = gaps, trendsShown = trends.slice(0, 5);
    const more = (n, total) => total > n ? `<div class="vmini" style="padding:6px 2px 0">+${total - n} more</div>` : '';


    $('#p-insights').innerHTML = `${noAct}<div class="ins-grid">
      <div class="ins-card"><h3>🔥 Burning over plan <span>· ${esc(S.ymLabel(msPast[0] || ms[0]))}–${esc(S.ymLabel(msPast[msPast.length - 1] || ms[ms.length - 1]))}</span></h3>${projTable(hot, 'Over')}</div>
      <div class="ins-card"><h3>🧊 Under-served <span>· scope risk or stale plan</span></h3>${projTable(cold, 'Under')}</div>
      <div class="ins-card"><h3>⚠️ Most overextended <span>· load + burn vs capacity</span></h3>${overext.length ? `<div style="max-height:320px;overflow-y:auto"><table class="dt"><thead><tr><th>Person</th><th class="num">Peak</th><th class="num">Months &gt;100%</th><th class="num">Burn</th></tr></thead><tbody>${overext.map(p => `<tr><td class="pname">${esc(p.person.name)}</td><td class="num ${p.peak > 100 ? 'var-over' : ''}">${Math.round(p.peak)}%</td><td class="num">${p.overMonths}</td><td class="num ${p.burnPct > 1.05 ? 'var-over' : ''}">${p.capH ? Math.round(p.burnPct * 100) + '%' : '—'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty" style="border:0">Nobody over the line.</div>'}</div>
      <div class="ins-card"><h3>🎯 Role heat <span>· over-plan hours by title${hireSignal ? ' · <b>' + hireSignal + '</b>' : ''}</span></h3>${roles.length ? `<table class="dt"><tbody>${roles.map(r => `<tr><td style="width:38%" class="pname">${esc(r.title)}</td><td><div class="heat-bar"><i style="width:${Math.round(r.hrs / maxRole * 100)}%;background:${r.hrs / maxRole > 0.6 ? '#e4453a' : '#e8b563'}"></i></div></td><td class="num" style="width:70px"><b>+${fH(r.hrs)}</b>h</td></tr>`).join('')}</tbody></table>` : '<div class="empty" style="border:0">Nothing to attribute yet.</div>'}</div>
      <div class="ins-card"><h3>🕳️ Contract coverage gaps <span>· &lt;60% staffed</span></h3>${gapsShown.length ? `<div style="max-height:320px;overflow-y:auto"><table class="dt"><thead><tr><th>Project</th><th class="num">Contract</th><th class="num">Gap</th></tr></thead><tbody>${gapsShown.map(g => `<tr><td class="pname">${pLbl(g.project, g.client)}</td><td class="num">${fH(g.contract)}</td><td class="num var-over">${fH(g.gap)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty" style="border:0">Every contract is ≥60% staffed.</div>'}</div>
      <div class="ins-card"><h3>🟢 Headroom <span>· first call before hiring</span></h3>${headroom.length ? `<div style="max-height:320px;overflow-y:auto"><table class="dt"><thead><tr><th>Person</th><th class="num">Avg load</th><th class="num">Burn</th></tr></thead><tbody>${headroom.map(p => `<tr><td class="pname">${esc(p.person.name)}</td><td class="num">${Math.round(p.avg)}%</td><td class="num">${p.capH ? Math.round(p.burnPct * 100) + '%' : '—'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty" style="border:0">No one with meaningful headroom.</div>'}</div>
      <div class="ins-card"><h3>🎯 Pursuit exposure <span>· forward load on unsigned work</span></h3>${pursuitPpl.length ? `<table class="dt"><thead><tr><th>Person</th><th class="num">Firm</th><th class="num">+ Pursuit</th><th class="num">If landed</th></tr></thead><tbody>${pursuitPpl.map(p => `<tr><td class="pname">${esc(p.person.name)}</td><td class="num">${Math.round(p.firm)}%</td><td class="num" style="color:#8a6d00;font-weight:700">+${Math.round(p.pur)}</td><td class="num ${p.all > 100 ? 'var-over' : ''}">${Math.round(p.all)}%</td></tr>`).join('')}</tbody></table>` : '<div class="empty" style="border:0">No pursuit allocations in the forward window.</div>'}</div>
      <div class="ins-card"><h3>📈 Burn trend <span>· last 3 months, ±30%+ swings</span></h3>${trendsShown.length ? `<table class="dt"><thead><tr><th>Project</th><th class="num">Trend</th></tr></thead><tbody>${trendsShown.map(t => `<tr><td class="pname">${pLbl(t.project, t.client)}</td><td class="num ${t.delta > 0 ? 'var-over' : 'var-under'}">${t.delta > 0 ? '▲' : '▼'} ${t.pct > 0 ? '+' : ''}${Math.round(t.pct * 100)}%</td></tr>`).join('')}</tbody></table>${more(5, trends.length)}` : `<div class="empty" style="border:0">${hasAct ? (msPast.length >= 3 ? 'No big swings.' : 'Widen the window to ≥3 past months.') : 'Needs Clockify actuals.'}</div>`}</div>
      <div class="ins-card"><h3>📉 Coming available <span>· next 3 months · frees 25%+ · pursuits excluded</span></h3>${freeing.length ? `<div style="max-height:320px;overflow-y:auto"><table class="dt"><thead><tr><th>Person</th><th class="num">Now</th><th class="num">Drops to</th><th class="num">Frees</th><th>When</th></tr></thead><tbody>${freeing.map(f => `<tr><td class="pname">${esc(f.person.name)}${f.stillLoaded ? ' <span class="badge pursuit" title="Still over 100% today — the drop brings them back toward the line rather than opening a full slot">over-allocated now</span>' : ''}</td><td class="num">${Math.round(f.cur)}%</td><td class="num" style="color:#1f7a44;font-weight:700">${Math.round(f.to)}%</td><td class="num">${Math.round(f.freedPct)}%</td><td>${esc(S.ymLabel(f.m))}</td></tr>`).join('')}</tbody></table></div><div class="note-txt" style="padding:6px 16px 2px;font-size:11px">${freeing.length} ${freeing.length === 1 ? 'person frees' : 'people free'} 25% or more of their capacity. Sorted by where they land, so the most available person is first.</div>` : '<div class="empty" style="border:0">Nobody frees 25% or more in the next three months.</div>'}</div>
      ${(() => {
        const noAlloc = S.loggingWithoutAllocation(msPast);
        if (!noAlloc.length) return '';
        return `<div class="ins-card"><h3>\u26A0 Logging time, not allocated <span>· real hours with nothing planned against them</span></h3><div style="max-height:320px;overflow-y:auto"><table class="dt"><thead><tr><th>Person</th><th class="num">Hrs</th><th>Where</th></tr></thead><tbody>${noAlloc.map(r => `<tr><td class="pname">${esc(r.person.name)}</td><td class="num var-over"><b>${fH(r.hours)}</b></td><td class="note-txt">${esc(r.projects.slice(0, 2).map(p => p.name).join(', '))}${r.projects.length > 2 ? ' +' + (r.projects.length - 2) : ''}</td></tr>`).join('')}</tbody></table></div><div class="note-txt" style="padding:6px 16px 10px;font-size:11px">These people are on the roster and their hours are being costed, but they hold no allocation in this window — so plan-vs-actual compares real burn against zero and their load reads as free. <a href="#" data-goto-tab="allocations">Add an allocation</a> and they join the plan.</div></div>`;
      })()}
      ${(() => { const lv = S.leaveStatus().filter(l => l.status !== 'past'); if (!lv.length) return ''; return `<div class="ins-card"><h3>🌴 Leaves of absence <span>· returns need a plan 1–2 months out</span></h3><table class="dt"><thead><tr><th>Person</th><th>Out</th><th>Back</th><th></th></tr></thead><tbody>${lv.map(l => `<tr><td class="pname">${esc(l.person.name)}</td><td>${esc(S.ymLabel(l.start))} – ${esc(S.ymLabel(l.end))}</td><td>${l.status === 'out' ? esc(S.ymLabel(S.ymAdd(l.end, 1))) : `<span class="vmini">starts ${esc(S.ymLabel(l.start))}</span>`}</td><td>${l.returningSoon ? '<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700">🔔 plan their staffing</span>' : (l.startingSoon ? '<span class="mv-chip" style="background:#efe6f7;color:#6b3fa0">reassign their book</span>' : '')}</td></tr>`).join('')}</tbody></table></div>`; })()}
      <div class="ins-card"><h3>🏢 Substantial internal time <span>· &gt;40h · overhead, BOH &amp; PTO excluded</span></h3>${(overheadPpl.length || boh.length) ? `<div style="padding:8px 16px;border-bottom:1px dashed rgba(37,39,58,0.12);background:#faf9f7"><div style="display:flex;flex-wrap:wrap;gap:6px">${overheadPpl.map(r => `<span class="mv-chip" style="background:#e7eef0;color:#4a5560" title="Marked non-billable in Mapping — internal time is their job, this is expected">${esc(r.person.name)} · overhead</span>`).join('')}${boh.map(r => `<span class="mv-chip" style="background:#e7eef0" title="≥90% internal — looks like dedicated back-of-house. If that's their actual job, mark them non-billable in Mapping and they'll stop appearing here">${esc(r.person.name)} · ${Math.round(r.pct * 100)}%</span>`).join('')}</div></div>` : ''}${macro.length ? `<div style="max-height:320px;overflow-y:auto"><table class="dt"><thead><tr><th>Person</th><th class="num">Hrs</th><th class="num">%</th></tr></thead><tbody>${macro.map(r => `<tr><td class="pname">${esc(r.person.name)}</td><td class="num var-over"><b>${fH(r.hours)}</b>${r.ptoHours > 0 ? `<div class="vmini" style="color:#5a6070" title="Time off, counted separately — it is not part of the flag">+${fH(r.ptoHours)} PTO</div>` : ''}</td><td class="num">${Math.round(r.pct * 100)}%</td></tr>`).join('')}</tbody></table></div>` : `<div class="empty" style="border:0">${hasAct ? 'Nobody over 40h.' : 'Needs Clockify actuals.'}</div>`}<div class="note-txt" style="padding:6px 16px 10px;font-size:11px">Counts work-type internal time only — PTO, vacation and holidays are shown beside the figure but never trigger the flag. Pure-overhead staff (admin, finance, BD…) shouldn't be here at all — <a href="#" data-goto-tab="mapping">mark them non-billable in Mapping</a> and this card skips them.</div></div>
    </div>`;
    $$('#p-insights [data-goto-tab]').forEach(a => a.onclick = (e) => { e.preventDefault(); const t = document.querySelector(`#tabs .tab[data-tab="${a.dataset.gotoTab}"]`); if (t) t.click(); });
  }

  // used by the other staffing-*.js files
  Object.assign(P, { pullClockifyNames, renderMapping, renderInsights });
})();
