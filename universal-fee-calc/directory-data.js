/* ============================================================
   SAVILLS PPM · PPM DIRECTORY — the snapshot, the photos, the file
   ------------------------------------------------------------
   The PPM Directory (PPM Directory.html) is a read-only org chart and
   project view for everyone who can open the Box "Intranet" folder, most of
   whom cannot open the PPM data folder. So the Directory never reads
   projects.json or staff.json. It reads ONE file, directory.json, that the
   tool writes into Intranet / PPM Directory with the signed-in admin's or
   leader's own Box session.

   WHAT GOES IN (Sarah, 2026-12-16)
     • people   — the BambooHR org chart with the hand edits on Data Sources ④:
                  name, title, department, office, who they report to, photo.
     • projects — AWARDED work only (fee status won or active; never a
                  pursuit, never a closed or lost one), with the people staffed
                  on it from Staffing allocations. A change order's people
                  roll up to its parent project.
     • contact  — each person's work email, so a card can open an email to them
                  (the roster's typed or Clockify address, else the firm's pattern).
     • never    — open roles / TBD / pooled rows (they are not people),
                  allocation %, and anything with a dollar or an hour in it.
   (The first cut carried no emails; Sarah asked for an email link on each card.)
   The snapshot is built from an ALLOW-LIST below: a field added to a fee
   record or an allocation later cannot reach the Intranet by accident.

   HEADSHOTS come from Intranet / Visual Assets / Headshots — one
   "Last, First" folder per person with HEADSHOT_<x>_OUTLOOK/WEB/PRINT.jpg.
   Every viewer can open that folder, so the snapshot carries only each
   person's photo FILE ID; the Directory page fetches a thumbnail with the
   viewer's own sign-in. A hand-picked photo (Data Sources) is kept in the
   published file and carried into every later publish.

   NOTHING IS WRITTEN until someone presses Publish on Data Sources. After
   that first publish, staffing and org-chart saves refresh it on their own.
   ============================================================ */
