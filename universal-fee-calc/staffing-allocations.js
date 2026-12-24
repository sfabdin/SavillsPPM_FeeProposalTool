/* ============================================================
   SAVILLS PPM · STAFFING & BANDWIDTH — Allocations tab
   ------------------------------------------------------------
   The contract → allocation bridge, the editable matrix, and the
   add / edit allocation dialog. Loaded after staffing-core.js.
   ============================================================ */
(function () {
  'use strict';
  const P = window.UFC_StaffPage;
  const { $, $$, adminHere, allocU, bridgeGapsCached, esc, hrsMode, isPursuitAlloc, LEADER, months, resolveTyped, S,
    searchBox, state, STORE, wireGoto } = P;


  /** A gap for someone ALREADY staffed on the project is an edit to their
      existing row, not a headline — flag it inline on the row instead of in
      the card. Returns { personId|project → gapIndex } for those, keyed only
      when that person really has a visible allocation row to hang it on. */
  function inlineTopUpIndex() {
    const idx = {};
    const allocs = S.listAllocations();
    bridgeGapsCached().forEach((g, i) => {
      if (g.open || !g.topUp || !g.person) return;
      if (g.possibleDupFee) return;   // demand from a suspect duplicate record — keep it in the card WITH its warning
      if (allocs.some(a => a.personId === g.person.id && a.project === g.project)) idx[g.person.id + '|' + g.project] = i;
    });
    return idx;
  }

  /* Same person, same project, overlapping months, two rows — the load charts
     add both, so every over-allocation figure downstream is inflated until one
     goes. Flag only: two concurrent roles CAN be legitimate, so a human picks
     which row (if either) is wrong. */
  function dupAllocSectionHtml() {
    const dups = S.duplicateAllocations();
    if (!dups.length) return '';
    const n = dups.length;
    return `<details id="dup-roll" ${state.dupOpen ? 'open' : ''} style="background:#fff;border:1px solid rgba(37,39,58,0.12);border-left:4px solid #C0392B;margin-bottom:14px">
      <summary style="list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:11px 16px">
        <span style="font-family:var(--font-display);font-weight:700;font-size:13px;color:var(--sav-navy)">⚠ Double-counted allocations</span>
        <span class="mv-chip" style="background:#C0392B;color:#fff;font-weight:800">${n} person·project pair${n === 1 ? '' : 's'}</span>
        <span class="grow"></span>
        <span class="note-txt">click to review</span>
      </summary>
      <div style="padding:0 16px 12px">
        <div class="note-txt" style="margin:0 0 8px">These people hold more than one allocation to the same project over the same months, so their load is counted twice. Two genuine concurrent roles are possible — nothing is removed automatically. <b>Edit</b> a row to change its window or percentage, <b>End before next</b> closes it the month before the next row starts, or delete the one that shouldn't be there.</div>
        ${dups.map(d => `<div style="border-bottom:1px dashed rgba(37,39,58,0.12);padding:8px 0">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px">
            <b>${esc(d.person.name)}</b><span class="note-txt">on</span><span style="font-weight:600">${P.pLbl(d.project)}</span>
            <span class="mv-chip" style="background:#fbe9ea;color:#b3151b;font-weight:700">${d.worstPct}% in ${esc(S.ymLabel(d.worstMonth))}</span>
            ${d.identical ? '<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700" title="Same window, same percentage — almost certainly one row saved twice">identical rows</span>' : ''}
          </div>
          <table class="dt" style="max-width:760px"><thead><tr><th>Window</th><th class="num">%</th><th>Status</th><th>Note</th><th style="width:300px"></th></tr></thead><tbody>
          ${d.rows.slice().sort((x, y) => String(x.start).localeCompare(String(y.start))).map((r, i, arr) => {
            // the next row that starts after this one — "end before next" trims this row to the month before it
            const next = arr.slice(i + 1).find(x => x.start > r.start);
            const trimTo = next ? S.ymAdd(next.start, -1) : null;
            const canTrim = trimTo && trimTo >= r.start && (!r.end || r.end > trimTo);
            return `<tr>
            <td>${esc(S.ymLabel(r.start))}${r.end && r.end !== r.start ? ' → ' + esc(S.ymLabel(r.end)) : (r.end ? '' : ' → open')}</td>
            <td class="num">${Math.round(parseFloat(r.pct) || 0)}%</td>
            <td class="note-txt">${esc(r.status || '')}${r.type ? ' · ' + esc(r.type) : ''}</td>
            <td class="note-txt">${esc((r.note || '').slice(0, 60))}</td>
            <td style="white-space:nowrap"><button class="btn btn-ghost" style="padding:4px 10px;font-size:11px" data-dup-edit="${esc(r.id)}">Edit</button>${canTrim ? ` <button class="btn btn-ghost" style="padding:4px 10px;font-size:11px" data-dup-trim="${esc(r.id)}" data-to="${esc(trimTo)}" title="Set this row's end to ${esc(S.ymLabel(trimTo))}, so it hands over to the row starting ${esc(S.ymLabel(next.start))}">End before next → ${esc(S.ymLabel(trimTo))}</button>` : ''} <button class="btn btn-ghost" style="padding:4px 10px;font-size:11px;color:#8f2418" data-dup-del="${esc(r.id)}">Delete</button></td>
          </tr>`; }).join('')}
          </tbody></table>
        </div>`).join('')}
      </div>
    </details>`;
  }

  /* Awarded in the fee tool, still Pursuit · Opportunity in staffing. Those
     rows drop out of firm bandwidth and read as pursuit exposure, so the
     staffing picture lags every award. One button brings them all across;
     unfold to untick a row or see why a row is left for a person. */
  function awardSectionHtml() {
    const groups = S.awardMismatches();
    if (!groups.length) return '';
    const rows = groups.reduce((n, g) => n + g.rows.length, 0);
    const doable = groups.reduce((n, g) => n + g.rows.filter(r => r.action !== 'review' && !state.awardSkip.has(r.alloc.id)).length, 0);
    const win = (a) => S.ymLabel(a.start) + (a.end && a.end !== a.start ? ' – ' + S.ymLabel(a.end) : (a.end ? '' : ' → open'));
    const ACT = {
      award: '<span class="mv-chip" style="background:#e7f0ee;color:#0E7C7B;font-weight:700">→ Active · Awarded</span>',
      remove: '<span class="mv-chip" style="background:#fbe9ea;color:#b3151b;font-weight:700" title="This person already holds an awarded row on the project covering these months — flipping this one would count them twice">remove — left behind</span>',
      review: '<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700" title="An awarded row for this person overlaps part of this window — edit one of them by hand">review by hand</span>',
    };
    return `<details id="award-roll" ${state.awardOpen ? 'open' : ''} style="background:#fff;border:1px solid rgba(37,39,58,0.12);border-left:4px solid var(--sav-teal);margin-bottom:14px">
      <summary style="list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:11px 16px">
        <span style="font-family:var(--font-display);font-weight:700;font-size:13px;color:var(--sav-navy)">🏆 Awarded projects still staffed as pursuit</span>
        <span class="mv-chip" style="background:var(--sav-teal);color:#fff;font-weight:800">${groups.length} project${groups.length === 1 ? '' : 's'} · ${rows} row${rows === 1 ? '' : 's'}</span>
        <span class="grow"></span>
        <span class="note-txt">click to review</span>
        <button class="btn btn-primary" id="award-all" style="padding:5px 12px;font-size:12px" ${doable ? '' : 'disabled'}>Update ${doable} row${doable === 1 ? '' : 's'} to awarded</button>
      </summary>
      <div style="padding:0 16px 12px">
        <div class="note-txt" style="margin:0 0 8px">These projects are Won, Active or Closed in the fee tool, but their staffing rows are still Pursuit · Opportunity, so firm bandwidth leaves them out. <b>Update</b> sets them to Active · Awarded. A pursuit row whose person already has an awarded row covering the same months is removed instead, so they are not counted twice. Untick anything you want to leave as it is.</div>
        ${groups.map(g => `<div style="border-bottom:1px dashed rgba(37,39,58,0.12);padding:8px 0">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px">
            <span style="font-weight:600">${esc(g.project)}</span>
            <span class="mv-chip" style="background:#e7f0ee;color:#0E7C7B;font-weight:700">${esc(STORE.STATUS_LABELS[g.status] || g.status)} in the fee tool</span>
          </div>
          <table class="dt" style="max-width:860px"><thead><tr><th style="width:28px"></th><th>Person</th><th>Window</th><th class="num">%</th><th>Now</th><th>Will become</th><th></th></tr></thead><tbody>
          ${g.rows.map(r => { const a = r.alloc; const p = S.getPerson(a.personId) || {}; return `<tr>
            <td>${r.action === 'review' ? '' : `<input type="checkbox" data-award-tick="${esc(a.id)}" ${state.awardSkip.has(a.id) ? '' : 'checked'}>`}</td>
            <td>${esc(p.name || a.personName || a.personId)}</td>
            <td>${esc(win(a))}</td>
            <td class="num">${Math.round(parseFloat(a.pct) || 0)}%</td>
            <td class="note-txt">${esc(a.status || '')}${a.type ? ' · ' + esc(a.type) : ''}</td>
            <td>${ACT[r.action]}${r.firm ? `<div class="vmini">awarded row: ${esc(win(r.firm))} at ${Math.round(parseFloat(r.firm.pct) || 0)}%</div>` : ''}</td>
            <td><button class="btn btn-ghost" style="padding:4px 10px;font-size:11px" data-award-edit="${esc(a.id)}">Edit</button></td>
          </tr>`; }).join('')}
          </tbody></table>
        </div>`).join('')}
      </div>
    </details>`;
  }
  function wireAward() {
    const roll = $('#award-roll'); if (!roll) return;
    roll.ontoggle = () => { state.awardOpen = roll.open; };
    $$('#award-roll [data-award-tick]').forEach(cb => cb.onchange = () => { if (cb.checked) state.awardSkip.delete(cb.dataset.awardTick); else state.awardSkip.add(cb.dataset.awardTick); renderAllocations(); });
    $$('#award-roll [data-award-edit]').forEach(b => b.onclick = () => openAllocModal(b.dataset.awardEdit));
    const all = $('#award-all');
    if (all) all.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      const ids = [];
      S.awardMismatches().forEach(g => g.rows.forEach(r => { if (r.action !== 'review' && !state.awardSkip.has(r.alloc.id)) ids.push(r.alloc.id); }));
      if (!ids.length) return;
      const res = S.markAwarded(ids);
      P.renderAll();
      const bits = [];
      if (res.awarded) bits.push(res.awarded + ' row' + (res.awarded === 1 ? '' : 's') + ' set to Active · Awarded');
      if (res.removed) bits.push(res.removed + ' left-behind pursuit row' + (res.removed === 1 ? '' : 's') + ' removed');
      if (res.skipped) bits.push(res.skipped + ' skipped (not your project)');
      P.toast((bits.join(', ') || 'Nothing changed') + '.');
    };
  }

  function bridgeSectionHtml() {
    /* NOTE: `gaps` stays the FULL cached list. Every data-bridge-* attribute
       below carries an index into it, and the click handlers read
       bridgeGapsCached()[i] — filtering this array would silently point every
       Confirm button at the wrong row. Dismissed rows are skipped inside the
       map instead, the same way inline top-ups are. */
    const gaps = bridgeGapsCached();
    if (!gaps.length) return '';
    const dropped = gaps.filter(g => g.dismissed);
    const inline = new Set(Object.values(inlineTopUpIndex()));
    const isHidden = (g, i) => inline.has(i) || !!g.dismissed;
    if (gaps.every(isHidden) && !dropped.length) return '';
    // ---- roll-up stats: the whole story while the card is collapsed ----
    const shown = gaps.filter((g, i) => !isHidden(g, i));
    const nOpen = shown.filter(g => g.open).length;
    const nNew = shown.filter(g => !g.open && g.isNew).length;
    const nLinked = shown.filter(g => !g.open && !g.isNew).length;
    const nSigned = shown.filter(g => g.via === 'direct' && !g.pursuit && !g.possibleDupFee).length;
    const nPursuit = shown.filter(g => g.pursuit).length;
    const nDup = shown.filter(g => g.possibleDupFee).length;
    const fteMo = Math.round(shown.reduce((s2, g) => s2 + (parseFloat(g.totalNeedFteMo) || 0), 0) * 10) / 10;
    const nProj = new Set(shown.map(g => g.project)).size;
    const stat = (n, label, bg, fg, title) => n ? `<span class="mv-chip" style="background:${bg};color:${fg};font-weight:700" title="${esc(title || '')}">${n} ${label}</span>` : '';
    const segRow = (sg) => `<tr><td>${esc(S.ymLabel(sg.start))}${sg.start !== sg.end ? ' → ' + esc(S.ymLabel(sg.end)) : ''}</td><td class="num">${sg.want}%</td><td class="num">${sg.have ? sg.have + '%' : '—'}</td><td class="num" style="font-weight:800;color:var(--sav-teal)">+${sg.need}%</td></tr>`;
    const rosterOptions = S.listPeople().map(p => `<option value="${esc(p.name)}">`).join('');
    const gapCard = (g, i) => `<details style="border-bottom:1px dashed rgba(37,39,58,0.12)">
        <summary style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 4px;cursor:pointer">
          <b>${g.open ? 'Open role: ' + esc(g.roleTitle) : esc(g.resource)}</b><span class="note-txt">on</span><span style="font-weight:600">${P.pLbl(g.project, g.client)}</span>
          ${g.open
            ? '<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700">unstaffed — needs a name</span>'
            : (g.isNew
              ? '<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700">not on the roster — map or create below</span>'
              : `<span class="mv-chip" style="background:#e7f0ee;color:#0E7C7B;font-weight:700">links to existing: ${esc(g.person.name)}</span>`)}
          ${g.topUp ? `<span class="mv-chip" style="background:#e7eef0">${g.open ? 'partially covered by matching titles' : 'top-up — partial allocation exists'}</span>` : ''}
          ${g.pursuit ? `<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700" title="Not signed yet — accepting creates pursuit rows (shown hatched, counted only when “include pursuits” is on)">pursuit · ${esc((STORE.STATUS_LABELS || {})[g.status] || g.status || 'unsigned')}</span>` : g.via === 'direct' && !g.possibleDupFee ? '<span class="mv-chip" style="background:#fbe9ea;color:#b3151b;font-weight:700">signed project — nobody staffed yet</span>' : ''}
          ${g.possibleDupFee ? `<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700" title="Two fee-tool records appear to describe this same work — check Projects Index and archive or merge the spare before staffing against it (its revenue may also double-count).">⚠ from fee record “${esc(g.possibleDupFee)}” — possible duplicate of the linked one</span>` : ''}
          ${g.rating ? `<span class="mv-chip" style="background:${g.rating <= 1 ? '#e7f0ee' : g.rating <= 4 ? '#eef1f3' : '#f5f4f1'};color:${g.rating <= 1 ? '#0E7C7B' : g.rating <= 4 ? '#4a5560' : '#8a8f98'};font-weight:700" title="Projection rating of the linked fee project. 1 = booked, 2-4 = weighted pipeline, 5-7 = low likelihood — a rating 5-7 naming someone is rarely a staffing decision.">rating ${g.rating}</span>` : ''}
          ${g.lead ? `<span class="mv-chip" style="background:#f4f2ef;color:#4a5560" title="Revenue leader on the linked fee project — who to ask whether this is real">${esc(g.lead)}</span>` : ''}
          <span class="note-txt">· ${esc(g.roles.join(', '))} · ${g.totalNeedFteMo} FTE-mo missing</span>
        </summary>
        <div style="padding:4px 4px 12px">
          ${g.via !== 'mapped' && g.via !== 'direct' ? '<div class="note-txt" style="color:#8a6d00;margin-bottom:6px">≈ this project’s fee link is auto-matched, not confirmed — verify it in Mapping before creating allocations from it.</div>' : ''}
          <table class="dt" style="max-width:520px"><thead><tr><th>Window</th><th class="num">Contract</th><th class="num">${g.open ? 'Covered (matching titles)' : 'Already staffed'}</th><th class="num">Will create</th></tr></thead><tbody>${g.segments.map(segRow).join('')}</tbody></table>
          <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="note-txt" style="font-weight:700">Assign to:</span>
            <input list="bridge-people" data-bridge-name="${i}" value="${g.open ? '' : esc(g.person ? g.person.name : g.resource)}" placeholder="${g.open ? 'Who takes this role? Type a name…' : 'Change to map onto someone else…'}" style="padding:8px 10px;border:1px solid rgba(37,39,58,0.3);font-size:13px;min-width:240px">
            <span class="note-txt" data-bridge-hint="${i}"></span>
          </div>
          ${!g.open && g.isNew ? `<div class="note-txt" style="margin-top:4px">Contract says “${esc(g.resource)}” — if that's a nickname or old spelling of someone already on the roster, type their roster name above and the mapping is saved for every future contract.</div>` : ''}
          <div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-primary" style="padding:8px 16px;font-size:12px" data-bridge-apply="${i}">Confirm — create ${g.segments.length} allocation${g.segments.length === 1 ? '' : 's'}</button>
            <span class="note-txt">or</span>
            <input data-bridge-why="${esc(g.key)}" placeholder="Why not? e.g. pursuit died, never going to staff" style="padding:7px 10px;border:1px solid rgba(37,39,58,0.3);font-size:12px;min-width:250px">
            <button class="btn btn-ghost" style="padding:8px 14px;font-size:12px" data-bridge-dismiss="${esc(g.key)}" title="Take this off the list without creating anything. Recorded with your name and reason, and reopenable from the dismissed roll-up.">✕ Not staffing this</button>
          </div>
        </div>
      </details>`;
    // ---- grouped: the list reads by client, revenue leader or project ----
    const groupKeyOf = (g) => state.bridgeGroup === 'lead' ? (g.lead || 'No revenue leader') : state.bridgeGroup === 'project' ? (S.projectLabel(g.project, g.client).name || g.project) : (g.client || S.projectLabel(g.project, g.client).client || 'No client');
    const groups = {};
    gaps.forEach((g, i) => { if (isHidden(g, i)) return; const k = groupKeyOf(g); (groups[k] = groups[k] || []).push(i); });
    const groupOrder = Object.keys(groups).sort((a, b) => a.localeCompare(b));
    const byUrgency = (i, j) => { const a = gaps[i], b = gaps[j]; return (a.pursuit ? 1 : 0) - (b.pursuit ? 1 : 0) || (parseFloat(b.totalNeedFteMo) || 0) - (parseFloat(a.totalNeedFteMo) || 0); };
    const groupHtml = (k) => {
      const idx = groups[k].slice().sort(byUrgency);
      const items = idx.map(i => gaps[i]);
      const fte = Math.round(items.reduce((t, g) => t + (parseFloat(g.totalNeedFteMo) || 0), 0) * 10) / 10;
      const projs = new Set(items.map(g => g.project)).size, signed = items.filter(g => !g.pursuit).length, purs = items.length - signed;
      const leads = state.bridgeGroup === 'lead' ? '' : [...new Set(items.map(g => g.lead).filter(Boolean))].join(', ');
      const open = state.bridgeGroupsOpen.has(k);
      return `<details class="bridge-group" data-bgroup-key="${esc(k)}" ${open ? 'open' : ''} style="border:1px solid rgba(37,39,58,0.12);margin:8px 0;background:#fcfcfb">
        <summary style="list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 12px;background:#f4f6f7">
          <span style="font-size:10px;color:var(--sav-steel);display:inline-block;transition:transform .15s;${open ? 'transform:rotate(90deg)' : ''}">▶</span>
          <b style="font-family:var(--font-display);font-size:13px;color:var(--sav-navy)">${esc(k)}</b>
          <span class="mv-chip" style="background:var(--sav-navy);color:#fff;font-weight:800">${items.length} item${items.length === 1 ? '' : 's'}${state.bridgeGroup === 'project' ? '' : ' · ' + projs + ' project' + (projs === 1 ? '' : 's')}</span>
          <span class="mv-chip" style="background:#e7f0ee;color:#0E7C7B;font-weight:700">${fte} FTE-mo</span>
          ${signed ? `<span class="mv-chip" style="background:#fbe9ea;color:#b3151b;font-weight:700">${signed} signed</span>` : ''}
          ${purs ? `<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700">${purs} pursuit${purs === 1 ? '' : 's'}</span>` : ''}
          ${leads ? `<span class="note-txt">· ${esc(leads)}</span>` : ''}
        </summary>
        <div style="padding:0 10px 4px">${idx.map(i => gapCard(gaps[i], i)).join('')}</div>
      </details>`;
    };
    const seg = (key, label) => `<button type="button" class="seg-btn ${state.bridgeGroup === key ? 'active' : ''}" data-bgroup="${key}">${label}</button>`;
    const groupBar = `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 0 8px">
        <span class="note-txt" style="font-weight:700">Group by</span>
        <div class="seg-toggle" role="group" aria-label="Group the contract staffing by">${seg('client', 'Client')}${seg('lead', 'Revenue leader')}${seg('project', 'Project')}</div>
        <span class="grow"></span>
        <a href="#" class="note-txt" data-bgroups="open" style="font-weight:700">Expand all</a><a href="#" class="note-txt" data-bgroups="close" style="font-weight:700">Collapse all</a>
      </div>`;
    return `<details id="bridge-roll" ${state.bridgeOpen ? 'open' : ''} style="background:#fff;border:1px solid rgba(37,39,58,0.12);border-left:4px solid var(--sav-teal);margin-bottom:14px">
      <summary style="list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:11px 16px">
        <span id="bridge-caret" style="font-size:10px;color:var(--sav-steel);transition:transform .15s;display:inline-block;${state.bridgeOpen ? 'transform:rotate(90deg)' : ''}">▶</span>
        <span style="font-family:var(--font-display);font-weight:700;font-size:13px;color:var(--sav-navy)">🤝 Contract staffing to be allocated</span>
        <span class="mv-chip" style="background:var(--sav-navy);color:#fff;font-weight:800">${shown.length} item${shown.length === 1 ? '' : 's'} · ${nProj} project${nProj === 1 ? '' : 's'}</span>
        <span class="mv-chip" style="background:#e7f0ee;color:#0E7C7B;font-weight:700" title="Total contract staffing not yet reflected in the matrix, in full-time-equivalent months">${fteMo} FTE-mo missing</span>
        ${stat(nOpen, 'open role' + (nOpen === 1 ? '' : 's'), '#fdf3d7', '#8a6d00', 'Unstaffed contract slots that need a name')}
        ${stat(nNew, 'not on roster', '#fdf3d7', '#8a6d00', 'Contract names that don’t match anyone here — map the nickname or create them')}
        ${stat(nLinked, 'ready to confirm', '#e7f0ee', '#0E7C7B', 'Contract names that already resolve to a roster person — one click each')}
        ${stat(nSigned, 'signed · nobody staffed', '#fbe9ea', '#b3151b', 'Won projects with zero matrix staffing — the most urgent kind')}
        ${stat(nPursuit, 'from pursuits', '#fdf3d7', '#8a6d00', 'Priced but unsigned — accepted as pursuit rows, hatched in the grids')}
        ${stat(nDup, 'possible dup ⚠', '#fdf3d7', '#8a6d00', 'Demand from a fee record that may duplicate another — check before staffing')}
        <span class="grow"></span>
        <span class="note-txt" id="bridge-roll-hint">${state.bridgeOpen ? 'click to roll up' : 'click to review'}</span>
      </summary>
      <div style="padding:0 16px 12px">
      <div class="note-txt" style="margin:0 0 6px">Every under-covered contract role — named people AND open slots. Review the segments, adjust the name if it maps to someone already here (nicknames count — the link is remembered), then confirm. Nothing is created without your OK.</div>
      <datalist id="bridge-people">${rosterOptions}</datalist>
      ${groupBar}
      ${groupOrder.map(groupHtml).join('')}
      ${dropped.length ? `<details style="margin-top:10px;border-top:1px solid rgba(37,39,58,0.12);padding-top:8px">
        <summary style="cursor:pointer;font-size:12px;color:var(--sav-steel)">${dropped.length} dismissed — not being staffed <span class="note-txt">· click to review or put back</span></summary>
        <table class="dt" style="margin-top:6px"><thead><tr><th>Who / role</th><th>Project</th><th>Reason</th><th>By</th><th></th></tr></thead><tbody>
        ${dropped.map(g => `<tr>
          <td>${g.open ? 'Open: ' + esc(g.roleTitle) : esc(g.resource)}</td>
          <td>${P.pLbl(g.project, g.client)}</td>
          <td class="note-txt">${esc((g.dismissed && g.dismissed.reason) || '—')}</td>
          <td class="note-txt">${esc((g.dismissed && g.dismissed.by) || '')}${g.dismissed && g.dismissed.at ? ' · ' + esc(String(g.dismissed.at).slice(0, 10)) : ''}</td>
          <td><button class="btn btn-ghost" style="padding:4px 10px;font-size:11px" data-bridge-restore="${esc(g.key)}">Put back</button></td>
        </tr>`).join('')}
        </tbody></table>
      </details>` : ''}
      </div>
    </details>`;
  }

  function wireBridge() {
    const root = $('#p-allocations');
    if (!root) return;
    // Roll-up state survives re-renders (every allocation edit re-renders the tab).
    const dr = $('#dup-roll'); if (dr) dr.ontoggle = () => { state.dupOpen = dr.open; };
    $$('#p-allocations [data-bgroup]').forEach(b => b.onclick = () => { state.bridgeGroup = b.dataset.bgroup; state.bridgeGroupsOpen = new Set(); renderAllocations(); });
    $$('#p-allocations .bridge-group').forEach(d => d.ontoggle = () => { const k = d.dataset.bgroupKey; if (d.open) state.bridgeGroupsOpen.add(k); else state.bridgeGroupsOpen.delete(k); const c = d.querySelector('summary > span'); if (c) c.style.transform = d.open ? 'rotate(90deg)' : ''; });
    $$('#p-allocations [data-bgroups]').forEach(a => a.onclick = (e) => { e.preventDefault(); const all = $$('#p-allocations .bridge-group').map(d => d.dataset.bgroupKey); state.bridgeGroupsOpen = new Set(a.dataset.bgroups === 'open' ? all : []); renderAllocations(); });
    const roll = $('#bridge-roll');
    if (roll) roll.ontoggle = () => {
      state.bridgeOpen = roll.open;
      const c = $('#bridge-caret'); if (c) c.style.transform = roll.open ? 'rotate(90deg)' : '';
      const h = $('#bridge-roll-hint'); if (h) h.textContent = roll.open ? 'click to roll up' : 'click to review';
    };
    $$('#p-allocations [data-bridge-name]').forEach(inp => inp.oninput = () => {
      const hint = $(`#p-allocations [data-bridge-hint="${inp.dataset.bridgeName}"]`);
      if (!hint) return;
      const v = inp.value.trim();
      if (!v) { hint.textContent = ''; return; }
      const hit = S.listPeople().find(p => S.namesMatch(p.name, v));
      const pool = /\bpool/i.test(v);
      hint.innerHTML = hit
        ? `→ links to existing <b style="color:#0E7C7B">${esc(hit.name)}</b>${hit.isPool ? ' (shared pool)' : ''}`
        : `→ will create <b style="color:#8a6d00">NEW ${pool ? 'shared POOL — several people can bill toward it' : 'person'}</b>`;
    });
    $$('#p-allocations [data-bridge-apply]').forEach(b => b.onclick = () => {
      const i = +b.dataset.bridgeApply;
      const g = bridgeGapsCached()[i];
      if (!g) return;
      const inp = $(`#p-allocations [data-bridge-name="${i}"]`);
      let typed = inp ? inp.value.trim() : '';
      if (!typed) {
        if (g.open) { P.toast('Type a name for this open role first — nothing was created.'); if (inp) inp.focus(); return; }
        typed = g.resource;
      }
      const hit = S.listPeople().find(p => S.namesMatch(p.name, typed));
      const personId = hit ? hit.id : S.personIdForName(typed);
      const personName = hit ? hit.name : typed;
      g.segments.forEach(sg => {
        S.saveAllocation({
          personId, personName,
          feeId: g.feeId, project: g.project, client: g.client,
          status: g.pursuit ? 'Pursuit' : 'Active', type: g.pursuit ? 'Opportunity' : 'Awarded',
          start: sg.start, end: sg.end, pct: sg.need,
          // ties the row back to the contract slot/name it satisfies, so the
          // gap clears even when the assignee differs from the contract label
          contractRole: g.open ? g.roleTitle : undefined,
          contractResource: g.open ? undefined : g.resource,
          contract: { pct: sg.need, want: sg.want, have: sg.have, start: sg.start, end: sg.end },
          note: (g.open ? `Open contract role staffed`
            : (g.topUp ? `Contract top-up (matrix had ${sg.have}%, contract ${sg.want}%)` : `From contract staffing`)) + ` · ${g.roles.join(', ')}`,
        });
      });
      // Contract name ≠ roster name (nickname, spelling drift)? Remember the
      // mapping so every future contract naming them resolves automatically.
      if (!g.open && g.resource) {
        const per = S.getPerson(personId);
        if (per && !S.namesMatch(per.name, g.resource)) S.setPersonAlias(g.resource, personId);
      }
      P.toast(`Created ${g.segments.length} allocation${g.segments.length === 1 ? '' : 's'} for ${personName}`);
      P.renderCounts(); renderAllocations();
    });
    $$('#p-allocations [data-dup-edit]').forEach(b => b.onclick = () => openAllocModal(b.dataset.dupEdit));
    $$('#p-allocations [data-dup-trim]').forEach(b => b.onclick = () => {
      const a = S.listAllocations().find(x => x.id === b.dataset.dupTrim); if (!a) return;
      S.saveAllocation(Object.assign({}, a, { end: b.dataset.to }));
      state._gapsKey = null; P.toast(`Row now ends ${S.ymLabel(b.dataset.to)}.`); P.renderCounts(); renderAllocations();
    });
    $$('#p-allocations [data-dup-del]').forEach(b => b.onclick = () => {
      const id = b.dataset.dupDel;
      const all = S.listAllocations().find(a => a.id === id);
      if (!all) return;
      if (!confirm(`Delete this allocation?\n\n${all.personName || ''} · ${all.project}\n${S.ymLabel(all.start)}${all.end && all.end !== all.start ? ' – ' + S.ymLabel(all.end) : ''} at ${Math.round(parseFloat(all.pct) || 0)}%\n\nThe other row on this project stays.`)) return;
      S.deleteAllocation(id);
      P.toast('Allocation deleted.');
      P.renderCounts(); renderAllocations();
    });
    /* Dismiss — a recorded judgement, not a delete. The row leaves the working
       list and lands in the roll-up with who and why, reopenable any time. */
    $$('#p-allocations [data-bridge-dismiss]').forEach(b => b.onclick = () => {
      const key = b.dataset.bridgeDismiss;
      const why = $(`#p-allocations [data-bridge-why="${CSS.escape(key)}"]`);
      const reason = why ? why.value.trim() : '';
      S.dismissGap(key, reason);
      state._gapsKey = null;                       // force a rebuild of the cache
      P.toast('Taken off the list. Reopen it any time from “dismissed” at the foot of this card.');
      P.renderCounts(); renderAllocations();
    });
    $$('#p-allocations [data-bridge-restore]').forEach(b => b.onclick = () => {
      S.restoreGap(b.dataset.bridgeRestore);
      state._gapsKey = null;
      P.toast('Back on the list.');
      P.renderCounts(); renderAllocations();
    });
    // Inline top-up chips — the same confirm-gated create, anchored on the
    // person's existing allocation row instead of the card.
    $$('#p-allocations [data-inline-topup]').forEach(el => el.onclick = (e) => {
      e.preventDefault();
      const g = bridgeGapsCached()[+el.dataset.inlineTopup];
      if (!g) return;
      const segs = g.segments.map(sg => `  +${sg.need}%  ${S.ymLabel(sg.start)} – ${S.ymLabel(sg.end)}  (contract ${sg.want}%, currently ${sg.have}%)`).join('\n');
      if (!confirm(`The contract staffs ${g.resource} on ${g.project} beyond the current allocation:\n\n${segs}\n\nAdd the difference as ${g.segments.length === 1 ? 'a new allocation row' : g.segments.length + ' new allocation rows'}?`)) return;
      g.segments.forEach(sg => {
        S.saveAllocation({
          personId: g.personId, personName: g.resource,
          feeId: g.feeId, project: g.project, client: g.client,
          status: g.pursuit ? 'Pursuit' : 'Active', type: g.pursuit ? 'Opportunity' : 'Awarded',
          start: sg.start, end: sg.end, pct: sg.need,
          contractResource: g.resource,
          contract: { pct: sg.need, want: sg.want, have: sg.have, start: sg.start, end: sg.end },
          note: `Contract top-up (matrix had ${sg.have}%, contract ${sg.want}%) · ${g.roles.join(', ')}`,
        });
      });
      P.toast(`Added ${g.segments.length} allocation${g.segments.length === 1 ? '' : 's'} for ${g.resource}`);
      P.renderCounts(); renderAllocations();
    });
  }

  /* Leaves-of-absence panel: who's out, until when, and the 1–2 month
     return heads-up. Leaves are ordinary allocations to the special
     "Leaves of Absence" project — this just surfaces their timing. */
  function leaveSectionHtml() {
    const rows = S.leaveStatus().filter(l => l.status !== 'past');
    const chip = (l) => {
      const who = esc(l.person.name);
      if (l.status === 'out') {
        const back = `returns ${esc(S.ymLabel(S.ymAdd(l.end, 1)))}`;
        return l.returningSoon
          ? `<span class="mv-chip" style="background:#fdf3d7;color:#8a6d00;font-weight:700" title="Back within ~${l.monthsToReturn} month${l.monthsToReturn === 1 ? '' : 's'} — line up their next assignment now"><b>${who}</b> · 🔔 ${back} — plan their staffing</span>`
          : `<span class="mv-chip" style="background:#efe6f7;color:#6b3fa0"><b>${who}</b> · out until ${esc(S.ymLabel(l.end))}</span>`;
      }
      return `<span class="mv-chip" style="background:#efe6f7;color:#6b3fa0"><b>${who}</b> · leave starts ${esc(S.ymLabel(l.start))}${l.startingSoon ? ' — reassign their book' : ''}</span>`;
    };
    const body = rows.length
      ? `<div style="display:flex;flex-wrap:wrap;gap:6px">${rows.map(chip).join('')}</div>`
      : `<span class="note-txt">No one is on or headed into a leave. </span>`;
    return `<div style="background:#fff;border:1px solid rgba(37,39,58,0.12);border-left:4px solid #6b3fa0;padding:12px 16px;margin-bottom:14px">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:${rows.length ? '8px' : '0'}">
        <span style="font-family:var(--font-display);font-size:10px;font-weight:800;letter-spacing:0.1em;text-transform:uppercase;color:#6b3fa0">🌴 Leaves of absence</span>
        <span class="grow"></span>
        <button class="btn btn-ghost" id="leave-add" style="padding:4px 10px;font-size:11.5px" title="A leave is an allocation to the special &quot;Leaves of Absence&quot; project at 100% — it blocks the person's capacity for the window">+ Log a leave</button>
      </div>
      ${body}
    </div>`;
  }

  function renderAllocations() {
    const restore = P.keepScroll();
    let list = S.listAllocations().filter(a => S.inView(a.personId));
    const q = state.allocSearch.toLowerCase();
    if (q) list = list.filter(a => (a.project + ' ' + a.client + ' ' + (S.getPerson(a.personId) || {}).name + ' ' + a.note).toLowerCase().includes(q));
    if (state.allocStatus) list = list.filter(a => a.status === state.allocStatus);
    if (state.allocProject) list = list.filter(a => a.project === state.allocProject);
    const pname = (a) => (S.getPerson(a.personId) || {}).name || a.personName || '';
    const SORTERS = {
      client: (a, b) => (a.client || '').localeCompare(b.client || ''),
      project: (a, b) => (a.project || '').localeCompare(b.project || ''),
      person: (a, b) => pname(a).localeCompare(pname(b)),
      status: (a, b) => (a.status || '').localeCompare(b.status || '') || (a.type || '').localeCompare(b.type || ''),
      window: (a, b) => String(a.start || '').localeCompare(String(b.start || '')) || String(a.end || '9999').localeCompare(String(b.end || '9999')),
      pct: (a, b) => (parseFloat(a.pct) || 0) - (parseFloat(b.pct) || 0),
      note: (a, b) => (a.note || '').localeCompare(b.note || ''),
    };
    const srt = SORTERS[state.allocSort.key] || SORTERS.project;
    list.sort((a, b) => (srt(a, b) * state.allocSort.dir) || SORTERS.project(a, b) || SORTERS.person(a, b) || SORTERS.window(a, b));
    const th = (key, label, cls) => `<th class="${cls || ''} sort-th ${state.allocSort.key === key ? 'on' : ''}" data-sort="${key}" title="Sort by ${label.toLowerCase()}${state.allocSort.key === key ? (state.allocSort.dir === 1 ? ' · ascending — click to flip' : ' · descending — click to flip') : ''}">${label}${state.allocSort.key === key ? `<span class="sort-arrow">${state.allocSort.dir === 1 ? '▲' : '▼'}</span>` : ''}</th>`;

    const projOpts = ['<option value="">All projects</option>'].concat(S.distinctProjects().map(p => `<option ${state.allocProject === p ? 'selected' : ''}>${esc(p)}</option>`)).join('');
    const toolbar = `<div class="toolbar">
      <input type="search" id="al-search" placeholder="Filter person, project, client, note…" value="${esc(state.allocSearch)}">
      <select id="al-status"><option value="">All statuses</option><option ${state.allocStatus === 'Active' ? 'selected' : ''}>Active</option><option ${state.allocStatus === 'Pursuit' ? 'selected' : ''}>Pursuit</option></select>
      <select id="al-project">${projOpts}</select>
      <span class="grow"></span>
      <span class="note-txt">Excel round trip &amp; sheet re-import live in <a href="#" data-goto-tab="sources" style="font-weight:700">Data Sources</a></span>
      <button class="btn btn-primary" id="al-add">+ Add allocation</button>
    </div>`;

    let body = '';
    const inlineIdx = inlineTopUpIndex();
    const chipShown = new Set();   // one chip per person×project, on their first row
    list.forEach(a => {
      const person = S.getPerson(a.personId) || { name: a.personId };
      const isP = isPursuitAlloc(a);
      const isLeave = S.isLeaveProject(a.project);
      let chip = '';
      const gi = inlineIdx[a.personId + '|' + a.project];
      if (gi !== undefined && !chipShown.has(gi)) {
        chipShown.add(gi);
        const g = bridgeGapsCached()[gi];
        const sg0 = g.segments[0];
        const label = g.segments.length === 1
          ? `+${sg0.need}% ${S.ymLabel(sg0.start)}${sg0.start !== sg0.end ? '–' + S.ymLabel(sg0.end) : ''}`
          : `+${g.totalNeedFteMo} FTE-mo across ${g.segments.length} windows`;
        chip = ` <a href="#" class="mv-chip" data-inline-topup="${gi}" style="background:#fdf3d7;color:#8a6d00;font-weight:700;text-decoration:none;white-space:nowrap" title="The contract staffs ${esc(g.resource)} beyond what's allocated here — click to add the difference as its own row">⚠ contract ${label} — add?</a>`;
      }
      body += `<tr class="${isP ? 'pursuit-row' : ''}"${isLeave ? ' style="background:#faf7fd"' : ''}>
        <td>${esc(a.client || '—')}</td>
        <td class="pname">${P.pLbl(a.project, a.client)}</td>
        <td>${esc(person.name)}${person.isNewHire ? ' <span class="nh-tag">NH</span>' : ''}${person.isPool ? ' <span class="nh-tag" style="background:#dff0ee;color:#0E7C7B" title="Shared contract pool — several people can bill toward this line">POOL</span>' : ''}</td>
        <td>${isLeave ? '<span class="badge" style="background:#efe6f7;color:#6b3fa0">🌴 Leave</span>' : `<span class="badge ${isP ? 'pursuit' : 'active'}">${esc(a.status)}${a.type === 'Opportunity' ? ' · opp' : ''}</span>`}</td>
        <td>${esc(a.start ? S.ymLabel(a.start) : '—')} – ${esc(a.end ? S.ymLabel(a.end) : '—')}${isLeave && a.end ? ` <span class="vmini" style="color:#6b3fa0">back ${esc(S.ymLabel(S.ymAdd(a.end, 1)))}</span>` : ''}</td>
        <td class="num">${allocU(person, a.pct)}</td>
        <td class="vmini">${P.contractTag(a)}${a.note ? (P.contractTag(a) ? ' ' : '') + esc(a.note) : ''}${chip}</td>
        <td><span class="row-act"><button data-edit="${a.id}">Edit</button><button class="del" data-del="${a.id}">Del</button></span></td>
      </tr>`;
    });
    const table = list.length ? `<table class="dt"><thead><tr>${th('client', 'Client')}${th('project', 'Project')}${th('person', 'Person')}${th('status', 'Status')}${th('window', 'Window')}${th('pct', hrsMode() ? 'Alloc · h/mo' : 'Alloc', 'num')}${th('note', 'Note / decision')}<th></th></tr></thead><tbody>${body}</tbody></table>`
      : `<div class="empty">No allocations match. <a href="#" id="al-clear">Clear filters</a></div>`;
    $('#p-allocations').innerHTML = awardSectionHtml() + P.legacySectionHtml() + dupAllocSectionHtml() + bridgeSectionHtml() + leaveSectionHtml() + toolbar + table;
    wireAward(); wireBridge(); P.wireLegacy('#p-allocations', P.renderAll);
    const la = $('#leave-add');
    if (la) la.onclick = () => openAllocModal(null, { title: 'Log a leave of absence', project: 'Leaves of Absence', client: 'Internal', pct: 100, note: 'Leave of absence' });

    $('#al-search').oninput = searchBox('#al-search', v => { state.allocSearch = v; renderAllocations(); });
    $('#al-status').onchange = (e) => { state.allocStatus = e.target.value; renderAllocations(); };
    $('#al-project').onchange = (e) => { state.allocProject = e.target.value; renderAllocations(); };
    $('#al-add').onclick = () => openAllocModal(null);
    wireGoto('#p-allocations');
    const clr = $('#al-clear'); if (clr) clr.onclick = (e) => { e.preventDefault(); state.allocSearch = state.allocStatus = state.allocProject = ''; renderAllocations(); };
    $$('#p-allocations [data-sort]').forEach(h => h.onclick = () => { const k = h.dataset.sort; if (state.allocSort.key === k) state.allocSort.dir = -state.allocSort.dir; else state.allocSort = { key: k, dir: 1 }; renderAllocations(); });
    $$('#p-allocations [data-edit]').forEach(b => b.onclick = () => openAllocModal(b.dataset.edit));
    $$('#p-allocations [data-del]').forEach(b => b.onclick = () => { const a = S.listAllocations().find(x => x.id === b.dataset.del); if (a && confirm(`Remove ${(S.getPerson(a.personId) || {}).name}'s planned allocation on ${a.project}?\n\nOnly the plan goes — their logged Clockify hours stay.`)) { S.deleteAllocation(b.dataset.del); P.renderAll(); } });
    restore();
  }

  /* ---------- allocation modal ---------- */
  function openAllocModal(id, preset) {
    const a = id ? S.listAllocations().find(x => x.id === id) : null;
    state.editingAlloc = a ? a.id : null;
    $('#am-title').textContent = a ? 'Edit allocation' : (preset && preset.title) || 'Add allocation';
    $('#am-people').innerHTML = S.listPeople().map(p => `<option value="${esc(p.name)}">`).join('');
    /* The project list is the FEE TOOL's projects — "Client — Project", the
       names everyone knows — plus the internal lines (leave, time off, BD,
       overhead). An allocation is keyed on the record it staffs, so there is
       no free-text project any more. */
    const feeChoices = allocFeeChoices();
    const internalChoices = P.viewMode === 'leader' && LEADER() ? [] : S.INTERNAL_ORDER.map(k => S.INTERNAL_LINES[k].label);
    $('#am-projects').innerHTML = feeChoices.map(f => `<option value="${esc(f.label)}" label="${esc(STORE.STATUS_LABELS[(f.p.project || {}).status] || '')}">`).join('')
      + internalChoices.map(l => `<option value="${esc(l)}" label="internal line · no fee project">`).join('');
    $('#am-clients').innerHTML = S.distinctClients().map(c => `<option value="${esc(c)}">`).join('');
    const person = a ? (S.getPerson(a.personId) || {}) : {};
    $('#am-person').value = a ? (person.name || '') : '';
    $('#am-project').value = a ? a.project : '';
    $('#am-client').value = a ? a.client : '';
    $('#am-status').value = a ? a.status : 'Active';
    $('#am-type').value = a ? a.type : 'Awarded';
    $('#am-start').value = a && a.start ? a.start : months()[0];
    $('#am-end').value = a && a.end ? a.end : S.ymAdd(months()[0], 11);
    $('#am-pct').value = a ? a.pct : 25;
    syncPctMax();
    $('#am-note').value = a ? (a.note || '') : '';
    const ct = $('#am-contract');
    if (ct) {
      if (a && (a.contract || a.contractRole || a.contractResource)) {
        const c = a.contract; const win = (x, y) => x ? S.ymLabel(x) + (y && y !== x ? ' – ' + S.ymLabel(y) : '') : '';
        ct.hidden = false;
        ct.innerHTML = `📄 <b>Per the contract:</b> ${c ? `<b>${c.pct}%</b>${c.want && c.want !== c.pct ? ` (of a ${c.want}% contract line${c.have ? `, ${c.have}% was already in the matrix` : ''})` : ''}${c.start ? ' · ' + esc(win(c.start, c.end)) : ''}` : 'accepted from the contract staffing'}${a.contractRole ? ' · role ' + esc(a.contractRole) : ''}${a.contractResource && a.contractResource !== (person.name || '') ? ' · named ' + esc(a.contractResource) : ''}.<div class="vmini" style="margin-top:3px">Changing this row changes the staffing plan only. The contract and the fee are not touched; the contract figure stays on the row so the difference is visible.</div>`;
      } else { ct.hidden = true; ct.innerHTML = ''; }
    }
    if (!a && preset) {   // prefilled add (e.g. "Log a leave")
      if (preset.project != null) $('#am-project').value = preset.project;
      if (preset.person != null) $('#am-person').value = preset.person;
      if (preset.client != null) $('#am-client').value = preset.client;
      if (preset.pct != null) $('#am-pct').value = preset.pct;
      if (preset.note != null) $('#am-note').value = preset.note;
      syncPctMax();
    }
    updateAwardHint();
    $('#alloc-modal').classList.add('open');
  }
  /* The prompt in the modal: the project picked is awarded in the fee tool
     but the row is still marked Pursuit / Opportunity. One click fixes the
     two selects; nothing is saved until Save. */
  function updateAwardHint() {
    const box = $('#am-award'); if (!box) return;
    const pursuit = $('#am-status').value === 'Pursuit' || $('#am-type').value === 'Opportunity';
    let status = '';
    if (pursuit) {
      const fee = allocFeePick($('#am-project').value);
      if (fee) status = (fee.p.project || {}).status || '';
      else if (state.editingAlloc) { const cur = S.listAllocations().find(x => x.id === state.editingAlloc); const p = cur && cur.feeId && STORE.getProject ? STORE.getProject(cur.feeId) : null; status = (p && p.project && p.project.status) || ''; }
    }
    if (!pursuit || !STORE.BOOKED_STATUSES.has(status)) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = `<div style="padding:8px 12px;background:#e7f0ee;border-left:3px solid var(--sav-teal);display:flex;align-items:center;gap:10px;flex-wrap:wrap"><span>🏆 This project is <b>${esc(STORE.STATUS_LABELS[status] || status)}</b> in the fee tool, but this row is still marked as a pursuit.</span><button type="button" class="btn btn-primary" id="am-award-set" style="padding:4px 12px;font-size:12px">Set to Active · Awarded</button></div>`;
    $('#am-award-set').onclick = () => { $('#am-status').value = 'Active'; $('#am-type').value = 'Awarded'; updateAwardHint(); };
  }
  /* A group (Savills Relocation Management) can be staffed past 100%, since
     each 100% is one more head, so the % box allows up to the group limit
     for them and 100% for everyone else. */
  function syncPctMax() {
    const inp = $('#am-pct'); if (!inp) return;
    const nm = ($('#am-person').value || '').trim();
    const person = nm ? (S.listPeople().find(p => S.namesMatch(p.name, nm)) || { name: nm }) : null;
    const max = person ? S.maxPctFor(person) : 100;
    inp.max = String(max);
    const lbl = inp.previousElementSibling;
    if (lbl && lbl.tagName === 'LABEL') lbl.textContent = max > 100 ? `Allocation % (group, up to ${max}%)` : 'Allocation %';
  }
  function closeAllocModal() { $('#alloc-modal').classList.remove('open'); state.editingAlloc = null; }
  /** Fee projects a new allocation may be filed under: every live parent for
      an admin, the leader's own in the leader view. Dead pursuits are left out. */
  function allocFeeChoices() {
    let list = STORE.listProjects().filter(p => !(STORE.isChangeOrder && STORE.isChangeOrder(p)) && !(STORE.isDeadPursuit && STORE.isDeadPursuit(p)) && (p.project || {}).name);
    if (P.viewMode === 'leader' && LEADER()) { const ids = LEADER().scope().feeIds; list = list.filter(p => ids.has(p.id)); }
    if (P.viewMode === 'team') { const ids = new Set(S.viewProjects() || []); list = list.filter(p => ids.has(String(p.id)) && (adminHere() || STORE.userOwnsProject(p, STORE.getCurrentUser()))); }
    const out = list.map(p => ({ id: p.id, p, name: p.project.name, client: p.project.client || '', label: (p.project.client ? p.project.client + ' — ' : '') + p.project.name }));
    // Two fee records with the same client and name (it happens): tell them
    // apart in the list by project number or status, so a pick is unambiguous.
    const count = {}; out.forEach(f => { count[f.label] = (count[f.label] || 0) + 1; });
    out.forEach(f => { if (count[f.label] > 1) f.label += ' · ' + ((f.p.project || {}).projectNumber || STORE.STATUS_LABELS[(f.p.project || {}).status] || (f.p.project || {}).status || f.id.slice(-4)); });
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }
  /** What the person typed in the project box → the fee project it names, if any. */
  function allocFeePick(typed) {
    const v = String(typed || '').trim(); if (!v) return null;
    const list = allocFeeChoices();
    return list.find(f => f.label === v) || list.find(f => f.name === v) || resolveTyped(v, list, ['label', 'name']);
  }
  function saveAllocModal() {
    const name = $('#am-person').value.trim();
    const project = $('#am-project').value.trim();
    if (!name || !project) { UFC_UI.toast('Person and project are required.'); return; }
    // Leaders stay inside their own projects. An admin may edit any
    // allocation from either view — the real sign-in decides, not the
    // leader being impersonated.
    if (P.viewMode === 'leader' && LEADER() && !adminHere()) {
      const sc = LEADER().scope();
      if (!LEADER().allowedProject(sc, project)) { UFC_UI.toast('That is not one of your projects — pick one of yours from the list.'); return; }
      if (state.editingAlloc) { const cur = S.listAllocations().find(x => x.id === state.editingAlloc); if (cur && !(cur.feeId && sc.feeIds.has(cur.feeId))) { UFC_UI.toast('That allocation is on another leader\'s project.'); return; } }
    }
    // The row is keyed on the fee project (or internal line) picked. A row
    // still under an old name may be edited without moving it; a NEW row
    // must land on a real target.
    const fee = allocFeePick(project);
    const target = fee ? { feeId: fee.id } : P.mapTargetFor(project);
    if (!target && !state.editingAlloc) { UFC_UI.toast('Pick a fee project (or an internal line) from the list — every allocation is keyed on one.'); return; }
    const rec = Object.assign({
      id: state.editingAlloc || undefined,
      personId: S.personIdForName(name), personName: name,
      project: fee ? fee.label : project, client: $('#am-client').value.trim() || (fee ? fee.client : (target && target.internal ? 'Internal' : '')),
      status: $('#am-status').value, type: $('#am-type').value,
      start: $('#am-start').value || null, end: $('#am-end').value || null,
      pct: +$('#am-pct').value || 0, note: $('#am-note').value.trim(),
    }, target || {});
    const maxPct = S.maxPctFor(S.listPeople().find(p => S.namesMatch(p.name, name)) || { name });
    if (rec.pct > maxPct) { UFC_UI.toast(maxPct > 100 ? `A group can carry up to ${maxPct}% on one row.` : 'One person tops out at 100% on a row.'); return; }
    try { S.saveAllocation(rec); }
    catch (e) { if (e && e.writeGuard) { UFC_UI.toast(e.message); return; } throw e; }
    const wasEdit = !!state.editingAlloc;
    closeAllocModal(); P.renderAll();
    P.toast(wasEdit ? 'Allocation updated.' : 'Allocation added' + (fee ? ' on ' + fee.label + '.' : '.'));
  }

  // used by the other staffing-*.js files
  Object.assign(P, { renderAllocations, openAllocModal, updateAwardHint, syncPctMax, closeAllocModal, allocFeePick,
    saveAllocModal });
})();
