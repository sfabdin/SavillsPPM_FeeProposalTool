/* ============================================================
   SAVILLS PPM · PPM DIRECTORY — page controller
   ------------------------------------------------------------
   Read-only. Reads directory.json from Intranet / PPM Directory with the
   viewer's own Box sign-in (see directory-data.js for what is in it and
   why), and draws two views of it:
     • Org chart            — anyone in focus: who they report to, their
                              reports, and the projects they are on.
     • Clients & projects   — a client → its awarded projects → the team.
   One search box finds a person, a project or a client.

   ?preview=1 draws the copy that Data Sources built in this browser
   (localStorage 'ppm-dir-preview') instead of the published file, so an
   admin can look before anything reaches the Intranet.
   ============================================================ */
(function () {
  'use strict';
  const D = window.UFC_Directory;
  const root = document.getElementById('dir-root');
  const meta = document.getElementById('dir-meta');
  const PREVIEW = /[?&]preview=1\b/.test(location.search);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const ymTxt = (ym) => { const m = /^(\d{4})-(\d{2})$/.exec(ym || ''); return m ? MON[+m[2] - 1] + ' ' + m[1] : ''; };
  const when = (iso) => { try { return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch (e) { return ''; } };

  const PHONE = () => !!(window.matchMedia && window.matchMedia('(max-width: 820px)').matches);
  let DATA = null;            // the snapshot
  const IDX = { people: {}, projects: {}, clients: {}, reports: {}, projectsOf: {}, clientOfProject: {} };
  const state = { tab: 'org', focus: null, client: null, project: null };

  // ---------- entry ----------
  async function start() {
    const Box = window.UFC_Box;
    if (PREVIEW) {
      // this browser's own preview, or the one saved for tool users — whichever is newer
      let local = null; try { local = JSON.parse(localStorage.getItem('ppm-dir-preview') || 'null'); } catch (e) {}
      let shared = null, sharedErr = null, tok = null;
      if (Box && Box.enabled) { try { tok = await Box.getAccessToken(); } catch (e) {} }
      if (tok) { try { shared = await D.readSharedPreview(); } catch (e) { sharedErr = e; } }
      const pick = [local, shared].filter(Boolean).sort((a, b) => String(b.builtAt || '').localeCompare(String(a.builtAt || '')))[0];
      if (pick) return ready(pick);
      if (!tok && Box && Box.enabled) return signInGate('Sign in to see the preview', 'Use your Savills Box account. The preview is open to people who use the fee and staffing tool.', 'PPM Directory.html?preview=1');
      if (sharedErr && (sharedErr.status === 403 || sharedErr.status === 404)) return gate('You don\'t have access to the preview', 'The preview is kept in the fee and staffing tool\'s Box folder. Ask Sarah to add you, or wait until it is published to the Intranet.');
      return gate('No preview yet', 'Build one from Staffing → Data Sources → PPM Directory → <b>Preview</b>.');
    }
    if (!Box || !Box.enabled) return gate('Box is not connected', 'This page reads the directory from Box. Open it from the hosted app.');
    let tok = null; try { tok = await Box.getAccessToken(); } catch (e) {}
    if (!tok) return signInGate();
    let pub;
    try { pub = await D.readPublished(); }
    catch (e) {
      if (e.status === 401) return signInGate();
      if (e.status === 403 || e.status === 404) return gate('You don\'t have access yet', 'The directory lives in the Box <b>Intranet</b> folder, and your Box account can\'t open it. Ask your Box admin to add you to Intranet.');
      return gate('Couldn\'t load the directory', esc(e.message || e) + '<br><br><button class="btn btn-secondary" onclick="location.reload()">Try again</button>');
    }
    if (!pub.data) return gate('Not published yet', 'The directory hasn\'t been published. An admin publishes it from Staffing → Data Sources → PPM Directory.');
    ready(pub.data);
    // every open of the page is one view on the Change Log (Sarah, 2026-12-16); previews are not views
    D.logView(location.hash.replace(/^#/, '').split('/')[0] || 'org');
  }
  function gate(title, html) { root.innerHTML = `<div class="gate"><h2>${esc(title)}</h2><p>${html}</p></div>`; }
  function signInGate(title, text, back) {
    root.innerHTML = `<div class="gate"><h2>${esc(title || 'Sign in to see the directory')}</h2><p>${esc(text || 'Use your Savills Box account. Anyone who can open the Box Intranet folder can see it.')}</p><button class="btn btn-primary" id="dir-login">Sign in with Box</button></div>`;
    document.getElementById('dir-login').onclick = () => { try { sessionStorage.setItem('ufc_return_to', back || 'PPM Directory.html'); } catch (e) {} window.UFC_Box.login(); };
  }

  function ready(snap) {
    DATA = snap;
    (snap.people || []).forEach(p => { IDX.people[p.id] = p; if (p.managerId) (IDX.reports[p.managerId] = IDX.reports[p.managerId] || []).push(p.id); });
    (snap.projects || []).forEach(j => { IDX.projects[j.id] = j; (j.team || []).forEach(t => { (IDX.projectsOf[t.personId] = IDX.projectsOf[t.personId] || []).push(j.id); }); });
    (snap.clients || []).forEach(c => { IDX.clients[c.id] = c; c.projectIds.forEach(pid => { IDX.clientOfProject[pid] = c.id; }); });
    Object.values(IDX.reports).forEach(a => a.sort((x, y) => IDX.people[x].name.localeCompare(IDX.people[y].name)));
    const st = snap.stats || {};
    meta.innerHTML = `${PREVIEW ? '<b>Preview</b> built ' + esc(when(snap.builtAt)) : 'Updated ' + esc(when(snap.publishedAt || snap.builtAt))} · ${st.people || 0} people · ${st.clients || 0} clients · ${st.projects || 0} active projects`;
    root.innerHTML = `${PREVIEW ? `<div class="preview-bar"><span><b>Preview — not published.</b> This is what the Intranet will see${snap.sharedBy ? ', built by ' + esc(snap.sharedBy) : ''}. Only people who use the fee and staffing tool can open this preview; nothing is on the Intranet until it is published.</span></div>` : ''}
      <div class="dir-search"><input id="dir-q" type="search" autocomplete="off" placeholder="Search people, projects, clients" aria-label="Search a person, project or client"><div class="sr-pop" id="dir-pop" hidden></div></div>
      <nav class="dir-tabs" role="tablist">
        <button data-tab="org" role="tab">Org chart</button>
        <button data-tab="clients" role="tab">Clients &amp; projects</button>
      </nav>
      <section id="dir-view"></section>`;
    root.querySelectorAll('.dir-tabs button').forEach(b => b.onclick = () => go({ tab: b.dataset.tab }));
    wireSearch();
    window.addEventListener('hashchange', fromHash);
    fromHash();
  }

  // ---------- navigation (in the URL, so a view can be linked) ----------
  function go(next) {
    const s = Object.assign({}, state, next);
    let h = '#' + s.tab;
    if (s.tab === 'org' && s.focus) h += '/' + s.focus;
    if (s.tab === 'clients' && s.client) h += '/' + s.client + (s.project ? '/' + s.project : '');
    if (location.hash === h) { Object.assign(state, next); render(); } else location.hash = h;
  }
  function fromHash() {
    const parts = location.hash.replace(/^#/, '').split('/');
    const tab = ['org', 'clients'].includes(parts[0]) ? parts[0] : 'org';
    state.tab = tab;
    if (tab === 'org') state.focus = IDX.people[parts[1]] ? parts[1] : null;
    if (tab === 'clients') { state.client = IDX.clients[parts[1]] ? parts[1] : null; state.project = IDX.projects[parts[2]] ? parts[2] : null; }
    render();
  }
  function render() {
    root.querySelectorAll('.dir-tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
    const v = document.getElementById('dir-view');
    if (state.tab === 'org') v.innerHTML = orgHtml();
    else v.innerHTML = clientsHtml();
    wireView(v);
    loadPhotos(v);
    if (state.tab === 'clients' && state.project) { const el = v.querySelector('[data-proj="' + state.project + '"]'); if (el) el.scrollIntoView({ block: 'center' }); }
  }

  // ---------- pieces ----------
  const COLORS = ['#238291', '#25273A', '#83007E', '#097CE8', '#3AA95C', '#EF6B00', '#D3397F', '#696975'];
  function initials(n) { const w = String(n || '').trim().split(/\s+/); return ((w[0] || '')[0] || '') + (w.length > 1 ? (w[w.length - 1][0] || '') : ''); }
  function avatar(p, size) {
    let h = 0; const s = p.id || p.name || ''; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return `<span class="av av-${size}" style="background:${COLORS[h % COLORS.length]}"${p.photo ? ` data-photo="${esc(p.photo)}"` : ''} aria-hidden="true">${esc(initials(p.name).toUpperCase())}</span>`;
  }
  function personCard(pid, extra) {
    const p = IDX.people[pid]; if (!p) return '';
    const x = extra || {};
    const sub = [p.department, p.location].filter(Boolean).join(' · ');
    return `<div class="pc" data-person="${esc(p.id)}" role="button" tabindex="0">${avatar(p, 'm')}<span style="min-width:0;flex:1"><div class="nm">${esc(p.name)}</div>${p.title ? `<div class="tt">${esc(p.title)}</div>` : ''}${x.role ? `<div class="role">${esc(x.role)}</div>` : ''}${x.when ? `<div class="xx">${esc(x.when)}</div>` : (!x.role && sub ? `<div class="xx">${esc(sub)}</div>` : '')}</span><span class="pc-side">${x.badge ? `<span class="badge">${esc(x.badge)}</span>` : ''}${contact(p, true)}</span></div>`;
  }
  /* Email and Slack — links only, nothing is sent from here. The Slack link opens the person's profile in
     the firm's workspace (Message is one click from there); the ids come from directory-contacts.json. */
  /* Sarah (2026-12-17): open a message in the Slack app, not their profile in a browser.
     slack://user?team=…&id=… opens a direct message in the desktop or phone app; without the app
     installed the click does nothing (only Slack users would click it anyway). */
  function slackHref(p) {
    const team = (DATA && DATA.slackTeam) || (D.CONFIG && D.CONFIG.slackTeam) || '';
    if (!/^T[A-Z0-9]{6,}$/.test(team) || !/^[UW][A-Z0-9]{6,}$/.test(p.slack || '')) return '';
    return 'slack://user?team=' + team + '&id=' + p.slack;
  }
  const SLACK_LOGO = '<svg class="sl-logo" viewBox="0 0 122.8 122.8" aria-hidden="true"><path d="M25.8 77.6c0 7.1-5.8 12.9-12.9 12.9S0 84.7 0 77.6s5.8-12.9 12.9-12.9h12.9v12.9zm6.5 0c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9v32.3c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V77.6z" fill="#E01E5A"/><path d="M45.2 25.8c-7.1 0-12.9-5.8-12.9-12.9S38.1 0 45.2 0s12.9 5.8 12.9 12.9v12.9H45.2zm0 6.5c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H12.9C5.8 58.1 0 52.3 0 45.2s5.8-12.9 12.9-12.9h32.3z" fill="#36C5F0"/><path d="M97 45.2c0-7.1 5.8-12.9 12.9-12.9s12.9 5.8 12.9 12.9-5.8 12.9-12.9 12.9H97V45.2zm-6.5 0c0 7.1-5.8 12.9-12.9 12.9s-12.9-5.8-12.9-12.9V12.9C64.7 5.8 70.5 0 77.6 0s12.9 5.8 12.9 12.9v32.3z" fill="#2EB67D"/><path d="M77.6 97c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9-12.9-5.8-12.9-12.9V97h12.9zm0-6.5c-7.1 0-12.9-5.8-12.9-12.9s5.8-12.9 12.9-12.9h32.3c7.1 0 12.9 5.8 12.9 12.9s-5.8 12.9-12.9 12.9H77.6z" fill="#ECB22E"/></svg>';
  function contact(p, small) {
    const out = [];
    if (p.email) out.push(`<a class="ct${small ? ' sm' : ''}" href="mailto:${esc(p.email)}" title="Email ${esc(p.name)} (${esc(p.email)})" aria-label="Email ${esc(p.name)}">✉${small ? '' : ' Email'}</a>`);
    const sl = slackHref(p);
    if (sl) out.push(`<a class="ct ct-sl${small ? ' sm' : ''}" href="${esc(sl)}" title="Message ${esc(p.name)} in Slack" aria-label="Message ${esc(p.name)} in Slack">${SLACK_LOGO}${small ? '' : ' Slack'}</a>`);
    return out.join(small ? '' : ' ');
  }
  /* Sarah (2026-12-17): someone on no active project is on internal work — "PPM Leadership" for the
     top of the org (President, EVP, Chief / Head of), "PPM Internal" for everyone else. By title, so
     a promotion in BambooHR moves them with no change here. */
  const LEADERSHIP_TITLE = /\bpresident\b|\bchief\b|\bhead of\b/i;
  function internalLabel(p) { return LEADERSHIP_TITLE.test(p.title || '') ? 'PPM Leadership' : 'PPM Internal'; }
  function teamWhen(t) {
    if (t.upcoming) return 'Starts ' + ymTxt(t.start);
    if (t.end) return 'Through ' + ymTxt(t.end);
    return t.start ? 'Since ' + ymTxt(t.start) : '';
  }

  // ---------- org chart ----------
  function roots() { return Object.values(IDX.people).filter(p => !p.offChart && (!p.managerId || !IDX.people[p.managerId])).sort((a, b) => (IDX.reports[b.id] || []).length - (IDX.reports[a.id] || []).length || a.name.localeCompare(b.name)); }
  function orgHtml() {
    const onChart = Object.values(IDX.people).filter(p => !p.offChart);
    if (!onChart.length) return '<div class="empty">The org chart is empty. It comes from the BambooHR pull on Staffing → Data Sources.</div>';
    if (!state.focus) {
      const r = roots();
      // a single top person: start on them
      if (r.length === 1) { state.focus = r[0].id; return orgHtml(); }
      return `<p class="sec-h">Top of the org chart</p><div class="grid">${r.map(p => personCard(p.id, { badge: reportsBadge(p.id) })).join('')}</div>`;
    }
    const p = IDX.people[state.focus];
    const chain = []; const seen = new Set([p.id]); let m = p.managerId;
    while (m && IDX.people[m] && !seen.has(m)) { chain.unshift(IDX.people[m]); seen.add(m); m = IDX.people[m].managerId; }
    const reps = IDX.reports[p.id] || [];
    const mgr = IDX.people[p.managerId];
    const projs = (IDX.projectsOf[p.id] || []).map(id => IDX.projects[id]).sort((a, b) => a.client.localeCompare(b.client) || a.name.localeCompare(b.name));
    const peers = mgr ? (IDX.reports[mgr.id] || []).filter(x => x !== p.id) : [];
    return `<div class="chain"><a data-top="1">Top</a>${chain.map(c => `<span class="sep">›</span><a data-person="${esc(c.id)}">${esc(c.name)}</a>`).join('')}<span class="sep">›</span><b>${esc(p.name)}</b></div>
      <div class="focus">${avatar(p, 'l')}<div>
        <h2>${esc(p.name)}</h2>${p.title ? `<div class="ft">${esc(p.title)}</div>` : ''}
        <div class="fm">${[p.department, p.location].filter(Boolean).map(esc).join(' · ')}${p.offChart ? '<br>Not on the BambooHR org chart.' : ''}
          ${(p.email || slackHref(p)) ? `<br><span class="ct-row">${contact(p, false)}${p.email ? ` <span class="c">${esc(p.email)}</span>` : ''}</span>` : ''}
          ${mgr ? `<br>Reports to <a data-person="${esc(mgr.id)}">${esc(mgr.name)}</a>` : ''}${reps.length ? `<br>${reps.length} direct report${reps.length === 1 ? '' : 's'}` : ''}</div>
        <p class="sec-h" style="margin-top:16px">Projects</p>
        ${projs.length ? `<ul class="plist">${projs.map(j => { const t = j.team.find(x => x.personId === p.id) || {}; return `<li><a data-client="${esc(IDX.clientOfProject[j.id])}" data-project="${esc(j.id)}">${esc(j.name)}</a> <span class="c">· <a data-client="${esc(IDX.clientOfProject[j.id])}" style="font-weight:400;color:#79828C">${esc(j.client)}</a>${t.role ? ' · ' + esc(t.role) : ''}${teamWhen(t) ? ' · ' + esc(teamWhen(t)) : ''}</span></li>`; }).join('')}</ul>` : `<ul class="plist"><li><span style="font-weight:700;color:var(--sav-navy)">${internalLabel(p)}</span></li></ul>`}
      </div></div>
      ${reps.length ? `<p class="sec-h">Reports to ${esc(p.name.split(' ')[0])}</p><div class="grid" style="margin-bottom:22px">${reps.map(id => personCard(id, { badge: reportsBadge(id) })).join('')}</div>` : ''}
      ${peers.length ? `<p class="sec-h">Also reports to ${esc(mgr.name.split(' ')[0])}</p><div class="grid">${peers.map(id => personCard(id, { badge: reportsBadge(id) })).join('')}</div>` : ''}`;
  }
  function reportsBadge(id) { const n = countUnder(id); return n ? n + ' ▸' : ''; }
  const _under = {};
  function countUnder(id) {
    if (id in _under) return _under[id];
    let n = 0; const seen = new Set([id]); const stack = [...(IDX.reports[id] || [])];
    while (stack.length) { const x = stack.pop(); if (seen.has(x)) continue; seen.add(x); n++; (IDX.reports[x] || []).forEach(y => stack.push(y)); }
    return (_under[id] = n);
  }

  // ---------- clients & projects ----------
  function clientsHtml() {
    const cl = DATA.clients || [];
    if (!cl.length) return '<div class="empty">No active projects with people staffed on them yet.</div>';
    if (!state.client) state.client = cl[0].id;
    const c = IDX.clients[state.client];
    const projs = c.projectIds.map(id => IDX.projects[id]);
    const ppl = new Set(); projs.forEach(j => j.team.forEach(t => ppl.add(t.personId)));
    return `<div class="cp"><div class="clist"><input type="search" id="c-filter" placeholder="Filter clients…" aria-label="Filter clients">${cl.map(x => `<div class="ci${x.id === c.id ? ' on' : ''}" data-client="${esc(x.id)}" data-cname="${esc(x.name.toLowerCase())}"><span>${esc(x.name)}</span><span class="n">${x.projectIds.length}</span></div>`).join('')}</div>
      <div><div class="chead"><h2>${esc(c.name)}</h2><p>${projs.length} active project${projs.length === 1 ? '' : 's'} · ${ppl.size} ${ppl.size === 1 ? 'person' : 'people'}</p></div>
      ${projs.map(j => `<div class="proj${j.id === state.project ? ' hl' : ''}" data-proj="${esc(j.id)}"><div class="proj-h"><h3>${esc(j.name)}</h3><span class="chip">${esc(j.status)}</span><span class="meta">${[j.location, j.lead ? 'Lead: ' + j.lead : ''].filter(Boolean).map(esc).join(' · ')}</span></div>
        <div class="grid">${j.team.map(t => personCard(t.personId, { role: t.role, when: teamWhen(t) })).join('')}</div></div>`).join('')}
      </div></div>`;
  }

  function wireView(v) {
    const open = (el) => { go({ tab: 'org', focus: el.dataset.person }); window.scrollTo({ top: 0 }); };
    v.querySelectorAll('a.ct').forEach(a => a.addEventListener('click', (e) => e.stopPropagation()));   // the email link opens mail, not the person
    v.querySelectorAll('[data-person]').forEach(el => {
      el.addEventListener('click', (e) => { e.preventDefault(); open(el); });
      if (el.classList.contains('pc')) el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(el); } });
    });
    v.querySelectorAll('[data-top]').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); const r = roots(); go({ tab: 'org', focus: r.length === 1 ? r[0].id : null }); if (r.length !== 1) { state.focus = null; render(); } }));
    v.querySelectorAll('[data-client]').forEach(el => el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); go({ tab: 'clients', client: el.dataset.client, project: el.dataset.project || null });
      if (el.dataset.project) return;
      // on a phone the client list sits above the projects: jump to the client picked, not the page top
      const h = PHONE() && el.closest('.clist') && document.querySelector('.chead');
      if (h) h.scrollIntoView({ block: 'start' }); else window.scrollTo({ top: 0 });
    }));
    const cf = v.querySelector('#c-filter');
    if (cf) cf.oninput = () => { const q = cf.value.trim().toLowerCase(); v.querySelectorAll('.ci').forEach(el => { el.style.display = !q || el.dataset.cname.includes(q) ? '' : 'none'; }); };
  }

  // ---------- search: a person, a project or a client ----------
  function norm(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
  function searchAll(q) {
    const terms = norm(q).split(/\s+/).filter(Boolean); if (!terms.length) return null;
    const hit = (txt) => { const t = norm(txt); return terms.every(w => t.includes(w)); };
    const starts = (txt) => norm(txt).split(/\s+/).some(w => w.startsWith(terms[0]));
    const rank = (a, b, key) => (starts(b[key]) - starts(a[key])) || a[key].localeCompare(b[key]);
    return {
      people: Object.values(IDX.people).filter(p => hit(p.name + ' ' + p.title + ' ' + p.location)).sort((a, b) => rank(a, b, 'name')).slice(0, 6),
      projects: Object.values(IDX.projects).filter(j => hit(j.name + ' ' + j.client + ' ' + j.location)).sort((a, b) => rank(a, b, 'name')).slice(0, 6),
      clients: Object.values(IDX.clients).filter(c => hit(c.name)).sort((a, b) => rank(a, b, 'name')).slice(0, 6),
      // the group whose NAMES start with what was typed goes first ("north" → the client before people in its office)
      order: [['people', 'name'], ['projects', 'name'], ['clients', 'name']].map(([g, k], i) => ({ g, i, k })),
      starts,
    };
  }
  function wireSearch() {
    const q = document.getElementById('dir-q'), pop = document.getElementById('dir-pop');
    let items = [], order = [], on = -1;   // on = position on screen; order maps it to items
    const pick = (it) => { pop.hidden = true; q.value = ''; if (it.kind === 'person') go({ tab: 'org', focus: it.id }); else if (it.kind === 'project') go({ tab: 'clients', client: IDX.clientOfProject[it.id], project: it.id }); else go({ tab: 'clients', client: it.id, project: null }); window.scrollTo({ top: 0 }); };
    const draw = () => {
      const r = searchAll(q.value);
      if (!r) { pop.hidden = true; return; }
      items = []; let html = '';
      const add = (kind, id, inner) => { items.push({ kind, id }); return `<div class="sr-item" data-i="${items.length - 1}">${inner}</div>`; };
      const named = (g) => r[g].some(x => r.starts(x.name)) ? 1 : 0;
      const groups = ['people', 'projects', 'clients'].sort((a, b) => named(b) - named(a));
      const parts = {};
      if (r.people.length) parts.people = '<div class="sr-grp">People</div>' + r.people.map(p => add('person', p.id, `${avatar(p, 's')}<div><div class="t">${esc(p.name)}</div><div class="s">${esc([p.title, p.location].filter(Boolean).join(' · '))}</div></div>`)).join('');
      if (r.projects.length) parts.projects = '<div class="sr-grp">Projects</div>' + r.projects.map(j => add('project', j.id, `<span class="sr-ic">▦</span><div><div class="t">${esc(j.name)}</div><div class="s">${esc(j.client)} · ${j.team.length} ${j.team.length === 1 ? 'person' : 'people'}</div></div>`)).join('');
      if (r.clients.length) parts.clients = '<div class="sr-grp">Clients</div>' + r.clients.map(c => add('client', c.id, `<span class="sr-ic">${esc((c.name[0] || '?').toUpperCase())}</span><div><div class="t">${esc(c.name)}</div><div class="s">${c.projectIds.length} project${c.projectIds.length === 1 ? '' : 's'}</div></div>`)).join('');
      html = groups.map(g => parts[g] || '').join('');
      pop.innerHTML = html || '<div class="sr-none">No person, project or client matches that.</div>';
      pop.hidden = false; order = [...pop.querySelectorAll('.sr-item')].map(el => +el.dataset.i); on = order.length ? 0 : -1; mark();
      pop.querySelectorAll('.sr-item').forEach(el => el.onmousedown = (e) => { e.preventDefault(); pick(items[+el.dataset.i]); });
      loadPhotos(pop);
    };
    const mark = () => pop.querySelectorAll('.sr-item').forEach((el, i) => el.classList.toggle('on', i === on));
    q.addEventListener('input', draw);
    q.addEventListener('focus', () => { if (q.value.trim()) draw(); });
    q.addEventListener('blur', () => setTimeout(() => { pop.hidden = true; }, 120));
    q.addEventListener('keydown', (e) => {
      if (pop.hidden || !items.length) { if (e.key === 'Escape') q.value = ''; return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); on = (on + 1) % items.length; mark(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); on = (on - 1 + items.length) % items.length; mark(); }
      else if (e.key === 'Enter') { e.preventDefault(); if (on >= 0) pick(items[order[on]]); }
      else if (e.key === 'Escape') { pop.hidden = true; }
    });
  }

  // ---------- headshots: a thumbnail per person, fetched with the viewer's own sign-in ----------
  const PH_KEY = 'ppm-dir-ph:';
  const mem = {}; const waiting = {}; const queue = []; let active = 0;
  function loadPhotos(scope) {
    if (!window.UFC_Box || !window.UFC_Box.enabled) return;
    scope.querySelectorAll('.av[data-photo]').forEach(el => {
      const id = el.dataset.photo; if (el.dataset.done) return;
      const put = (url) => { if (!url) return; el.dataset.done = '1'; el.innerHTML = `<img src="${url}" alt="">`; };
      if (mem[id]) return put(mem[id]);
      let cached = null; try { cached = localStorage.getItem(PH_KEY + id); } catch (e) {}
      if (cached) { mem[id] = cached; return put(cached); }
      if (mem[id] === '') return;   // tried, nothing to show
      (waiting[id] = waiting[id] || []).push(put);
      if (waiting[id].length === 1) { queue.push(id); pump(); }
    });
  }
  function pump() {
    while (active < 4 && queue.length) {
      const id = queue.shift(); active++;
      fetchPhoto(id).then(url => { mem[id] = url || ''; if (url) { try { localStorage.setItem(PH_KEY + id, url); } catch (e) {} } (waiting[id] || []).forEach(f => f(url)); delete waiting[id]; })
        .catch(() => { mem[id] = ''; delete waiting[id]; })
        .finally(() => { active--; pump(); });
    }
  }
  async function fetchPhoto(id) {
    let res = await D.api('/files/' + id + '/thumbnail.jpg?min_width=160&min_height=160');
    if (res.status !== 200) res = await D.api('/files/' + id + '/content');
    if (!res.ok) return '';
    return shrink(await res.blob(), 192);
  }
  async function shrink(blob, size) {
    const bmp = await createImageBitmap(blob);
    const s = Math.min(bmp.width, bmp.height);   // a square from the top-centre: headshots are framed head-up
    const c = document.createElement('canvas'); c.width = c.height = size;
    c.getContext('2d').drawImage(bmp, (bmp.width - s) / 2, Math.max(0, (bmp.height - s) * 0.15), s, s, 0, 0, size, size);
    return c.toDataURL('image/jpeg', 0.82);
  }

  window.UFC_DirectoryPage = { searchAll: (q) => searchAll(q), state };
  start().catch(e => gate('Couldn\'t start', esc(e && e.message || e)));
})();