(function () {
  'use strict';

  const CONFIG = {
    // Savills Americas Slack workspace id (from Slack's reply-by-email address, eb-<TEAM>-<USER>-…).
    // Needed for slack://user links, which open a direct message in the Slack app.
    slackTeam: 'TTRCW3BJ9',
    intranetFolderId: '235156806254',   // Box: Intranet
    folderId: '448006119691',           // Box: Intranet / PPM Directory (made by Sarah, 2026-12-16)
    folderName: 'PPM Directory',
    headshotsFolderId: '324605773826',  // Box: Intranet / Visual Assets / Headshots
    fileName: 'directory.json',
    photoRescanDays: 7,                 // the headshot folders are re-listed at most this often (or on demand)
    autoDebounceMs: 20000,
  };
  const SCHEMA = 1;
  const AWARDED = new Set(['won', 'active']);

  // ---------- small helpers ----------
  const str = (v) => String(v == null ? '' : v).trim();
  const ymNow = (d) => (d || new Date()).toISOString().slice(0, 7);
  /** A short, stable id for a key (so the snapshot carries no email addresses). */
  function hid(prefix, key) {
    let h = 5381; const s = String(key || '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return prefix + h.toString(36);
  }
  /* BambooHR test / system records, not people. */
  const NOT_PEOPLE = /^(training|test|demo)\s+(employee|user|account)\b|^savills\b/i;
  /* Staffing rows that are time, not a project. */
  const INTERNAL = /internal|non[- ]?billable|leaves? of absence|business development|^bd\b|\bpto\b|holiday|vacation|training|admin(istration)?$/i;
  function fold(s) { return str(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
  function words(s) { return fold(s).replace(/[^a-z\s-]/g, ' ').replace(/-/g, '').split(/\s+/).filter(Boolean); }
  const compact = (s) => words(s).join('');

  // ---------- the snapshot ----------
  /**
   * build(input) → the directory snapshot. Pure: everything it reads is handed in.
   *   org          { pulledAt, people: { key: { name, legalName, title, department, location, supervisorEmail } } }
   *                (the effective org — BambooHR plus hand edits — i.e. UFC_Staff.orgDb())
   *   roster       [{ id, name, title, active, leftYm, isPool, ... }]   (UFC_Staff.listPeople())
   *   orgMatch     { byOrgEmail: { orgKey: rosterId }, byPerson: { rosterId: orgKey } }
   *   allocations  [{ personId, feeId, start, end, contractRole, projectRole, status, type, pct, ... }]
   *   projects     fee records [{ id, _deleted, project: { name, client, status, location, lead, leadId, projectNumber }, changeOrder }]
   *   isPlaceholder(person) → true for OPEN ROLE / TBD / pooled rows
   *   leaderName(raw) → display name of a project lead
   *   photos       { byPerson: { personId: fileId } }   (from matchPhotos)
   *   contacts     { slackWorkspace, people: { "<name, lower case>": { slack, email } } }
   *                (Main Source / directory-contacts.json — Slack member ids looked up by name)
   *   now          Date (defaults to today)
   *
   * HOW IT STAYS CURRENT (nothing here is a fixed list — every run rebuilds from the live books):
   *   - New hire      → arrives in the BambooHR pull (org-latest.json) → the staffing page takes it and
   *                     saves → auto-publish. They show with initials until a headshot folder exists
   *                     (weekly rescan) and with Email only until the contacts file has their Slack id.
   *   - Project shift → any allocation saved on Staffing → auto-publish (debounced 20 s).
   *   - Which projects show: every staffing row marked Active (not Pursuit) that hasn't ended, on its fee
   *                     record's project (any fee status) or, with no fee record, its own client / project.
   *   - Names: the tool's roster name; BambooHR's is only used to match (by work email, then name).
   *   - Marked as left on the roster (Leaver / left month) → off the org chart and every team on the
   *                     next publish; their reports move up to the next manager still here.
   *   - Removed from BambooHR → gone with the next pull, same path as a new hire.
   */
  function build(input) {
    const o = input || {};
    const orgPeople = (o.org && o.org.people) || {};
    const roster = o.roster || [];
    const match = o.orgMatch || { byOrgEmail: {}, byPerson: {} };
    const isPh = o.isPlaceholder || (() => false);
    const leaderName = o.leaderName || ((v) => str(v));
    const emailFor = o.emailFor || ((rp) => (rp && /@/.test(rp.email || '') ? rp.email : ''));
    const mail = (v) => { const e = str(v).toLowerCase(); return /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/.test(e) ? e : ''; };
    const nowYm = ymNow(o.now);
    // Marked as left on the roster: setPersonLeft sets leftYm AND active:false, so either one means gone —
    // from the day it is marked, not from the month after.
    const gone = (rp) => !!(rp && (rp.active === false || (rp.leftYm && nowYm >= rp.leftYm)));
    const ct = (o.contacts && o.contacts.people) || {};
    const ctFor = (...names) => { for (const n of names) { const c = n && (ct[fold(n).trim()] || ct[words(n).join(' ')]); if (c) return c; } return null; };
    const slackId = (c) => (c && /^[UW][A-Z0-9]{6,}$/.test(str(c.slack)) ? str(c.slack) : '');
    const rosterById = {}; roster.forEach(p => { if (p && p.id) rosterById[p.id] = p; });

    // 0) who on the roster is who in BambooHR. The tool's own match first; then by work email — the
    //    roster's address against the org key or the contacts list — which catches a used name that
    //    differs from the legal one (Liza = Eliza, Eno = Yinuo, Ginger = Virginia).
    const orgForRoster = Object.assign({}, match.byPerson || {});
    const emailToOrg = {};
    Object.keys(orgPeople).forEach(k => {
      const op = orgPeople[k] || {}; if (/@/.test(k)) emailToOrg[k.toLowerCase()] = k;
      const c = ctFor(op.name, op.legalName); if (c && mail(c.email) && !emailToOrg[mail(c.email)]) emailToOrg[mail(c.email)] = k;
    });
    const taken = new Set(Object.values(orgForRoster));
    roster.forEach(rp => {
      if (!rp || !rp.id || orgForRoster[rp.id] || rp.isPool) return;
      const e = mail(rp.email) || mail(emailFor(rp)); const k = e && emailToOrg[e];
      if (k && !taken.has(k)) { orgForRoster[rp.id] = k; taken.add(k); }
    });
    const rosterForOrg = {}; Object.keys(orgForRoster).forEach(rid => { rosterForOrg[orgForRoster[rid]] = rid; });

    // 1) people: everyone on the org chart …
    const people = {}; const idForOrg = {}; const leftIds = {};
    Object.keys(orgPeople).forEach(k => {
      const op = orgPeople[k]; if (!op || !str(op.name)) return;
      if (isPh({ name: op.name }) || NOT_PEOPLE.test(str(op.name))) return;
      const rp = rosterById[rosterForOrg[k] || (match.byOrgEmail || {})[k]];
      if (gone(rp)) { leftIds[k] = true; return; }                     // marked as left on the roster
      const id = hid('p', k); idForOrg[k] = id;
      const c = ctFor(op.name, op.legalName);
      // Sarah (2026-12-17): the name the tool uses, not BambooHR's legal one
      people[id] = { id, name: (str(rp && rp.name) && str(rp.name) !== str(rp.name).toLowerCase() ? str(rp.name) : '') || str(op.name), _bamboo: str(op.name), title: str(op.title), department: str(op.department), location: str(op.location), managerId: '', email: mail((c && c.email) || (/@/.test(k) ? k : (op.email && /@/.test(op.email) ? op.email : emailFor(rp)))), slack: slackId(c), _key: k, _sup: str(op.supervisorEmail).toLowerCase(), _legal: str(op.legalName) };
    });
    // reporting lines; when a manager has left, the line goes up to the next manager still here
    Object.values(people).forEach(p => {
      let sup = p._sup; const seen = new Set();
      while (sup && leftIds[sup] && !seen.has(sup)) { seen.add(sup); sup = str((orgPeople[sup] || {}).supervisorEmail).toLowerCase(); }
      if (sup && idForOrg[sup] && idForOrg[sup] !== p.id) p.managerId = idForOrg[sup];
    });

    // 2) projects. Sarah (2026-12-17): anything ACTIVE in staffing shows, whatever the fee record's
    //    status (a draft fee with an Active · Awarded row still counts). Pursuit rows never show.
    //    A staffing row with no fee record shows under its own client / project text, unless it is
    //    internal time. An awarded fee with nobody actively staffed is counted, not shown.
    const recs = (o.projects || []).filter(r => r && r.id && !r._deleted);
    const recById = {}; recs.forEach(r => { recById[r.id] = r; });
    const parentOf = (id) => { const r = recById[id]; const par = r && r.changeOrder && r.changeOrder.parentId; return par && recById[par] ? par : id; };
    const awarded = {};
    const fromFee = (r) => { const pj = r.project || {}; return { id: hid('j', r.id), name: str(pj.name) || 'Unnamed project', client: str(pj.client) || 'No client named', location: str(pj.location), lead: str(leaderName(pj.leadId || pj.lead)), status: str(pj.status).toLowerCase() === 'won' ? 'Won' : 'Active', team: {} }; };
    const awardedFees = new Set();
    recs.forEach(r => {
      if (r.changeOrder && r.changeOrder.parentId) return;
      if (AWARDED.has(str((r.project || {}).status).toLowerCase()) && str((r.project || {}).name)) awardedFees.add(r.id);
    });
    const deletedIds = new Set((o.projects || []).filter(r => r && r.id && r._deleted).map(r => String(r.id)));
    /** The project an allocation belongs on, or null when it should not show. */
    function projectFor(a) {
      const status = str(a.status).toLowerCase(), type = str(a.type).toLowerCase();
      const fid = a.feeId ? parentOf(String(a.feeId)) : '';
      if (fid && deletedIds.has(fid)) return null;
      const rec = fid && recById[fid];
      const active = status ? status === 'active' : (type ? type === 'awarded' : !!(rec && awardedFees.has(fid)));
      if (!active) return null;
      if (rec) return awarded['f:' + fid] || (awarded['f:' + fid] = fromFee(rec));
      // no fee record: the staffing row's own client / project
      const text = str(a.project); if (!text || INTERNAL.test(text)) return null;
      const parts = text.split(/\s+[—–-]\s+/); const client = str(a.client) || (parts.length > 1 ? parts[0] : '') || 'Other work';
      const name = parts.length > 1 && fold(parts[0]) === fold(client) ? parts.slice(1).join(' — ') : text;
      const key = 'x:' + fold(client) + '|' + fold(name);
      return awarded[key] || (awarded[key] = { id: hid('j', key), name, client, location: '', lead: '', status: 'Active', team: {} });
    }

    // 3) who is on them: allocations that are not over yet, by real people still here
    let skippedPlaceholders = 0;
    (o.allocations || []).forEach(a => {
      if (!a || !a.personId) return;
      const end = str(a.end); if (end && end < nowYm) return;
      const proj = projectFor(a); if (!proj) return;
      const rp = rosterById[a.personId];
      if (!rp) return;                                                 // no roster record: nobody to show
      if (isPh(rp) || rp.isPool || NOT_PEOPLE.test(str(rp.name))) { skippedPlaceholders++; return; }
      if (gone(rp)) return;
      // the person on the directory: their org record when matched, else a roster-only entry
      const orgKey = orgForRoster[a.personId];
      let pid = orgKey && idForOrg[orgKey];
      if (!pid) {
        pid = hid('r', a.personId);
        if (!people[pid]) people[pid] = { id: pid, name: str(rp.name) || 'Unnamed', title: str(rp.title), department: '', location: '', managerId: '', email: mail(emailFor(rp)), offChart: true, _key: 'roster:' + a.personId };
        const c = ctFor(rp.name); if (c) { if (c.email && mail(c.email)) people[pid].email = mail(c.email); people[pid].slack = slackId(c); }
      }
      const role = str(a.contractRole || a.projectRole || a.role);
      const t = proj.team[pid] || (proj.team[pid] = { personId: pid, roles: [], start: '', end: '', open: false });
      if (role && !t.roles.includes(role)) t.roles.push(role);
      const st = str(a.start); if (st && (!t.start || st < t.start)) t.start = st;
      if (!end) t.open = true; else if (!t.end || end > t.end) t.end = end;
    });

    // 4) shape it — allow-listed fields only
    const projects = Object.values(awarded).filter(p => Object.keys(p.team).length).map(p => ({
      id: p.id, name: p.name, client: p.client, location: p.location, lead: p.lead, status: p.status,
      team: Object.values(p.team).map(t => ({ personId: t.personId, role: t.roles.join(' / '), start: t.start, end: t.open ? '' : t.end, upcoming: !!(t.start && t.start > nowYm) }))
        .sort((a, b) => (people[a.personId].name).localeCompare(people[b.personId].name)),
    })).sort((a, b) => a.client.localeCompare(b.client) || a.name.localeCompare(b.name));
    const emptyAwarded = [...awardedFees].filter(fid => { const p = awarded['f:' + fid]; return !p || !Object.keys(p.team).length; }).length;

    const byClient = {};
    projects.forEach(p => { (byClient[p.client] = byClient[p.client] || []).push(p.id); });
    const clients = Object.keys(byClient).sort((a, b) => a.localeCompare(b)).map(name => ({ id: hid('c', name.toLowerCase()), name, projectIds: byClient[name] }));

    const photos = (o.photos && o.photos.byPerson) || {};
    const outPeople = Object.values(people).map(p => {
      const out = { id: p.id, name: p.name, title: p.title, department: p.department, location: p.location, managerId: p.managerId, email: p.email || '', slack: p.slack || '', photo: str(photos[p.id]) };
      if (p.offChart) out.offChart = true;
      return out;
    }).sort((a, b) => a.name.localeCompare(b.name));

    return {
      schema: SCHEMA, kind: 'ppm-directory',
      builtAt: (o.now || new Date()).toISOString(),
      orgPulledAt: str(o.org && o.org.pulledAt),
      slackWorkspace: /^[a-z0-9-]+$/.test(str(o.contacts && o.contacts.slackWorkspace)) ? str(o.contacts.slackWorkspace) : '',
      slackTeam: /^T[A-Z0-9]{6,}$/.test(str(o.contacts && o.contacts.slackTeam)) ? str(o.contacts.slackTeam) : CONFIG.slackTeam,
      people: outPeople, projects, clients,
      stats: { leftOut: Object.keys(leftIds).length, people: outPeople.length, projects: projects.length, clients: clients.length, awardedWithNoTeam: emptyAwarded, openRolesLeftOut: skippedPlaceholders },
    };
  }

  /** The names a person can be matched by (for photos): name, legal name. */
  function personNames(p) { return [p.name, p._legal || p.legalName].filter(Boolean); }

  // ---------- headshots ----------
  const NICK = {
    izzy: 'isabel', isabel: 'izzy', tasia: 'anastasia', anastasia: 'tasia', jay: 'majd', majd: 'jay',
    alli: 'allison', ali: 'allison', allie: 'allison', chris: 'christopher', deb: 'deborah', debbie: 'deborah',
    kathy: 'katherine', kate: 'katherine', ben: 'benjamin', joe: 'joseph', tom: 'thomas', zac: 'zachary', zach: 'zachary',
    jeff: 'jeffrey', alex: 'alexander', vicky: 'victoria', tim: 'timothy', mike: 'michael', fred: 'frederick',
    dan: 'daniel', danny: 'daniel', rob: 'robert', bob: 'robert', bill: 'william', liz: 'elizabeth', beth: 'elizabeth',
    jen: 'jennifer', jenny: 'jennifer', sam: 'samuel', nick: 'nicholas', matt: 'matthew', andy: 'andrew', drew: 'andrew',
  };
  const firstOk = (a, b) => { if (!a || !b) return false; if (a === b) return true; if (a.startsWith(b) || b.startsWith(a)) return Math.min(a.length, b.length) >= 3; return NICK[a] === b || NICK[b] === a || (NICK[a] && NICK[a] === NICK[b]); };
  /** "Last, First" (a headshot folder) → { first, last } as compact lowercase. */
  function splitFolder(name) {
    const m = /^([^,]+),\s*(.+)$/.exec(str(name));
    if (!m) { const w = words(name); return { first: w[0] || '', last: w.slice(1).join('') }; }
    return { first: words(m[2])[0] || '', last: compact(m[1]) };
  }
  /** "First [Middle] Last" → every (first, last-suffix) reading, so "Peggy Shum McElwee" meets "Shum McElwee, Peggy". */
  function readings(full) {
    const w = words(full); if (w.length < 2) return [];
    const out = []; for (let i = 1; i < w.length; i++) out.push({ first: w[0], last: w.slice(i).join('') });
    return out;
  }
  /**
   * matchPhotos(people, folders, overrides) → { byPerson: { personId: fileId }, unmatchedPeople: [id], unusedFolders: [folderId] }
   *   people    [{ id, name, legalName? }]
   *   folders   [{ folderId, name: 'Last, First', fileId }]   (fileId '' when the folder has no usable picture)
   *   overrides { personId: fileId | 'none' }   (picked by hand; 'none' = show initials)
   * A folder goes to a person only when exactly one person fits it and that
   * person fits no other folder as well — a guess is worse than initials.
   */
  function matchPhotos(people, folders, overrides) {
    const ov = overrides || {}; const byPerson = {}; const used = new Set();
    const usable = (folders || []).filter(f => f && f.fileId);
    people.forEach(p => { const v = ov[p.id]; if (v && v !== 'none') { byPerson[p.id] = v; used.add(v); } });
    const free = people.filter(p => !(p.id in ov));
    const score = (p, f) => {
      const ff = splitFolder(f.name); let best = 0;
      personNames(p).forEach(n => readings(n).forEach(r => {
        if (r.last !== ff.last) return;
        if (r.first === ff.first) best = Math.max(best, 3);
        else if (firstOk(r.first, ff.first)) best = Math.max(best, 2);
        else if (r.first[0] === ff.first[0]) best = Math.max(best, 1);
      }));
      return best;
    };
    for (const tier of [3, 2, 1]) {
      const cand = {};   // fileId → [personId]
      const per = {};    // personId → [fileId]
      free.forEach(p => { if (byPerson[p.id]) return; usable.forEach(f => { if (used.has(f.fileId)) return; if (score(p, f) === tier) { (cand[f.fileId] = cand[f.fileId] || []).push(p.id); (per[p.id] = per[p.id] || []).push(f.fileId); } }); });
      Object.keys(cand).forEach(fid => { const ps = cand[fid]; if (ps.length !== 1) return; const pid = ps[0]; if (per[pid].length !== 1 || byPerson[pid]) return; byPerson[pid] = fid; used.add(fid); });
    }
    return {
      byPerson,
      unmatchedPeople: people.filter(p => !byPerson[p.id] && ov[p.id] !== 'none').map(p => p.id),
      unusedFolders: usable.filter(f => !used.has(f.fileId)).map(f => f.folderId),
    };
  }
  /** The picture to use from one person's headshot folder: OUTLOOK (small), else WEB, else any image. */
  function pickHeadshot(files) {
    const imgs = (files || []).filter(f => f && f.type !== 'folder' && /\.(jpe?g|png)$/i.test(f.name || ''));
    return imgs.find(f => /outlook/i.test(f.name)) || imgs.find(f => /web/i.test(f.name)) || imgs[0] || null;
  }

  // ---------- Box I/O (the signed-in session's own token) ----------
  const Box = () => window.UFC_Box;
  async function token() { const B = Box(); const t = B && B.getAccessToken ? await B.getAccessToken() : null; if (!t) { const e = new Error('Sign in to Box first.'); e.status = 401; throw e; } return t; }
  async function api(path, opts) {
    const t = await token();
    const res = await fetch('https://api.box.com/2.0' + path, Object.assign({}, opts || {}, { headers: Object.assign({ Authorization: 'Bearer ' + t }, (opts && opts.headers) || {}) }));
    return res;
  }
  async function listFolder(id) {
    const out = []; let offset = 0;
    for (;;) {
      const res = await api('/folders/' + id + '/items?fields=id,name,type,etag,modified_at&limit=1000&offset=' + offset);
      if (!res.ok) { const e = new Error('Box ' + res.status + ' listing folder ' + id); e.status = res.status; throw e; }
      const j = await res.json(); (j.entries || []).forEach(x => out.push(x));
      offset += (j.entries || []).length; if (!j.entries || !j.entries.length || offset >= (j.total_count || 0)) break;
    }
    return out;
  }
  /** Every person's headshot folder with the picture chosen from it. ~one call per person: run on demand or weekly. */
  async function scanHeadshots(onProgress) {
    const top = (await listFolder(CONFIG.headshotsFolderId)).filter(e => e.type === 'folder' && !/^[_@]/.test(e.name));
    const out = []; let i = 0;
    const worker = async () => { while (i < top.length) { const f = top[i++];
      try { const pick = pickHeadshot(await listFolder(f.id)); out.push({ folderId: f.id, name: f.name, fileId: pick ? pick.id : '', fileName: pick ? pick.name : '' }); }
      catch (e) { out.push({ folderId: f.id, name: f.name, fileId: '', error: String(e.status || e.message) }); }
      if (onProgress) onProgress(out.length, top.length); } };
    await Promise.all([worker(), worker(), worker(), worker(), worker()]);
    return { scannedAt: new Date().toISOString(), folders: out.sort((a, b) => a.name.localeCompare(b.name)) };
  }
  /** The published file: { file: {id, etag}, data } or { file: null } when nothing has been published. */
  async function readPublished() {
    const items = await listFolder(CONFIG.folderId);
    const f = items.find(e => e.type === 'file' && e.name === CONFIG.fileName);
    if (!f) return { file: null, data: null };
    const res = await api('/files/' + f.id + '/content');
    if (!res.ok) { const e = new Error('Box ' + res.status + ' reading ' + CONFIG.fileName); e.status = res.status; throw e; }
    return { file: { id: f.id, etag: f.etag, modifiedAt: f.modified_at }, data: JSON.parse(await res.text()) };
  }
  async function writeFile(existing, body, where) {
    const w = where || { folderId: CONFIG.folderId, name: CONFIG.fileName };
    const t = await token(); const form = new FormData();
    form.append('attributes', JSON.stringify(existing ? { name: w.name } : { name: w.name, parent: { id: w.folderId } }));
    form.append('file', new Blob([body], { type: 'application/json' }), w.name);
    const url = existing ? 'https://upload.box.com/api/2.0/files/' + existing.id + '/content' : 'https://upload.box.com/api/2.0/files/content';
    const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + t }, body: form });
    if (!res.ok) { const e = new Error(res.status === 403 || res.status === 404 ? 'Your Box account cannot save into Intranet / PPM Directory (' + res.status + ').' : 'Box refused ' + CONFIG.fileName + ' (' + res.status + ').'); e.status = res.status; throw e; }
    return res.json().catch(() => ({}));
  }

  /* Slack ids + work emails, by name. Kept in the PPM data folder (Main Source / directory-contacts.json)
     because Slack has no link from an email address. A new hire has no Slack button until they are added
     there (name in lower case → { slack: "U…", email }); everything else about them is automatic. */
  const CONTACTS_FILE = 'directory-contacts.json';
  async function readContacts() {
    try {
      const B = window.UFC_Box; if (!B || !B.listKind) return null;
      const f = (await B.listKind('main')).find(e => e.name === CONTACTS_FILE); if (!f) return null;
      const res = await api('/files/' + f.id + '/content'); if (!res.ok) return null;
      return JSON.parse(await res.text());
    } catch (e) { console.warn('PPM Directory contacts', e); return null; }
  }

  // ---------- the live tool's side: snapshot from this browser's books ----------
  function inputsFromTool() {
    const S = window.UFC_Staff, ST = window.UFC_Store;
    if (!S || !ST) throw new Error('The staffing and project stores are not loaded on this page.');
    const org = S.orgDb();
    return {
      org, roster: S.listPeople(), orgMatch: S.orgMatch(), allocations: S.listAllocations(),
      projects: ST.listProjects(), isPlaceholder: S.isPlaceholderPerson,
      leaderName: (v) => (ST.leaderDisplay ? ST.leaderDisplay(v) : v),
      emailFor: (rp) => (rp && S.personEmail ? S.personEmail(rp).email : ''),
    };
  }
  /** Build the full snapshot (with photos), from this browser's data plus what is already published. */
  async function prepare(opts) {
    const o = opts || {};
    let prev = null; try { prev = await readPublished(); } catch (e) { if (!o.allowNoFolder) throw e; prev = { file: null, data: null, error: e }; }
    const pd = (prev && prev.data) || {};
    const prevPhotos = pd.photoIndex || null;
    const stale = !prevPhotos || !prevPhotos.scannedAt || (Date.now() - Date.parse(prevPhotos.scannedAt)) > CONFIG.photoRescanDays * 86400000;
    const scan = (o.rescan || stale) ? await scanHeadshots(o.onProgress) : prevPhotos;
    const overrides = Object.assign({}, pd.photoOverrides || {}, o.overrides || {});
    Object.keys(overrides).forEach(k => { if (overrides[k] === null || overrides[k] === '') delete overrides[k]; });
    const contacts = o.input && 'contacts' in o.input ? o.input.contacts : await readContacts();
    const input = Object.assign(inputsFromTool(), { contacts }, o.input || {});
    const bare = build(input);
    const orgPeople = (input.org && input.org.people) || {};
    const forMatch = bare.people.map(p => { const k = Object.keys(orgPeople).find(x => hid('p', x) === p.id); const op = k ? orgPeople[k] : null; return { id: p.id, name: p.name, legalName: op ? (fold(op.name) !== fold(p.name) ? op.name : op.legalName) : '' }; });
    const m = matchPhotos(forMatch, scan.folders, overrides);
    const snap = build(Object.assign({}, input, { photos: m }));
    snap.photoIndex = { scannedAt: scan.scannedAt, folders: scan.folders.map(f => ({ folderId: f.folderId, name: f.name, fileId: f.fileId })) };
    snap.photoOverrides = overrides;
    snap.contactsReport = { slack: snap.people.filter(p => p.slack).length, of: snap.people.length };
    snap.photoReport = { matched: Object.keys(m.byPerson).length, unmatchedPeople: m.unmatchedPeople, unusedFolders: m.unusedFolders };
    return { snap, prev };
  }
  function publisherName() { try { const u = window.UFC_Store.getCurrentUser(); return str(u && u.name); } catch (e) { return ''; } }
  /** Publish now (the button). Creates directory.json on the first run. */
  async function publish(opts) {
    const { snap, prev } = await prepare(opts);
    snap.publishedAt = new Date().toISOString(); snap.publishedBy = publisherName();
    await writeFile(prev && prev.file, JSON.stringify(snap));
    try { localStorage.setItem('ppm-dir-last-publish', JSON.stringify({ at: snap.publishedAt, stats: snap.stats, photos: snap.photoReport })); } catch (e) {}
    return snap;
  }
  /* AUTO-REFRESH — only once someone has published by hand (the file exists).
     Debounced so a burst of staffing edits is one write. */
  let _autoT = null, _autoRunning = false;
  const status = { last: null, error: null };
  function schedulePublish(opts) {
    const o = opts || {};
    clearTimeout(_autoT);
    _autoT = setTimeout(async () => {
      if (_autoRunning) return; _autoRunning = true;
      try {
        const cur = await readPublished();
        if (!cur.file) return;                                         // never published: stay quiet
        if (o.ifOlderThanHours && cur.data && cur.data.publishedAt && (Date.now() - Date.parse(cur.data.publishedAt)) < o.ifOlderThanHours * 3600000) return;
        const snap = await publish({});
        status.last = snap.publishedAt; status.error = null;
      } catch (e) { status.error = e.message || String(e); console.warn('PPM Directory auto-publish', e); }
      finally { _autoRunning = false; }
    }, o.now ? 0 : CONFIG.autoDebounceMs);
  }

  // ---------- every view goes on the Change Log ----------
  /* Sarah (2026-12-16): every view of the directory is recorded. A viewer may only have the Intranet,
     not the tool's data folder where the Change Log lives, so each view is written next to the
     directory: PPM Directory / Views / YYYY-MM / <box user id>.json = { name, email, views: [ { at, tab } ] }.
     One file per viewer per month, so two people never write the same file; the Change Log page
     (admins) reads the months it shows and lists each view as "Viewed the PPM Directory". */
  const VIEWS_FOLDER = 'Views';
  async function childFolder(parentId, name, create) {
    const hit = (await listFolder(parentId)).find(e => e.type === 'folder' && e.name === name);
    if (hit || !create) return hit ? hit.id : null;
    const res = await api('/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent: { id: parentId } }) });
    if (res.ok) return (await res.json()).id;
    if (res.status === 409) {                                  // someone made it a moment ago
      const j = await res.json().catch(() => ({})); const c = j.context_info && j.context_info.conflicts;
      const id = c && (Array.isArray(c) ? c[0] && c[0].id : c.id); if (id) return id;
      const again = (await listFolder(parentId)).find(e => e.type === 'folder' && e.name === name); if (again) return again.id;
    }
    const e = new Error('Box ' + res.status + ' making folder ' + name); e.status = res.status; throw e;
  }
  let _me = null;
  async function me() {
    if (_me) return _me;
    const res = await api('/users/me?fields=id,name,login'); if (!res.ok) throw new Error('Box ' + res.status + ' reading the signed-in user');
    return (_me = await res.json());
  }
  async function logView(tab, when) {
    try {
      const at = (when || new Date()).toISOString(); const month = at.slice(0, 7);
      const u = await me();
      const viewsId = await childFolder(CONFIG.folderId, VIEWS_FOLDER, true);
      const monthId = await childFolder(viewsId, month, true);
      const name = String(u.id) + '.json';
      for (let attempt = 0; attempt < 4; attempt++) {
        const f = (await listFolder(monthId)).find(e => e.type === 'file' && e.name === name);
        let doc = { kind: 'ppm-directory-views', name: str(u.name), email: str(u.login).toLowerCase(), views: [] };
        if (f) { const r = await api('/files/' + f.id + '/content'); if (r.ok) { try { const d = JSON.parse(await r.text()); if (d && Array.isArray(d.views)) doc.views = d.views; } catch (e) {} } }
        doc.views.push({ at, tab: str(tab).slice(0, 40) });
        const t = await token(); const form = new FormData();
        form.append('attributes', JSON.stringify(f ? { name } : { name, parent: { id: monthId } }));
        form.append('file', new Blob([JSON.stringify(doc)], { type: 'application/json' }), name);
        const url = f ? 'https://upload.box.com/api/2.0/files/' + f.id + '/content' : 'https://upload.box.com/api/2.0/files/content';
        const headers = { Authorization: 'Bearer ' + t }; if (f && f.etag) headers['If-Match'] = f.etag;
        const res = await fetch(url, { method: 'POST', headers, body: form });
        if (res.ok) return true;
        if (res.status !== 412 && res.status !== 409) return false;       // lost a race with their own other tab: read again
      }
      return false;
    } catch (e) { console.warn('PPM Directory view log', e); return false; }   // a log must never stop the page
  }
  /** Views for the given months → Change Log entries (newest first). Admin side. */
  async function listViews(months) {
    const out = [];
    const viewsId = await childFolder(CONFIG.folderId, VIEWS_FOLDER, false); if (!viewsId) return out;
    const folders = (await listFolder(viewsId)).filter(e => e.type === 'folder' && (!months || months.includes(e.name)));
    for (const mf of folders) {
      const files = (await listFolder(mf.id)).filter(e => e.type === 'file' && /\.json$/.test(e.name));
      let i = 0;
      const worker = async () => {
        while (i < files.length) {
          const f = files[i++];
          try {
            const r = await api('/files/' + f.id + '/content'); if (!r.ok) continue;
            const d = JSON.parse(await r.text()); const uid = f.name.replace(/\.json$/, '');
            (d.views || []).forEach((v, n) => { if (v && v.at) out.push({ id: 'dv_' + uid + '_' + v.at + '_' + n, ts: v.at, actor: str(d.email), actorName: str(d.name) || str(d.email), action: 'directory-view', projectId: null, meta: { name: 'PPM Directory', tab: str(v.tab) } }); });
          } catch (e) {}
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
    }
    return out.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  }

  // ---------- a preview other tool users can open (not the Intranet) ----------
  /* Sarah (2026-12-17): a preview lived only in the browser that built it, so the link failed on her
     phone and for Emily and Jeff. Every Preview is now also saved to the tool's own data folder
     (Main Source / directory-preview.json). Only people with that folder (tool users) can open it;
     nothing goes to the Intranet until Publish. */
  const PREVIEW_FILE = 'directory-preview.json';
  async function saveSharedPreview(snap) {
    const B = window.UFC_Box; if (!B || !B.folderFor) throw new Error('Box is not connected.');
    const folderId = await B.folderFor('main');
    const f = (await listFolder(folderId)).find(e => e.type === 'file' && e.name === PREVIEW_FILE);
    const body = Object.assign({}, snap, { sharedPreviewAt: new Date().toISOString(), sharedBy: publisherName() });
    delete body.photoIndex; delete body.photoOverrides;                // the page doesn't need them
    await writeFile(f ? { id: f.id } : null, JSON.stringify(body), { folderId, name: PREVIEW_FILE });
    return body;
  }
  async function readSharedPreview() {
    const B = window.UFC_Box; if (!B || !B.listKind) return null;
    const f = (await B.listKind('main')).find(e => e.name === PREVIEW_FILE); if (!f) return null;
    const res = await api('/files/' + f.id + '/content');
    if (!res.ok) { const e = new Error('Box ' + res.status + ' reading the preview'); e.status = res.status; throw e; }
    return JSON.parse(await res.text());
  }

  window.UFC_Directory = { saveSharedPreview, readSharedPreview, logView, listViews, readContacts, CONFIG, SCHEMA, build, matchPhotos, pickHeadshot, splitFolder, hid, scanHeadshots, readPublished, prepare, publish, schedulePublish, status, listFolder, api };
})();
