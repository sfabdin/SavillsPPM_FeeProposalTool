/* ============================================================
   SAVILLS PPM · RESOURCE / STAFFING MODULE — data store + engine
   ------------------------------------------------------------
   A SEPARATE localStorage store (savills-ppm-staff-db:v1) holding the
   bandwidth-allocation matrix (person → project → month-range → %), a
   people roster with capacity, and Clockify ACTUALS (hours logged per
   person × project × month). It answers three questions the fee tool
   can't yet, until every project is fully staffed:

     1. BANDWIDTH  — who is over/under-allocated, per calendar month
                     (point-in-time sum of % across live allocations).
     2. EXPECTED   — planned hours = capacity hrs × allocation %.
     3. ACTUAL     — hours logged in Clockify, and the variance vs. expected.

   Deliberately kept apart from projects.json: this is interim planning +
   decision notes. Where a project name matches a fee-tool project we link
   across, so the two converge as proposals get built out.

   Nothing here is confidential (no rates); it rides alongside the rest of
   the offline/localStorage app and can later sync as its own Box file.
   ============================================================ */
(function () {
  'use strict';
  const KEY = 'savills-ppm-staff-db:v1';
  const SCHEMA = 1;

  /* Working hours in a month at 100% capacity — per SA: assume 172 h/mo for
     Clockify comparisons. User-tunable on the page. */
  const DEFAULT_MONTH_HOURS = 172;   // = UFC_Store.CAPACITY_HOURS_PER_MONTH; kept as a local so staff.js parses without a store handle

  const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  // ---------- id / name helpers ----------
  function slug(s) {
    return String(s || '').toLowerCase().replace(/\[new hire\]/g, 'newhire')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
  }
  function isNewHireName(n) { return /\[new hire\]/i.test(n || ''); }
  /* OPEN ROLES ARE NOT PEOPLE. A roster record named "OPEN ROLE - Cost
     Management", "TBD - APM" or "Pooled" is an unstaffed allocation: a need
     on a project, waiting for a name. It keeps working as demand everywhere
     allocations are read, but nobody chases it for Clockify hours, and it is
     never offered as someone to merge into. The name decides unless someone
     said otherwise on the page (isPlaceholder true or false wins). */
  const PLACEHOLDER_NAME = /^\s*(open\s*role|open\s*position|tbd|tbc|to be (determined|confirmed|hired|named)|vacan(t|cy)|unassigned|unstaffed|unnamed|placeholder)\b|\bpool(ed)?\b/i;
  function isPlaceholderPerson(p) {
    if (!p) return false;
    if (p.isPlaceholder === true || p.isPool) return true;
    if (p.isPlaceholder === false) return false;
    if (isGroupPerson(p)) return true;
    return PLACEHOLDER_NAME.test(p.name || '');
  }
  /* A GROUP IS SEVERAL HEADS ON ONE ROW. "Savills Relocation Management" is
     another practice staffed onto PPM projects as one line: 250% there means
     two and a half people, not one person at 250%. So a group may carry up
     to GROUP_MAX_PCT on a row, is never flagged over-allocated or doubled,
     and — like an open role — is not someone to chase for Clockify hours.
     The name decides unless the roster record says otherwise (isGroup). */
  const GROUP_NAME = /^\s*(savills\s+)?relocation\s+management\b|^\s*(savills\s+)?srm\b/i;
  const GROUP_MAX_PCT = 700;
  function isGroupPerson(p) {
    if (!p) return false;
    if (p.isGroup === true) return true;
    if (p.isGroup === false) return false;
    return GROUP_NAME.test(p.name || '');
  }
  /** The most one allocation row may carry for this person: 100%, or 700% for a group. */
  function maxPctFor(p) { return isGroupPerson(p) ? GROUP_MAX_PCT : 100; }
  function cleanName(n) { return String(n || '').replace(/\[new hire\]/ig, '').trim().replace(/\s+/g, ' '); }
  /* Known name changes — old name (normalized) → current name. Applied at seed,
     re-import, and match time so both names resolve to ONE person. */
  const NAME_ALIASES = { 'sarah alim': 'Sarah Abdin', 'anastasia long': 'Tasia Long', 'majd khoury': 'Jay Khoury' };   // BambooHR legal name → the name the firm uses
  function canonicalName(n) { const c = cleanName(n); return NAME_ALIASES[c.toLowerCase()] || c; }
  function nkey(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  /** Tolerant name match (surname fallback), mirrors the fee store. */
  /** Tolerant name match. Surname fallback is guarded: full names must also
      agree on the first initial ("Eno Chen" ≠ "Mandy Chen"), and a bare
      surname token only matches if it's reasonably distinctive (>4 chars),
      so "Chen" alone doesn't glue every Chen together. */
  /* "Tester, Jane" is "Jane Tester" — sheets and Clockify disagree on order. */
  const flipComma = (s) => { const m = /^([^,]+),\s*(.+)$/.exec(String(s || '')); return m ? (m[2] + ' ' + m[1]) : s; };
  function namesMatch(a, b) {
    const x = nkey(flipComma(canonicalName(a))), y = nkey(flipComma(canonicalName(b)));
    if (!x || !y) return false;
    if (x === y) return true;
    const xp = x.split(' '), yp = y.split(' ');
    const xl = xp[xp.length - 1], yl = yp[yp.length - 1];
    if (xp.length > 1 && yp.length > 1) {
      if (xl === yl && xp[0][0] === yp[0][0]) return true;              // same surname + same first initial
      // Spelling drift on the surname — "Hasan / Hassan", "Sargent / Sargeant",
      // "Guarnieri / Guarneri", "dePaulis / De Paulis" — is the same person.
      // Same first initial, and the surnames (spaces squeezed) are near-identical.
      const sx = xp.slice(1).join(''), sy = yp.slice(1).join('');
      // one or two letters off (Sargent/Sargeant), never a longer different name (Newman/Newmanski)
      return xp[0][0] === yp[0][0] && (sx === sy || (surnameSimilarity(sx, sy) >= 0.75 && Math.abs(sx.length - sy.length) <= 2));
    }
    // one side is a single token: match against the other's surname only if distinctive
    return (xl === y || yl === x) && (xp.length === 1 ? x : y).length > 4;
  }
  /** Dice coefficient over letter bigrams — 1 = identical, 0 = nothing shared. */
  function surnameSimilarity(a, b) {
    if (!a || !b) return 0; if (a === b) return 1;
    if (a.length < 3 || b.length < 3) return 0;
    const grams = (s) => { const m = {}; for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m[g] = (m[g] || 0) + 1; } return m; };
    const ga = grams(a), gb = grams(b); let hit = 0;
    Object.keys(ga).forEach(g => { hit += Math.min(ga[g], gb[g] || 0); });
    return 2 * hit / ((a.length - 1) + (b.length - 1));
  }
  /** Normalize a project name for cross-matching (drop spacing / punctuation). */
  function projKey(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }

  // ---------- month helpers ----------
  function ymOf(d) { return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
  /* A null or malformed month labels as a dash instead of throwing — one bad
     row used to take the whole Allocations tab down through its label. */
  function ymLabel(ym) {   // 'Sep-26' — the shared month format (see ui.js); kept on the staffing API for its callers
    const p = /^(\d{4})-(\d{1,2})$/.exec(String(ym || ''));
    if (!p || +p[2] < 1 || +p[2] > 12) return '—';
    return MON[+p[2] - 1] + '-' + p[1].slice(2);
  }
  /* AN ALLOCATION WITH NO END IS OPEN — active from its start onward. Three
     functions used to disagree: one read a missing end as forever, two read
     it as one month, so a person could read loaded in By Person and "logging,
     not allocated" in Insights at the same time. allocEnd is the one answer;
     enumerations clamp it to the window they are looking at. */
  const OPEN_END = '9999-12';
  const allocEnd = (a) => (a && a.end) || OPEN_END;
  const clampPct = (v, max) => Math.max(0, Math.min(max || 100, Number(v) || 0));
  /** clampPct against the person the row belongs to (a group may go past 100%). */
  const clampFor = (v, person) => clampPct(v, maxPctFor(person));
  function ymAdd(ym, n) { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return y + '-' + String(m).padStart(2, '0'); }
  function monthsBetween(a, b) { const out = []; let c = a; let g = 0; while (c <= b && g++ < 240) { out.push(c); c = ymAdd(c, 1); } return out; }
  function currentYM() { return ymOf(new Date()); }

  // ---------- store ----------
  function defaultDb() { return { schemaVersion: SCHEMA, people: {}, allocations: [], actuals: {}, mappings: { users: {}, clockify: {} }, deleted: {}, meta: { monthHours: DEFAULT_MONTH_HOURS, feeKeyed: 'fresh' } }; }

  /* ============================================================
     THE MODEL (Oct 2026): every allocation points at a FEE PROJECT.
     ------------------------------------------------------------
     There used to be three names for one job — the fee record, the matrix
     row and the Clockify project — joined by name matching and a rename
     table, and every seam leaked duplicates. Now:

       allocation.feeId     the fee-tool record it staffs (the only key), or
       allocation.internal  one of the INTERNAL_LINES below (leave, overhead,
                            business development, time off) — work that has
                            no client and no fee record, by design.
       allocation.project   DERIVED: the fee project's label, refreshed from
                            the record on every read, never typed.
       actuals              keyed pid|<Clockify project as Clockify names it>|ym
       mappings.clockify    Clockify project → { feeId } | { internal } |
                            '__ignore__' — many Clockify projects may point
                            at one fee project; nothing points the other way.

     Rows the migration could not place keep their old name under
     `legacyName` and show up as "needs a project" until an admin picks one.
     ============================================================ */
  const INTERNAL_LINES = {
    leave:    { label: 'Leaves of Absence',        client: 'Internal', test: (n) => isLeaveProject(n) },
    timeoff:  { label: 'Time off',                 client: 'Internal', test: (n) => isTimeOffProject(n) },
    bd:       { label: 'Business development',     client: 'Internal', test: (n) => /business\s*development|\bbd\b/i.test(String(n || '')) },
    overhead: { label: 'Internal / non-billable',  client: 'Internal', test: (n) => isMacroProject(n) || /^internal\b|marketing/i.test(String(n || '')) },
  };
  const INTERNAL_ORDER = ['leave', 'timeoff', 'bd', 'overhead'];
  function internalKindFor(name) { return INTERNAL_ORDER.find(k => INTERNAL_LINES[k].test(name)) || null; }
  /** The key an allocation (or a Clockify project) is grouped under. */
  function allocKey(a) { return a.feeId ? 'fee:' + a.feeId : a.internal ? 'int:' + a.internal : 'legacy:' + nkey(a.legacyName || a.project || ''); }
  function keyParts(key) { const i = String(key || '').indexOf(':'); return i < 0 ? { kind: 'legacy', id: key } : { kind: key.slice(0, i), id: key.slice(i + 1) }; }
  /* Labels: "Client — Project", made unique when two fee records collide (a
     project number or status is appended), so a label is a safe handle in
     every table and picker. Cached against the fee index. */
  let _labelIdx = null, _labelIdxFee = null;
  function labelIndex() {
    const fi = feeIndex();
    if (_labelIdx && _labelIdxFee === fi) return _labelIdx;
    const byId = {}, count = {};
    const recs = feeRecords();
    recs.forEach(p => { const pj = p.project || {}; const name = pj.name || 'Untitled'; const client = pj.client || ''; const label = client ? client + ' — ' + name : name; byId[p.id] = { id: p.id, name, client, label, status: pj.status || '', number: pj.projectNumber || '' }; count[label] = (count[label] || 0) + 1; });
    const S2 = window.UFC_Store; const statusLabels = (S2 && S2.STATUS_LABELS) || {};
    Object.values(byId).forEach(e => { if (count[e.label] > 1) e.label += ' · ' + (e.number || statusLabels[e.status] || e.status || e.id.slice(-4)); });
    const byLabel = {}; Object.values(byId).forEach(e => { byLabel[nkey(e.label)] = 'fee:' + e.id; byLabel[nkey(e.client ? e.client + ' - ' + e.name : e.name)] = byLabel[nkey(e.client ? e.client + ' - ' + e.name : e.name)] || 'fee:' + e.id; });
    INTERNAL_ORDER.forEach(k => { byLabel[nkey(INTERNAL_LINES[k].label)] = 'int:' + k; });
    _labelIdx = { byId, byLabel }; _labelIdxFee = fi;
    return _labelIdx;
  }
  /** Display label + client for a key. Legacy keys show their old name. */
  function describeKey(key) {
    const { kind, id } = keyParts(key);
    if (kind === 'fee') { const e = labelIndex().byId[id]; return e ? { key, label: e.label, name: e.name, client: e.client, feeId: id, status: e.status } : { key, label: '(deleted fee project ' + id.slice(-4) + ')', name: '', client: '', feeId: id, missing: true }; }
    if (kind === 'int') { const L = INTERNAL_LINES[id] || { label: id, client: 'Internal' }; return { key, label: L.label, name: L.label, client: L.client, internal: id }; }
    if (kind === 'ck') return { key, label: id, name: id, client: '', unmapped: true };
    return { key, label: id, name: id, client: '', legacy: true };
  }
  /** Anything a caller might hand us for a project — a key, a fee id, a label,
      an internal line's label, a legacy name — to a key. null when nothing matches. */
  function keyForRef(ref) {
    if (!ref) return null;
    const r = String(ref);
    if (/^(fee|int|legacy|ck):/.test(r)) return r;
    if (labelIndex().byId[r]) return 'fee:' + r;
    const byLabel = labelIndex().byLabel[nkey(r)]; if (byLabel) return byLabel;
    // the fee record's own name (or a former name) — the way a pursuit that
    // later gets a record, or a test fixture, names it
    const pk = projKey(r);
    if (pk) { const exact = feeIndex().filter(p => p.key === pk); if (exact.length) return 'fee:' + (exact.length === 1 ? exact[0].id : pickFeeId(exact.map(p => p.id))); }
    // a legacy row's old name, or an unmapped Clockify project's name
    const db = readDb();
    if ((db.allocations || []).some(a => !a.feeId && !a.internal && nkey(a.legacyName || a.project) === nkey(r))) return 'legacy:' + nkey(r);
    if (Object.keys(db.actuals || {}).some(k => nkey(k.split('|')[1]) === nkey(r))) { const res = resolveClockify(r); return res ? res.key : 'ck:' + r; }
    return null;
  }

  /* Parsed-db cache — the engine calls readDb() thousands of times per render
     (per person × project × month); without this every call re-JSON.parses the
     whole store and the Compare tab freezes. All writes flow through writeDb /
     hydrateFromRemote in this module, which refresh the cache. */
  let _dbCache = null;

  /* The shipped seed (staff-seed.js) is gone: it was 255 real allocations,
     ~105 named people and candid notes, served unauthenticated from the
     public origin because the access wall runs after the file downloads.
     A browser that has never synced now starts with an empty matrix until
     the first Box pull or xlsx import — which is the truthful state. */
  function seedFromMatrix(db) {
    const seed = (typeof window !== 'undefined' && window.STAFF_SEED) || [];
    db.people = {}; db.allocations = [];
    const peopleSeen = {};
    seed.forEach(r => {
      const pid = slug(canonicalName(r.person) + (isNewHireName(r.person) ? ' newhire' : ''));
      if (!peopleSeen[pid]) {
        peopleSeen[pid] = true;
        db.people[pid] = {
          id: pid, name: canonicalName(r.person), isNewHire: isNewHireName(r.person),
          title: '', homeTeam: '', capacityPct: 100, active: true,
        };
      }
      // DETERMINISTIC id — two browsers seeding independently mint IDENTICAL
      // ids, so a merge collides them into one row instead of duplicating
      // every allocation (the random ids here caused exactly that in prod).
      db.allocations.push({
        id: 'al_s_' + slug(r.person + ' ' + r.proj + ' ' + r.start + ' ' + r.pct) + '_' + db.allocations.length,
        personId: pid, project: r.proj, client: r.client,
        status: r.status || 'Active', type: r.type || 'Awarded',
        start: r.start, end: r.end, pct: +r.pct || 0, note: r.note || '',
      });
    });
    db.meta = db.meta || {}; db.meta.matrixImportedAt = new Date().toISOString();
    if (db.meta.monthHours == null) db.meta.monthHours = DEFAULT_MONTH_HOURS;
    return db;
  }

  /* Derived fields, refreshed whenever the fee index changes: project (the
     label) and client come from the fee record, never from the row. */
  let _decoratedFee = null;
  function decorate(db) {
    const fi = feeIndex();
    if (_decoratedFee === fi && db.__decorated) return db;
    (db.allocations || []).forEach(a => {
      if (!a.feeId && !a.internal) {
        if (!a.legacyName) a.legacyName = a.project || '';
        // A row parked under an old name adopts a fee record the moment one
        // carries that exact name (or an internal line's rule fits) — no
        // guessing: token matches stay for a person to confirm.
        const ik = internalKindFor(a.legacyName);
        if (ik) { a.internal = ik; }
        else { const pk = projKey(a.legacyName); const exact = pk ? fi.filter(p => p.key === pk) : []; if (exact.length) a.feeId = exact.length === 1 ? exact[0].id : pickFeeId(exact.map(p => p.id)); }
        if (!a.feeId && !a.internal) { a.project = a.legacyName; return; }
        delete a.legacyName;
      }
      const d = describeKey(allocKey(a));
      a.project = d.label; if (d.client || a.internal) a.client = d.client;
    });
    db.__decorated = true; _decoratedFee = fi;
    return db;
  }
  function readDb() {
    if (_dbCache) { if (_decoratedFee !== feeIndex()) decorate(_dbCache); return _dbCache; }
    try {
      const raw = window.UFC_Cache ? window.UFC_Cache.get(KEY) : localStorage.getItem(KEY);
      if (!raw) { const db = seedFromMatrix(defaultDb()); writeDb(db); return db; }
      const p = JSON.parse(raw);
      if (!p.people || !p.allocations) return (_dbCache = seedFromMatrix(defaultDb()));
      if (!p.actuals) p.actuals = {};
      if (!p.mappings) p.mappings = { users: {}, clockify: {} };
      if (!p.mappings.clockify) p.mappings.clockify = {};
      if (!p.meta) p.meta = { monthHours: DEFAULT_MONTH_HOURS };
      if (p.meta.monthHours == null) p.meta.monthHours = DEFAULT_MONTH_HOURS;
      if (p.meta.monthHours === 160) p.meta.monthHours = DEFAULT_MONTH_HOURS;   // migrate old default → 172
      // apply known name changes to an existing store: display name + unify ids
      Object.values(p.people).forEach(per => { const c = NAME_ALIASES[nkey(per.name)]; if (c) per.name = c; });
      let remapped = false;
      Object.keys(NAME_ALIASES).forEach(oldName => {
        const oldId = slug(oldName), newId = slug(NAME_ALIASES[oldName]);
        if (oldId === newId || !p.people[oldId]) return;
        if (p.people[newId]) delete p.people[oldId];                       // merged already — drop dupe
        else { p.people[newId] = p.people[oldId]; p.people[newId].id = newId; delete p.people[oldId]; }
        p.allocations.forEach(a => { if (a.personId === oldId) a.personId = newId; });
        Object.keys(p.actuals).forEach(k => { if (k.startsWith(oldId + '|')) { p.actuals[newId + k.slice(oldId.length)] = (p.actuals[newId + k.slice(oldId.length)] || 0) + p.actuals[k]; delete p.actuals[k]; } });
        if (p.mappings && p.mappings.users) Object.keys(p.mappings.users).forEach(k => { if (p.mappings.users[k] === oldId) p.mappings.users[k] = newId; });
        remapped = true;
      });
      if (remapped) { try { if (window.UFC_Cache) window.UFC_Cache.set(KEY, JSON.stringify(p)); else localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) {} }
      _dbCache = p;
      ensureModel(p);
      return decorate(p);
    } catch (e) { console.error('staff db read failed', e); return (_dbCache = seedFromMatrix(defaultDb())); }
  }
  /* Another tab saved the matrix: drop this tab's parsed copy so the next
     read takes theirs, instead of this tab writing its older copy back over
     it. localStorage announces that with 'storage'; a matrix that spilled to
     memory + IndexedDB is announced by cache-store.js. */
  try {
    const drop = () => { _dbCache = null; _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; _cpMemo = null; };
    window.addEventListener('storage', (e) => { if (e && e.key === KEY) drop(); });
    window.addEventListener('ufc:cache-changed', (e) => { if (e && e.detail && e.detail.key === KEY) drop(); });
  } catch (e) {}
  /* Remote sync — staff.json in Box (same pattern as studio.json). attachRemote
     is wired by the page after boot; hydrate never re-triggers a push. */
  let _push = null;
  function attachRemote(fn) { _push = typeof fn === 'function' ? fn : null; }
  /* Same reason as store.js: a bare setItem on a full browser throws inside
     boot. Loud, and never fatal. */
  function safeSet(value) {
    try { if (window.UFC_Cache) window.UFC_Cache.set(KEY, value); else localStorage.setItem(KEY, value); return true; }
    catch (e) {
      console.error('Local cache write failed for the staffing matrix (storage full?)', e);
      try { document.dispatchEvent(new CustomEvent('ufc:sync', { detail: { state: 'error', message: 'Browser storage is full — the staffing matrix could not be cached locally.', at: Date.now() } })); } catch (e2) {}
      return false;
    }
  }
  function hydrateFromRemote(db) {
    if (!db || !db.people || !db.allocations) return false;
    if (!db.actuals) db.actuals = {};
    if (!db.mappings) db.mappings = { users: {}, clockify: {} };
    if (!db.mappings.clockify) db.mappings.clockify = {};
    if (!db.deleted) db.deleted = {};
    if (!db.meta) db.meta = { monthHours: DEFAULT_MONTH_HOURS };
    db.schemaVersion = SCHEMA;
    safeSet(JSON.stringify(db));
    _dbCache = db;
    _feeIndex = null; _feeRecords = null; _sfIndex = null; _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; _cpMemo = null;   // fee-tool project list may have changed too
    ensureModel(db);
    return true;
  }
  function writeDb(db) {
    db.schemaVersion = SCHEMA;
    db.meta = db.meta || {};
    db.meta.updatedAt = new Date().toISOString();
    bumpRev();
    _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; _cpMemo = null;
    decorate(db); delete db.__decorated;
    try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser && window.UFC_Store.getCurrentUser(); if (u && u.username) db.meta.updatedBy = u.username; } catch (e) {}
    safeSet(JSON.stringify(db));
    _dbCache = db;
    if (_push) { try { _push(db); } catch (e) { console.warn('staff push failed', e); } }
  }


  /* ===== Track changes ======================================================
     The staffing matrix is a living document — who is on what, at what
     percentage, from when — and until now every edit to it was anonymous. It
     is also the one store where "who moved Jane off Tower Alpha in March" is
     asked out loud, so it is exactly the store that needed a trail.

     Entries go into the SAME audit trail as everything else
     (UFC_Store.logActivity → activity-YYYY-MM.json), not a second log of its
     own. One page to read, one filter, one export. Actions are prefixed
     `staff-` so the Change Log can group them without having to know what
     each one means.

     WHERE THE ENTRY LANDS. An allocation names its project as free text; the
     trail keys on a fee-record id. So an allocation resolves through the same
     matcher the rest of this file uses, and the entry is filed against that
     fee project — which is what makes a project's history show its staffing
     changes next to its fee changes instead of in a separate place.

     DIFFS COME OFF DISK, NOT OFF THE CACHE. readDb() hands out a cached object
     graph and listAllocations() copies the ARRAY but not the rows in it, so a
     page that edits a row it was handed is editing the stored row too. Diffing
     against that gives "nothing changed" for every edit made the obvious way.
     The previous state therefore comes from a fresh parse, which is the only
     copy no caller can be holding. (Same trap, same fix, as saveProject.) */
  function logStaff(action, meta, projectId) {
    try {
      const S2 = window.UFC_Store;
      if (S2 && S2.logActivity) S2.logActivity(action, projectId || null, meta || null);
    } catch (e) { /* the trail must never break a save */ }
  }
  /** The staff db as it is ON DISK — no cache, shared with no caller. */
  function storedStaff() {
    try { const raw = window.UFC_Cache ? window.UFC_Cache.get(KEY) : localStorage.getItem(KEY); return raw ? JSON.parse(raw) : null; }
    catch (e) { return null; }
  }
  const storedPerson = (id) => { const d = storedStaff(); return (d && d.people && d.people[id]) || null; };
  const storedAlloc = (id) => { const d = storedStaff(); return (d && (d.allocations || []).find(x => x.id === id)) || null; };

  /** Which fee project this matrix line belongs to, so the entry files against
      it. Best-effort: an unmatched line still gets logged, just without a home. */
  function feeIdForAlloc(a) { return (a && a.feeId) || null; }

  const ALLOC_FIELDS = [
    ['personName', 'Person'], ['project', 'Project'], ['client', 'Client'],
    ['start', 'Start'], ['end', 'End'], ['pct', 'Allocation %'],
    ['status', 'Status'], ['type', 'Type'], ['note', 'Note'],
  ];
  const PERSON_FIELDS = [
    ['name', 'Name'], ['title', 'Title'], ['homeTeam', 'Home team'],
    ['capacityPct', 'Capacity %'], ['nonBillable', 'Non-billable'], ['active', 'Active'], ['leftYm', 'Left'], ['joinedYm', 'Joined'],
    ['serviceLine', 'Group'], ['isPlaceholder', 'Open role / placeholder'],
  ];
  /** Field-level changes in the shape the Change Log already renders, so a
      staffing edit reads the same way a fee edit does with no extra code. */
  function diffFields(prev, next, fields) {
    const out = [];
    const show = (v) => v === true ? 'yes' : v === false ? 'no' : (v == null || v === '') ? '—' : String(v);
    fields.forEach(([k, label]) => {
      const a = prev ? prev[k] : undefined, b = next ? next[k] : undefined;
      if (b === undefined) return;                       // a patch that does not mention the field
      if (show(a) === show(b)) return;
      out.push({ field: label, from: show(a), to: show(b) });
    });
    return out;
  }

  function resetAll() {
    const before = readDb();
    const was = { people: Object.keys(before.people || {}).length, allocations: (before.allocations || []).length };
    const db = seedFromMatrix(defaultDb()); writeDb(db);
    logStaff('staff-reset', { replacedPeople: was.people, replacedAllocations: was.allocations });
    return db;
  }

  // ---------- roster ----------
  function listPeople() { return Object.values(readDb().people).sort((a, b) => a.name.localeCompare(b.name)); }
  function getPerson(id) { return readDb().people[id] || null; }
  function savePerson(person) {
    const db = readDb();
    const isNew = !person.id || !storedPerson(person.id);
    // Off disk, BEFORE the Object.assign below mutates the stored row in place.
    const prev = person.id ? storedPerson(person.id) : null;
    if (!person.id) person.id = 'p_' + Math.random().toString(36).slice(2, 9);
    db.people[person.id] = Object.assign(db.people[person.id] || {}, person);
    /* Always stamped. Newest-wins merge compares updatedAt; a person edit
       without one lost to any remote copy that had one. */
    db.people[person.id].updatedAt = new Date().toISOString();
    writeDb(db);
    const next = db.people[person.id];
    const changes = diffFields(prev, next, PERSON_FIELDS);
    if (isNew) logStaff('staff-person-add', { person: next.name || person.id });
    else if (changes.length) logStaff('staff-person', { person: next.name || person.id, changes });
    return next;
  }
  /** Fold one roster record into another: the duplicate's allocations,
      logged hours, Clockify mapping and aliases move to the survivor, the
      duplicate's name becomes an alias so it never comes back, and the
      duplicate record goes. Returns what moved. */
  function mergePeople(fromId, toId) {
    const db = readDb();
    const from = db.people[fromId], to = db.people[toId];
    if (!fromId || !toId || fromId === toId || !to) return null;
    let rows = 0, hours = 0;
    db.allocations.forEach(a => { if (a.personId === fromId) { a.personId = toId; a.personName = to.name; rows++; } });
    Object.keys(db.actuals || {}).forEach(k => { const parts = k.split('|'); if (parts[0] === fromId) { const nk2 = toId + '|' + parts[1] + '|' + parts[2]; db.actuals[nk2] = (db.actuals[nk2] || 0) + db.actuals[k]; hours += db.actuals[k]; delete db.actuals[k]; } });
    db.mappings = db.mappings || { users: {}, clockify: {} };
    Object.keys(db.mappings.users || {}).forEach(k => { if (db.mappings.users[k] === fromId) db.mappings.users[k] = toId; });
    db.mappings.personAliases = db.mappings.personAliases || {};
    Object.keys(db.mappings.personAliases).forEach(k => { if (db.mappings.personAliases[k] === fromId) db.mappings.personAliases[k] = toId; });
    if (from && from.name) db.mappings.personAliases[nkey(cleanName(from.name))] = toId;
    if ((db.meta.lastWorked || {})[fromId]) { const lw = db.meta.lastWorked; if (!lw[toId] || lw[fromId] > lw[toId]) lw[toId] = lw[fromId]; delete lw[fromId]; }
    // the survivor keeps its own details; fill blanks from the duplicate
    if (from) ['title', 'homeTeam', 'joinedYm'].forEach(f => { if (!to[f] && from[f]) to[f] = from[f]; });
    to.updatedAt = new Date().toISOString();
    delete db.people[fromId];
    // the same tombstone Data Repair writes — mergeDb() drops a person carrying one, so a stale tab cannot bring the duplicate back
    db.deleted = db.deleted || {}; db.deleted['person:' + fromId] = to.updatedAt;
    db.meta.mergedPeople = Object.assign({}, db.meta.mergedPeople, { [fromId]: { into: toId, at: to.updatedAt } });
    writeDb(db);
    logStaff('staff-person-merge', { from: (from && from.name) || fromId, into: to.name, rows, hours: Math.round(hours) });
    return { rows, hours };
  }
  /** DUPLICATES — the same person under two roster names: "Kyri" and "Kyri
      Yerou", "Anthony M." and his full name, "lrosenswell" (a Clockify login)
      and "Lee Rosen-Swell". Returns the other roster records that look like
      this person, best guess first. A guess only: the page offers it, a
      person confirms it, mergePeople does it. */
  function likelyDuplicates(personId) {
    const db = readDb(), me = db.people[personId];
    if (!me || !me.name || isPlaceholderPerson(me)) return [];
    const toks = (n) => cleanName(flipComma(n)).toLowerCase().replace(/[^a-z\s-]/g, '').replace(/-/g, '').split(/\s+/).filter(Boolean);
    const squeeze = (t) => t.join('');
    const a = toks(me.name);
    if (!a.length) return [];
    const looksAlike = (b) => {
      if (!b.length) return false;
      if (squeeze(a) === squeeze(b)) return true;                                   // "Rosen-Swell" / "Rosen Swell"
      // a login squeezed from first initial + surname: "lrosenswell" ↔ Lee Rosen-Swell
      if (a.length === 1 && b.length > 1 && a[0].length > 4 && a[0] === b[0][0] + squeeze(b.slice(1))) return true;
      if (b.length === 1 && a.length > 1 && b[0].length > 4 && b[0] === a[0][0] + squeeze(a.slice(1))) return true;
      if (a[0] !== b[0] || a[0].length < 2) return false;                           // everything below shares the first name
      if (a.length === 1 || b.length === 1) return true;                            // "Kyri" ↔ "Kyri Yerou"
      const sa = a[a.length - 1], sb = b[b.length - 1];
      if (sa.length <= 1 || sb.length <= 1) return sa[0] === sb[0];                 // "Anthony M." ↔ "Anthony M…"
      return namesMatch(me.name, b.join(' '));
    };
    const hours = {};
    Object.entries(db.actuals || {}).forEach(([k, h]) => { const id = k.split('|')[0]; hours[id] = (hours[id] || 0) + h; });
    return Object.values(db.people)
      .filter(p => p.id !== personId && p.name && !isPlaceholderPerson(p) && looksAlike(toks(p.name)))
      .sort((x, y) => (hours[y.id] || 0) - (hours[x.id] || 0) || nameQuality(y.name) - nameQuality(x.name));
  }
  /** Which of two names for one person to keep: a full "First Last" over a
      single word, a login or an initial. */
  function nameQuality(n) {
    const s = cleanName(n), t = s.split(/\s+/);
    return (t.length > 1 ? 4 : 0) + (/[A-Z]/.test(s) ? 2 : 0) + (t.every(w => w.replace(/[^A-Za-z]/g, '').length > 1) ? 2 : 0) + Math.min(s.length, 30) / 100;
  }
  /** Merge two records for one person, keeping the better name: the record
      with the fuller name survives, the other folds into it. */
  function mergeDuplicate(idA, idB) {
    const a = getPerson(idA), b = getPerson(idB);
    if (!a || !b || idA === idB) return null;
    const [from, to] = nameQuality(b.name) > nameQuality(a.name) ? [a, b] : [b, a];
    const r = mergePeople(from.id, to.id);
    return r ? Object.assign({ kept: to.name, kept_id: to.id, dropped: from.name }, r) : null;
  }
  /** Employment type in one control — the Mapping dropdown writes this.
      'full'     → billable, capacity 100% (the default everyone starts at)
      'part'     → billable, capacity = the given % of a full month; every
                   hours bar in the system (expected hours, time-entry
                   compliance, burn %, freed capacity) already computes
                   against capacityHours, so a 50% part-timer is judged
                   against ~86 h/mo instead of the full-time bar.
      'internal' → pure overhead (nonBillable): internal time expected,
                   excluded from burn flags and availability lists.
      Derive the current type with personEmploymentType(). */
  /** LEAVERS — the month someone left the firm (YYYY-MM), set on the
      Mapping tab. From the month after, nothing is expected of them: no
      time-entry chase, no "stopped logging". Clearing it makes them active
      again. */
  function setPersonLeft(personId, ym) {
    const clean = /^\d{4}-\d{2}$/.test(String(ym || '')) ? String(ym) : null;
    const person = getPerson(personId);
    if (!person) return null;
    const patch = { id: personId, leftYm: clean };
    if (clean) patch.active = false; else if (person.active === false) patch.active = true;
    return savePerson(patch);
  }
  /** Mark a roster record as an open role / placeholder (true), as a real
      person after all (false), or back to "the name decides" (null). */
  function setPersonPlaceholder(personId, flag) {
    if (!getPerson(personId)) return null;
    return savePerson({ id: personId, isPlaceholder: flag === true ? true : flag === false ? false : null });
  }
  function hasLeftBy(person, ym) { return !!(person && person.leftYm && ym > person.leftYm); }
  /** JOINERS — the month someone started (YYYY-MM), set on the Mapping tab
      when the data cannot tell (e.g. they started mid-way through the first
      month the data covers). Months before it are not expected; the month
      itself is a partial month, shown but not scored. */
  function setPersonJoined(personId, ym) {
    const clean = /^\d{4}-\d{2}$/.test(String(ym || '')) ? String(ym) : null;
    if (!getPerson(personId)) return null;
    return savePerson({ id: personId, joinedYm: clean });
  }
  /** A Clockify user who is not on the roster yet (a new hire the JS sheet
      has not caught up with). One click adds them as a person, pins the
      mapping so their hours land on the next pull, and trails it. */
  function addPersonFromClockify(u) {
    const name = String((u && u.name) || '').trim(); if (!name) return null;
    const existing = Object.values(readDb().people).find(p => namesMatch(p.name, name));
    const person = existing || savePerson({ name, title: String((u && u.title) || '').trim(), homeTeam: '', capacityPct: 100, active: true, isNewHire: false });
    setUserMapping(name, person.id);
    return person;
  }
  function setPersonEmployment(personId, opts) {
    opts = opts || {};
    const patch = { id: personId, updatedAt: new Date().toISOString() };
    if (opts.type === 'internal') patch.nonBillable = true;
    else if (opts.type === 'part' || opts.type === 'full') patch.nonBillable = false;
    if (opts.type === 'full') patch.capacityPct = 100;
    else if (opts.capacityPct != null) patch.capacityPct = Math.max(5, Math.min(100, Math.round(+opts.capacityPct) || 100));
    return savePerson(patch);
  }
  function personEmploymentType(person) {
    if (!person) return 'full';
    if (person.nonBillable) return 'internal';
    return (person.capacityPct != null && person.capacityPct < 100) ? 'part' : 'full';
  }
  function setMonthHours(h) {
    const db = readDb();
    const was = db.meta.monthHours;
    db.meta.monthHours = +h || DEFAULT_MONTH_HOURS;
    writeDb(db);
    // Every expected-hours, burn and compliance figure in the system is
    // measured against this, so a quiet change moves every one of them.
    if (was !== db.meta.monthHours) logStaff('staff-hours', { from: was, to: db.meta.monthHours });
  }
  function monthHours() { return readDb().meta.monthHours || DEFAULT_MONTH_HOURS; }

  /* ===== Practice group — PPM / Change Management / Workplace / … =========
     Fees already split by group: every fee-tool role sits in a project group
     tagged with the service line its revenue is attributed to. People had no
     such tag, so the staffing views could only ever show the whole team.
     person.serviceLine (set on the Mapping tab) is the person's home group,
     from the SAME controlled list the fee tool uses, so one pick scopes
     both sides: their plan, their Clockify hours, and the contract roles
     of that group. Unset reads as PPM — the home practice — so the PPM view
     is right from day one and only the other groups need tagging.

     The page picks a VIEW group (setViewGroup). Only the read-side roll-ups
     consult it — bandwidth, project roll-up, plan vs actual, compliance,
     leaves, macro time, contract plan and gaps. Writes, merges, the raw
     lists (listPeople / listAllocations) and the round trip never do, so a
     scoped view can never drop anyone's data. */
  const DEFAULT_GROUP = 'Program & Project Management';
  function groupList() {
    const S2 = typeof window !== 'undefined' && window.UFC_Store;
    return (S2 && S2.SERVICE_LINES) || [DEFAULT_GROUP, 'Change Management', 'Workplace', 'Relocation', 'Other Savills Group'];
  }
  function personGroup(person) {
    const g = person && person.serviceLine;
    return (g && groupList().includes(g)) ? g : DEFAULT_GROUP;
  }
  function setPersonGroup(personId, line) {
    if (!getPerson(personId)) return null;
    return savePerson({ id: personId, serviceLine: groupList().includes(line) ? line : null });
  }
  let _viewGroup = null;
  function setViewGroup(line) { _viewGroup = groupList().includes(line) ? line : null; }
  function viewGroup() { return _viewGroup; }
  /* A TEAM in view — a revenue leader's reports from the org chart (see
     setOrg / teamPeople). Composes with the group: both must agree. A set
     of project ids narrows the fee projects the same way. */
  let _viewTeam = null, _viewProjects = null;
  function setViewTeam(ids) { _viewTeam = ids ? new Set(ids) : null; }
  function viewTeam() { return _viewTeam ? [..._viewTeam] : null; }
  function setViewProjects(feeIds) {
    if (feeIds) { const set = new Set(feeIds.map(String)); try { [...set].forEach(id => { const par = feeParentId(id); if (par) set.add(par); coChildren(par || id).forEach(c => set.add(c)); }); } catch (e) {} feeIds = [...set]; }
    _viewProjects = feeIds ? new Set(feeIds.map(String)) : null; _feeIndex = null; _feeRecords = null; _sfIndex = null; _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; }
  function viewProjects() { return _viewProjects ? [..._viewProjects] : null; }
  /** Is this person (record or id) in the group being viewed? Hours under an
      id with no roster record (unmatched Clockify names) belong to no group. */
  /* Clockify Reporting is narrower than the rest of a leader's team view:
     only their org reports (BambooHR), never everyone staffed on their
     projects. Set by the staffing page in the team view; null = no limit.
     complianceRows reads it, so the tab, the nudges, the status email and
     every Excel export follow it. */
  let _viewClockifyTeam = null;
  function setViewClockifyTeam(ids) { _viewClockifyTeam = Array.isArray(ids) ? new Set(ids) : null; }
  function viewClockifyTeam() { return _viewClockifyTeam ? [..._viewClockifyTeam] : null; }
  function inView(p) {
    if (_viewTeam) { const id = (p && typeof p === 'object') ? p.id : p; if (!_viewTeam.has(id)) return false; }
    if (!_viewGroup) return true;
    const person = (p && typeof p === 'object') ? p : readDb().people[p];
    return !!person && personGroup(person) === _viewGroup;
  }

  // ---------- the org chart (BambooHR drop) ----------
  /* db.org = { pulledAt, source, takenAt, count, people: { email: { id, name,
     email, title, department, division, location, supervisorEmail,
     supervisor, status, hireDate } } }. Written by setOrg from
     org-latest.json (api/org-daily, or the Pull button on Data Sources);
     lives in staff.json with everything else so every admin and leader sees
     the same tree. */
  function orgRaw() { const o = readDb().org; return (o && o.people) ? o : { pulledAt: '', source: '', takenAt: '', count: 0, people: {} }; }
  /* HAND EDITS to the org chart — db.orgEdits = { key: { manager?, rosterId?,
     hidden?, added?: { name, title }, cleared?, at, by } }, keyed like the
     org (work email, "name:first last", or "man:first last" for someone
     added here). They sit ON TOP of the BambooHR pull: a new pull replaces
     db.org, the edits stay and are applied again. A reset is a cleared:true
     entry, not a delete, so a reset on one browser is not undone by another
     browser's older copy at the next sync (mergeStaffDb: newest "at" wins).
       manager   the key of who they report to ('' = nobody)
       rosterId  the roster person this org record is ('' = not on the roster)
       hidden    left out of the chart (their reports move up to no one) */
  let _orgEff = null;
  function liveOrgEdits(db) { const ed = (db || readDb()).orgEdits || {}; const out = {}; Object.keys(ed).forEach(k => { if (ed[k] && !ed[k].cleared) out[k] = ed[k]; }); return out; }
  function orgDb() {
    const db = readDb(); const o = orgRaw(); const ed = liveOrgEdits(db); const keys = Object.keys(ed);
    if (!keys.length) return o;
    const stamp = o.pulledAt + '|' + o.takenAt + '|' + JSON.stringify(ed);
    if (_orgEff && _orgEff.stamp === stamp) return _orgEff.v;
    const people = {}; Object.keys(o.people).forEach(k => { people[k] = Object.assign({}, o.people[k]); });
    keys.forEach(k => { const a = ed[k].added; if (a && !people[k]) people[k] = { id: '', name: cleanName(a.name), legalName: '', email: k, title: String(a.title || '').trim(), department: '', division: '', location: '', supervisorEmail: '', supervisor: '', status: '', hireDate: '', added: true }; });
    keys.forEach(k => { const e = ed[k], p = people[k]; if (!p) return;
      if ('manager' in e) { p.bambooManager = p.supervisorEmail || ''; p.supervisorEmail = String(e.manager || ''); p.supervisor = (people[p.supervisorEmail] || {}).name || ''; p.edited = true; }
      if ('rosterId' in e) { p.rosterId = String(e.rosterId || ''); p.edited = true; } });
    keys.forEach(k => { if (ed[k].hidden) delete people[k]; });
    const v = Object.assign({}, o, { people, count: Object.keys(people).length, edits: keys.length });
    _orgEff = { stamp, v }; return v;
  }
  /** Every live edit, with the BambooHR record it changes (null for someone added here). */
  function orgEdits() { const ed = liveOrgEdits(); const raw = orgRaw().people; return Object.keys(ed).map(k => Object.assign({ key: k, bamboo: raw[k] || null }, ed[k])); }
  /** Change one person's org record. patch: { manager } | { rosterId } | { hidden } | { added }; null resets every edit on them. */
  function setOrgEdit(key, patch) {
    const k = String(key || '').trim().toLowerCase(); if (!k) throw new Error('No person given.');
    const db = readDb(); db.orgEdits = db.orgEdits || {};
    let by = ''; try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser && window.UFC_Store.getCurrentUser(); by = (u && u.username) || ''; } catch (e) {}
    const at = new Date().toISOString();
    if (patch === null) db.orgEdits[k] = { cleared: true, at, by };
    else {
      if (patch.manager !== undefined && String(patch.manager || '').toLowerCase() === k) throw new Error('Someone cannot report to themselves.');
      const cur = Object.assign({}, (db.orgEdits[k] && !db.orgEdits[k].cleared) ? db.orgEdits[k] : {});
      ['manager', 'rosterId', 'hidden', 'added'].forEach(f => { if (patch[f] === undefined) return; if (patch[f] === null) delete cur[f]; else cur[f] = f === 'manager' ? String(patch[f] || '').toLowerCase() : patch[f]; });
      delete cur.cleared; cur.at = at; cur.by = by;
      db.orgEdits[k] = (Object.keys(cur).filter(f => !['at', 'by'].includes(f)).length) ? cur : { cleared: true, at, by };
    }
    writeDb(db); _orgMatch = null; _orgEff = null;
    try { const S2 = window.UFC_Store; if (S2 && S2.logSystem) S2.logSystem('staff-org-edit', { key: k, patch: patch === null ? 'reset' : patch }); } catch (e) {}
    return orgDb().people[k] || null;
  }
  /** Someone BambooHR does not have (yet): kept as a hand-added org record. */
  function addOrgPerson(name, title, manager) {
    const n = cleanName(name); if (!n) throw new Error('Give the person a name.');
    const k = 'man:' + nkey(flipComma(n));
    if (orgDb().people[k]) throw new Error(n + ' is already on the org chart.');
    setOrgEdit(k, { added: { name: n, title: String(title || '').trim() }, manager: manager || '' });
    return k;
  }
  function orgAt() { return orgDb().pulledAt || ''; }
  function setOrg(drop) {
    const d = drop || {}; const people = {}; const low = (v) => String(v || '').trim().toLowerCase();
    (d.people || []).forEach(p => {
      const e = low(p.email); if (!e) return;
      people[e] = { id: String(p.id || ''), name: cleanName(p.name), legalName: cleanName(p.legalName || ''), email: e, title: String(p.title || '').trim(), department: String(p.department || '').trim(), division: String(p.division || '').trim(), location: String(p.location || '').trim(),
        supervisorEmail: low(p.supervisorEmail), supervisor: String(p.supervisor || '').trim(), status: String(p.status || '').trim(), hireDate: String(p.hireDate || '').slice(0, 10) };
    });
    const db = readDb();
    db.org = { pulledAt: String(d.pulledAt || ''), source: String(d.source || 'bamboohr'), takenAt: new Date().toISOString(), count: Object.keys(people).length, unresolved: (d.unresolvedSupervisors || []).map(String).slice(0, 50), people };
    writeDb(db); _orgMatch = null;
    try { const S2 = window.UFC_Store; if (S2 && S2.logSystem) S2.logSystem('staff-org', { pulledAt: db.org.pulledAt, people: db.org.count, source: db.org.source }); } catch (e) {}
    return db.org;
  }
  function orgPerson(email) { return orgDb().people[String(email || '').trim().toLowerCase()] || null; }
  /** Everyone under a person, however many levels down (depth 1 = direct). Cycles are cut. */
  function orgTeam(email) {
    const root = String(email || '').trim().toLowerCase(); if (!root) return [];
    const byBoss = {}; Object.values(orgDb().people).forEach(p => { if (p.supervisorEmail) (byBoss[p.supervisorEmail] = byBoss[p.supervisorEmail] || []).push(p); });
    const out = []; const seen = new Set([root]);
    const walk = (e, depth) => { (byBoss[e] || []).sort((a, b) => a.name.localeCompare(b.name)).forEach(p => { if (seen.has(p.email)) return; seen.add(p.email); out.push(Object.assign({ depth }, p)); walk(p.email, depth + 1); }); };
    walk(root, 1); return out;
  }
  /** The people with reports — who can have a team view. */
  function orgManagers() { const n = {}; Object.values(orgDb().people).forEach(p => { if (p.supervisorEmail) n[p.supervisorEmail] = (n[p.supervisorEmail] || 0) + 1; }); return Object.keys(n).map(e => Object.assign({ reports: n[e] }, orgPerson(e) || { email: e, name: e })).sort((a, b) => b.reports - a.reports); }
  /** Org record → roster person: by the address the roster reaches them at
      (typed, Clockify's, the directory's, or the firm's pattern), else by name. */
  let _orgMatch = null;
  function orgMatch() {
    const stamp = (readDb().meta || {}).updatedAt + '|' + orgAt();
    if (_orgMatch && _orgMatch.stamp === stamp) return _orgMatch;
    const roster = listPeople(); const byEmail = {}; roster.forEach(p => { const e = personEmail(p).email; if (e && !byEmail[e]) byEmail[e] = p.id; });
    const byOrgEmail = {}, byPerson = {}, unmatched = [];
    Object.values(orgDb().people).forEach(op => {
      if ('rosterId' in op) { if (op.rosterId && listPeople().some(p => p.id === op.rosterId)) { byOrgEmail[op.email] = op.rosterId; byPerson[op.rosterId] = op.email; } else unmatched.push(op); return; }   // set by hand on the org editor
      let pid = byEmail[op.email];
      if (!pid) { const hit = roster.find(p => !p.isPool && (namesMatch(p.name, op.name) || (op.legalName && namesMatch(p.name, op.legalName)))); if (hit) pid = hit.id; }
      if (pid) { byOrgEmail[op.email] = pid; byPerson[pid] = op.email; } else unmatched.push(op);
    });
    const rosterUnmatched = roster.filter(p => !byPerson[p.id] && !p.isPool && p.active !== false);
    return (_orgMatch = { stamp, byOrgEmail, byPerson, unmatched, rosterUnmatched });
  }
  /** A leader's team as roster people: the leader, then everyone under them
      in the org chart who is on the roster. */
  /** A signed-in person → their BambooHR record. By the sign-in address first;
      when the Box login is not their work email (an alias, a personal
      address), by the roster record that address reaches and that record's
      org match; last, by name when exactly one org record carries it. */
  function orgSelf(email, name) {
    const e = String(email || '').trim().toLowerCase();
    const direct = orgPerson(e); if (direct) return direct;
    if (!Object.keys(orgDb().people).length) return null;
    const m = orgMatch();
    const self = e && listPeople().find(p => !p.isPool && personEmail(p).email === e);
    if (self && m.byPerson[self.id]) return orgPerson(m.byPerson[self.id]);
    const nm = String(name || '').trim(); if (!nm) return null;
    const hits = Object.values(orgDb().people).filter(op => namesMatch(op.name, nm) || (op.legalName && namesMatch(op.legalName, nm)));
    return hits.length === 1 ? hits[0] : null;
  }
  function teamPeople(email, name) {
    const m = orgMatch(); const e = String(email || '').trim().toLowerCase();
    const lead = orgSelf(e, name); const members = orgTeam(lead ? lead.email : e);
    const ids = []; const seen = new Set();
    const add = (op) => { const pid = m.byOrgEmail[op.email]; if (pid && !seen.has(pid)) { seen.add(pid); ids.push(pid); } };
    if (lead) add(lead); else { const self = listPeople().find(p => personEmail(p).email === e); if (self) { seen.add(self.id); ids.push(self.id); } }
    members.forEach(add);
    return { email: e, leader: lead, org: members, ids, offRoster: members.filter(op => !m.byOrgEmail[op.email]) };
  }
  /** What a leader's team view covers. People: their org team, plus anyone
      allocated to a project they lead. Projects: the ones they lead (the
      same wall as Revenue Projections), plus every project one of their
      people is allocated to. Either side can be empty; both empty means
      there is no team view for this person. */
  function teamScope(email, user) {
    const feeIds = new Set(); const S2 = window.UFC_Store; let u = user; try { u = u || (S2 && S2.getCurrentUser && S2.getCurrentUser()); } catch (e) {}
    const t = teamPeople(email, u && u.name); const ids = new Set(t.ids);
    try { (S2.listProjects() || []).forEach(p => { if (!(S2.isChangeOrder && S2.isChangeOrder(p)) && S2.userOwnsProject(p, u)) feeIds.add(String(p.id)); }); } catch (e) {}
    const al = readDb().allocations;
    al.forEach(a => { if (a.feeId && feeIds.has(String(a.feeId)) && a.personId) ids.add(a.personId); });
    al.forEach(a => { if (a.feeId && ids.has(a.personId)) feeIds.add(String(a.feeId)); });
    return { email: t.email, people: [...ids], projects: [...feeIds], team: t };
  }
  function teamProjects(email, user) { return teamScope(email, user).projects; }
  /** Is this fee-tool role in the viewed group — by the service line of the
      project group it sits in, the same rule Revenue Projections filters on. */
  function feeRoleInView(p, r) {
    if (!_viewGroup) return true;
    const S2 = window.UFC_Store;
    const g = ((p && p.groups) || []).find(x => x.id === (r && r.groupId));
    const lines = S2.serviceLinesOfGroup ? S2.serviceLinesOfGroup(g) : [S2.serviceLineOfGroup(g)];
    return lines.includes(_viewGroup);
  }

  // ---------- allocations ----------
  /* WRITE GUARD. The staffing page installs one while a revenue leader works
     in a scoped view: it is asked before every allocation save or delete and
     every contract-gap dismiss/restore, and returns a reason to refuse (or
     nothing to allow). Living here, under every write path, means no button
     on the page can go around it. No guard (every other page, every admin
     view) = no change in behaviour. */
  /* What a revenue leader may change, as a pure rule (the staffing page's
     guard calls it). Sarah, 2026-12-21: a leader gets the same edit and
     delete as an admin on every allocation they can see, i.e. any row for
     someone in their team view, whichever leader's project it is on, plus
     any row on a project they own. A leave or internal line: their team
     only. Anything else (someone outside the team on another leader's
     project) is still refused. ctx: { ownsFee(feeId), team: [personId] | null } */
  function leaderMayWrite(row, ctx) {
    const c = ctx || {}; const team = Array.isArray(c.team) ? c.team : null;
    const mine = !!(row && row.personId && team && team.includes(row.personId));
    if (row && row.feeId) return (mine || (c.ownsFee && c.ownsFee(row.feeId))) ? null : 'That allocation is for someone outside your team, on another leader\'s project. Ask them, or an admin, to change it.';
    if (row && row.internal) return (!team || mine) ? null : 'You can log leave and internal time only for people on your team.';
    return mine ? null : 'Only an admin can change a row that is not on one of your projects or your team.';
  }
  let _writeGuard = null;
  function setWriteGuard(fn) { _writeGuard = typeof fn === 'function' ? fn : null; }
  function guardWrite(kind, row) {
    if (!_writeGuard || !row) return;
    const why = _writeGuard(kind, row);
    if (why) { const e = new Error(String(why)); e.writeGuard = true; throw e; }
  }
  const gapKeyRow = (key) => { const m = /^fee:([^|]+)\|/.exec(String(key || '')); return m ? { feeId: m[1] } : { legacyName: String(key || '') }; };
  function listAllocations() { return readDb().allocations.slice(); }
  /** A typed or picked project → { feeId } | { internal } | null. Accepts a
      fee id, a key, a label, an internal line's label. */
  function projectRefToTarget(ref) {
    const key = keyForRef(ref); if (!key) return null;
    const { kind, id } = keyParts(key);
    if (kind === 'fee') return { feeId: id };
    if (kind === 'int') return { internal: id };
    return null;
  }
  function saveAllocation(a) {
    const db = readDb();
    // The row is keyed on a fee project (or an internal line). A caller that
    // still hands us a project NAME gets it resolved; a name nothing matches
    // is kept as a legacy row that the page flags as "needs a project".
    if (!a.feeId && !a.internal) {
      const t = projectRefToTarget(a.project);
      if (t) Object.assign(a, t); else a.legacyName = a.legacyName || a.project || '';
    }
    if (a.feeId) { delete a.internal; delete a.legacyName; }
    else if (a.internal) { delete a.legacyName; }
    if (_writeGuard) {   // both the row as it will be and the row as it was must be allowed
      guardWrite('save', a);
      if (a.id) guardWrite('save', db.allocations.find(x => x.id === a.id) || storedAlloc(a.id));
    }
    // ensure the person exists in the roster. Names like "Pooled Support"
    // are contract pools — a shared bucket several people bill toward, not
    // an individual — flagged so views can label them.
    if (a.personId && !db.people[a.personId]) {
      db.people[a.personId] = { id: a.personId, name: a.personName || a.personId, isNewHire: false, isPool: /\bpool/i.test(a.personName || ''), title: '', homeTeam: '', capacityPct: 100, active: true };
    }
    if (!a.start || !/^\d{4}-\d{2}$/.test(String(a.start))) throw new Error('An allocation needs a start month (YYYY-MM).');
    if (a.end && String(a.end) < String(a.start)) throw new Error('An allocation cannot end before it starts.');
    const owner = db.people[a.personId] || { name: a.personName || '' };
    a.pct = clampFor(a.pct, owner);
    a.updatedAt = new Date().toISOString();
    try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser(); if (u && u.username) a.updatedBy = u.username; } catch (e) {}
    const prev = a.id ? storedAlloc(a.id) : null;
    /* A row accepted from the contract remembers what the contract said.
       Editing it changes the staffing PLAN only — the fee record is never
       touched — and the original figure rides along so every view can show
       "contract 50% → now 30%". Rows accepted before this existed get their
       pre-edit values frozen as the contract figure the first time someone
       changes them (they were created straight from the contract). */
    if (prev) {
      if (!a.contractRole && prev.contractRole) a.contractRole = prev.contractRole;
      if (!a.contractResource && prev.contractResource) a.contractResource = prev.contractResource;
      if (prev.contract) a.contract = prev.contract;
      else if ((prev.contractRole || prev.contractResource) && !a.contract) a.contract = { pct: clampFor(prev.pct, owner), start: prev.start || null, end: prev.end || null, frozenAt: new Date().toISOString() };
    }
    if (!a.id) { a.id = 'al_' + Math.random().toString(36).slice(2, 9); db.allocations.push(a); }
    else { const i = db.allocations.findIndex(x => x.id === a.id); if (i >= 0) db.allocations[i] = a; else db.allocations.push(a); }
    writeDb(db);
    const who = a.personName || (db.people[a.personId] || {}).name || a.personId || 'someone';
    if (!prev) {
      logStaff('staff-alloc-add', { person: who, project: a.project || '', client: a.client || '',
        start: a.start || '', end: a.end || '', pct: a.pct }, feeIdForAlloc(a));
    } else {
      const changes = diffFields(prev, a, ALLOC_FIELDS);
      if (changes.length) logStaff('staff-alloc', { person: who, project: a.project || '',
        client: a.client || '', changes }, feeIdForAlloc(a));
    }
    return a;
  }
  /** How an allocation differs from the contract it was accepted from —
      null when it never came from a contract or still matches it. */
  function allocContractDrift(a) {
    const c = a && a.contract; if (!c) return null;
    const owner = (readDb().people || {})[a.personId] || { name: a.personName || '' };
    const pctChanged = clampFor(c.pct, owner) !== clampFor(a.pct, owner);
    const datesChanged = (c.start || null) !== (a.start || null) || (c.end || null) !== (a.end || null);
    if (!pctChanged && !datesChanged) return null;
    return { pct: clampFor(c.pct, owner), start: c.start || null, end: c.end || null, pctChanged, datesChanged };
  }
  /** Soft-delete: keep a tombstone so the deletion survives a merge with a
      teammate's copy instead of the row resurrecting from their file. */
  function deleteAllocation(id) {
    const db = readDb();
    const gone = db.allocations.find(x => x.id === id) || storedAlloc(id);
    guardWrite('delete', gone);
    db.allocations = db.allocations.filter(x => x.id !== id);
    db.deleted = db.deleted || {};
    db.deleted[id] = new Date().toISOString();
    writeDb(db);
    if (gone) logStaff('staff-alloc-remove', {
      person: gone.personName || (db.people[gone.personId] || {}).name || gone.personId || '',
      project: gone.project || '', client: gone.client || '',
      start: gone.start || '', end: gone.end || '', pct: gone.pct,
    }, feeIdForAlloc(gone));
  }

  /* ===== Multi-user merge =================================================
     staff.json is a whole-file document in Box, so two people editing at once
     used to mean last-write-wins: the second push replaced the first person's
     rows wholesale. This merges at the RECORD level instead — newest edit per
     allocation wins, tombstones are honoured, and roster/actuals/mapping keys
     are unioned. Called by the Box adapter when an upload hits a 412 (someone
     saved first) and on any refresh pull. */
  const TOMB_TTL_DAYS = 90;
  function mergeStaffDb(remote, local) {
    if (!remote || !remote.allocations) return local;
    if (!local || !local.allocations) return remote;
    const out = defaultDb();

    // Tombstones: union, keeping the latest delete time per id.
    const tombs = Object.assign({}, remote.deleted || {});
    Object.entries(local.deleted || {}).forEach(([id, ts]) => {
      if (!tombs[id] || ts > tombs[id]) tombs[id] = ts;
    });

    // Allocations: newest updatedAt wins per id; a record edited AFTER the
    // tombstone was written counts as a deliberate re-add and survives.
    const byId = {};
    (remote.allocations || []).forEach(a => { if (a && a.id) byId[a.id] = a; });
    (local.allocations || []).forEach(a => {
      if (!a || !a.id) return;
      const r = byId[a.id];
      if (!r || (a.updatedAt || '') >= (r.updatedAt || '')) byId[a.id] = a;
    });
    out.allocations = Object.values(byId).filter(a => {
      const t = tombs[a.id];
      return !t || (a.updatedAt || '') > t;
    });

    // Seed-dupe guard: identical person+project+window+pct rows under
    // DIFFERENT ids are two copies of the same auto-seeded allocation (per-
    // browser seed ids used to be random). Keep the newest-edited copy —
    // there is no legitimate reason for byte-identical twins.
    {
      const seen = {};
      out.allocations.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      out.allocations = out.allocations.filter(a => {
        const k = [a.personId, a.project, a.start, a.end, a.pct].join('|');
        if (seen[k]) return false;
        seen[k] = true;
        return true;
      });
    }

    // Drop tombstones older than the TTL, and any the winning record overrode.
    const cutoff = new Date(Date.now() - TOMB_TTL_DAYS * 86400000).toISOString();
    out.deleted = {};
    Object.entries(tombs).forEach(([id, ts]) => {
      if (ts >= cutoff && !out.allocations.some(a => a.id === id)) out.deleted[id] = ts;
    });

    // Roster: union by id. Per-person updatedAt decides when both sides have it;
    // otherwise the local edit wins (this user just acted).
    out.people = Object.assign({}, remote.people || {});
    Object.entries(local.people || {}).forEach(([id, lp]) => {
      const rp = out.people[id];
      if (!rp) { out.people[id] = lp; return; }
      if ((lp.updatedAt || '') >= (rp.updatedAt || '')) out.people[id] = lp;
    });
    // Person tombstones ('person:<id>' keys in deleted) — a duplicate person
    // record merged away by Data Repair must not resurrect from a stale tab.
    Object.keys(out.people).forEach(id => { if (tombs['person:' + id]) delete out.people[id]; });

    // Actuals + mappings: key-wise union, local wins on a clash. Every
    // mappings sub-key the app writes to (staff.js:setUserMapping,
    // setProjectMapping → clockify, setTitleMapping, setUserExclusion,
    // flagMapping) must be listed here — a key missing from this union is
    // silently dropped on every merge, not just when it clashes.
    /* ACTUALS are not edited by hand: every row comes from one import (the
       daily drop, a CSV, the API), which REPLACES the months it covers. Two
       copies of staff.json can therefore hold the same hours under different
       keys — a project folded to its fee name in one copy and not the other,
       a Clockify user mapped to a different person, a person merged away —
       and a key-wise union would keep both and show the hours twice. So the
       side with the newer import wins wholesale, and its import stamps come
       with it. (November 2026: a stale tab doubled a month this way.) */
    const rImp = (remote.meta || {}).clockifyImportedAt || '', lImp = (local.meta || {}).clockifyImportedAt || '';
    const actualsFrom = lImp > rImp ? local : remote;
    out.actuals = Object.assign({}, actualsFrom.actuals || {});
    out.actualsSkipped = Object.assign({}, actualsFrom.actualsSkipped || {});   // the same import's left-out hours travel with it
    // hours left under a person merged away (Data Repair, mergePeople) belong to nobody the views can show
    const mergedAway = Object.assign({}, (remote.meta || {}).mergedPeople || {}, (local.meta || {}).mergedPeople || {});
    Object.keys(out.actuals).forEach(k => { const pid = k.split('|')[0]; if (mergedAway[pid] || tombs['person:' + pid]) { const to = mergedAway[pid] && mergedAway[pid].into; if (to && out.people[to]) { const nk2 = to + k.slice(pid.length); out.actuals[nk2] = Math.round(((out.actuals[nk2] || 0) + out.actuals[k]) * 10) / 10; } delete out.actuals[k]; } });
    const rMap = remote.mappings || {}, lMap = local.mappings || {};
    const unionUserX = () => {
      const merged = Object.assign({}, rMap.userX || {});
      Object.entries(lMap.userX || {}).forEach(([k, arr]) => { merged[k] = [...new Set([...(merged[k] || []), ...(arr || [])])]; });
      return merged;
    };
    // fee: each key is now an ARRAY of fee-project ids (multi-link) — union
    // rather than last-write-wins, so two people pinning DIFFERENT fee
    // projects to the same matrix project around the same time both survive
    // instead of one silently clobbering the other's addition.
    const unionFee = () => {
      const asArr = (v) => Array.isArray(v) ? v : (v ? [v] : []);
      const merged = {};
      new Set([...Object.keys(rMap.fee || {}), ...Object.keys(lMap.fee || {})]).forEach(k => {
        merged[k] = [...new Set([...asArr((rMap.fee || {})[k]), ...asArr((lMap.fee || {})[k])])];
      });
      return merged;
    };
    out.mappings = {
      users: Object.assign({}, rMap.users || {}, lMap.users || {}),
      clockify: Object.assign({}, rMap.clockify || {}, lMap.clockify || {}),     // Clockify project → fee project / internal line / ignore
      projects: Object.assign({}, rMap.projects || {}, lMap.projects || {}),
      fee: unionFee(),
      titles: Object.assign({}, rMap.titles || {}, lMap.titles || {}),
      renames: Object.assign({}, rMap.renames || {}, lMap.renames || {}),
      personAliases: Object.assign({}, rMap.personAliases || {}, lMap.personAliases || {}),
      userX: unionUserX(),
    };

    /* Dismissed contract-staffing rows are a team decision, so they must
       survive the round trip like any other shared state. A top-level key
       left out of this merge is dropped on EVERY sync, not just on a clash —
       which is how a lock once vanished on refresh. Union, newest wins. */
    {
      const merged = Object.assign({}, remote.dismissedGaps || {});
      Object.entries(local.dismissedGaps || {}).forEach(([k, v]) => {
        const r = merged[k];
        if (!r || (v && v.at || '') >= (r.at || '')) merged[k] = v;
      });
      if (Object.keys(merged).length) out.dismissedGaps = merged;
    }

    // Rows are keyed on fee ids, so a stale tab cannot split a project in two
    // by name any more; exact twins (same person/key/window/pct) still fold.
    {
      const seen = {};
      out.allocations.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      out.allocations = out.allocations.filter(a => {
        const k = [a.personId, allocKey(a), a.start, a.end, a.pct].join('|');
        if (seen[k]) return false;
        seen[k] = true;
        return true;
      });
    }

    // Meta: whichever side was written last.
    const rMeta = remote.meta || {}, lMeta = local.meta || {};
    const localNewer = (lMeta.updatedAt || '') >= (rMeta.updatedAt || '');
    out.meta = localNewer ? Object.assign({}, rMeta, lMeta) : Object.assign({}, lMeta, rMeta);
    // the Clockify stamps travel with the actuals they describe, whichever side wrote its meta last
    { const am = actualsFrom.meta || {}; ['clockifyImportedAt', 'clockifyMonths', 'clockifyDropAt', 'clockifyDropTakenAt'].forEach(k => { if (am[k] !== undefined) out.meta[k] = am[k]; else delete out.meta[k]; }); }
    // Last-worked days merge per person, newest wins — never one side's whole map.
    out.meta.lastWorked = Object.assign({}, rMeta.lastWorked || {});
    Object.entries(lMeta.lastWorked || {}).forEach(([pid, d]) => { if (!out.meta.lastWorked[pid] || d > out.meta.lastWorked[pid]) out.meta.lastWorked[pid] = d; });
    // Lateness: its own stamp, because it arrives on its own schedule.
    out.lateness = (((lMeta.latenessAt || '') >= (rMeta.latenessAt || '')) ? local.lateness : remote.lateness)
                   || local.lateness || remote.lateness || [];
    /* Anything this function does not know about yet travels with whichever
       copy was written last instead of being dropped. `lateness` was lost on
       every refresh for exactly this reason; the next field must not be. */
    const newest = localNewer ? local : remote, other = localNewer ? remote : local;
    Object.keys(Object.assign({}, other, newest)).forEach(k => {
      if (!(k in out)) out[k] = newest[k] !== undefined ? newest[k] : other[k];
    });
    // The org chart: the newer BambooHR pull wins whole; hand edits merge per person, newest wins.
    { const ro = remote.org, lo = local.org; const pick = (lo && lo.people && (!ro || !ro.people || (lo.pulledAt || '') >= (ro.pulledAt || ''))) ? lo : ro; if (pick && pick.people) out.org = pick; }
    { const re = remote.orgEdits || {}, le = local.orgEdits || {}; const ed = Object.assign({}, re); Object.keys(le).forEach(k => { if (!ed[k] || (le[k].at || '') >= (ed[k].at || '')) ed[k] = le[k]; }); if (Object.keys(ed).length) out.orgEdits = ed; }
    out.schemaVersion = SCHEMA;
    return out;
  }

  /** Merge a remote snapshot into the local db and persist WITHOUT pushing
      (the caller is mid-push and will upload the result itself). */
  /** A local db that is nothing but an untouched auto-seed (fresh browser,
      incognito, cleared cache) contributes NOTHING worth merging — and merging
      it into real Box data duplicates every seeded allocation, because seed
      row ids are minted per-browser. Detect and REPLACE instead. */
  function isPristineSeed(db) {
    return !!(db.meta && db.meta.matrixImportedAt)
      && (db.allocations || []).every(a => !a.updatedAt)
      && !Object.keys(db.actuals || {}).length
      && !Object.keys((db.mappings || {}).fee || {}).length
      && !Object.keys((db.mappings || {}).clockify || {}).length
      && !Object.keys((db.mappings || {}).users || {}).length
      && !Object.keys(db.deleted || {}).length;
  }

  /* ===== One set of numbers for everyone =====
     Two browsers in the same meeting showed two sets of hours (November 2026):
     each had merged Box's copy into its own, and whatever was only in that
     browser survived the merge. The merge exists for one reason — an edit
     saved here that never reached Box (offline, a failed push, a closed tab)
     must not be lost. So that is now the only time it runs. The marker below
     records the local stamp that last landed in Box; a browser whose local
     copy is at that stamp holds nothing Box lacks, and on open (and every
     refresh) it takes Box's file WHOLESALE. Only a browser with an unpushed
     edit merges — and then pushes the result, so it is at the marker too. */
  const PUSHED_KEY = 'ufc_staff_pushed_v1', REV_KEY = 'ufc_staff_rev_v1';
  /* A local write counter, not a timestamp: two writes can share a
     millisecond (the tests proved it), and Box's stamp is rewritten by the
     model normalisation that runs on every take. The counter lives in this
     browser only and is never part of staff.json. */
  function currentRev() { let r = 0; try { r = parseInt(localStorage.getItem(REV_KEY) || '0', 10) || 0; } catch (e) {} return r; }
  function bumpRev() { const r = currentRev() + 1; try { localStorage.setItem(REV_KEY, String(r)); } catch (e) {} return r; }
  function markPushed(rev) { try { if (rev == null) localStorage.removeItem(PUSHED_KEY); else localStorage.setItem(PUSHED_KEY, String(rev)); } catch (e) {} }
  /** True when this browser's copy carries an edit that has not landed in Box. */
  function hasUnpushedEdits(db) {
    db = db || readDb();
    if (!db || !db.meta || !db.meta.updatedAt) return false;        // nothing ever edited here
    if (isPristineSeed(db)) return false;
    let pushed = null; try { pushed = localStorage.getItem(PUSHED_KEY); } catch (e) {}
    return pushed !== String(currentRev());
  }
  /** Take Box's staff.json: wholesale when nothing here is unpushed, merged
      otherwise. Returns 'replaced' | 'merged' | null (nothing usable came). */
  function adoptRemote(remote) {
    if (!remote || !remote.people || !remote.allocations) return null;
    if (hasUnpushedEdits()) { mergeFromRemote(remote); return 'merged'; }
    hydrateFromRemote(remote);
    markPushed(currentRev());        // what is here now IS Box's copy (plus the normalisation every browser applies alike)
    return 'replaced';
  }
  /** Send the current copy through the push hook now (after a merge that
      carried unpushed edits, so this browser lands at the marker too). */
  function pushNow() { if (_push) { try { _push(readDb()); return true; } catch (e) { console.warn('staff push failed', e); } } return false; }

  function mergeFromRemote(remote) {
    const local = readDb();
    const merged = isPristineSeed(local) ? remote : mergeStaffDb(remote, local);
    safeSet(JSON.stringify(merged));
    _dbCache = merged;
    _feeIndex = null; _feeRecords = null; _sfIndex = null; _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; _cpMemo = null;   // fee-tool project list may have changed too
    ensureModel(merged);
    return merged;
  }

  /** Create a person id for a typed name (reuse if a matching person exists). */
  function personIdForName(name) {
    const db = readDb();
    const hit = Object.values(db.people).find(p => namesMatch(p.name, name));
    return hit ? hit.id : slug(name);
  }

  // ---------- window / distinct ----------
  /** Every project with an allocation, by label (fee label, internal line,
      or a legacy name still waiting for a project). */
  function distinctProjects() {
    const s = new Set(); readDb().allocations.forEach(a => a.project && s.add(a.project));
    return [...s].sort();
  }
  /** The same set as keys, with what each one is. */
  function planProjects() {
    const seen = {}; readDb().allocations.forEach(a => { const k = allocKey(a); if (!seen[k]) seen[k] = Object.assign(describeKey(k), { client: a.client || describeKey(k).client }); });
    return Object.values(seen).sort((x, y) => x.label.localeCompare(y.label));
  }
  function distinctClients() {
    const s = new Set(); readDb().allocations.forEach(a => a.client && s.add(a.client));
    return [...s].sort();
  }
  /** The month span covered by all allocations, clamped to something sane. */
  function allocationWindow() {
    const al = readDb().allocations; let lo = null, hi = null;
    al.forEach(a => { if (a.start && (!lo || a.start < lo)) lo = a.start; if (a.end && (!hi || a.end > hi)) hi = a.end; });
    return { lo: lo || currentYM(), hi: hi || ymAdd(currentYM(), 11) };
  }

  // ---------- ENGINE: bandwidth / utilization ----------
  function allocActiveIn(a, ym) { return !!(a && a.start && a.start <= ym && ym <= allocEnd(a)); }

  /* ---------- logging time with nothing planned against it ----------
     Two different holes, both of which end with real hours nobody is looking
     at, and both raised on the Aug 13 review:

     1. NOT ON THE ROSTER. Clockify hours under a name the roster doesn't
        know land under an 'unmatched:' id. Jeff's own hours were invisible
        for exactly this reason — no allocation meant no roster record meant
        no match. These already surface in the import's unmatched list.
     2. ON THE ROSTER, NO ALLOCATION. Quieter and worse: the person matches,
        their hours are stored and costed, but nothing is planned against
        them — so plan-vs-actual compares real burn to zero and the load
        chart shows them free while they are working.

     This reports (2), which had nowhere to appear at all. */
  function loggingWithoutAllocation(monthsList) {
    const db = readDb();
    const inWin = new Set(monthsList || []);
    const byPerson = {};
    Object.entries(db.actuals || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const pid = k.slice(0, i1), proj = k.slice(i1 + 1, i2), ym = k.slice(i2 + 1);
      if (inWin.size && !inWin.has(ym)) return;
      const res = resolveClockify(proj);
      if ((res && (res.internal || res.ignore)) || isMacroProject(proj)) return;   // internal time needs no allocation
      const e = byPerson[pid] || (byPerson[pid] = { pid, hours: 0, projects: {} });
      e.hours += h; e.projects[proj] = (e.projects[proj] || 0) + h;
    });
    const out = [];
    Object.values(byPerson).forEach(e => {
      if (String(e.pid).startsWith('unmatched:')) return;    // case (1) — reported by the importer
      const person = db.people[e.pid];
      if (!person) return;
      if (!inView(person)) return;
      if (person.nonBillable) return;                         // overhead staff need no allocation
      const winEnd = inWin.size ? [...inWin].sort().pop() : null;
      const covers = (db.allocations || []).some(a => a.personId === e.pid && a.start &&
        (!inWin.size || monthsBetween(a.start, a.end || winEnd).some(m => inWin.has(m))));
      if (covers) return;
      out.push({
        person, hours: Math.round(e.hours * 10) / 10,
        projects: Object.entries(e.projects).map(([name, hrs]) => ({ name, hours: Math.round(hrs * 10) / 10 }))
          .sort((a, b) => b.hours - a.hours),
      });
    });
    return out.sort((a, b) => b.hours - a.hours);
  }

  /* ---------- duplicate allocations ----------
     The same person allocated to the same project over OVERLAPPING months,
     across two or more rows. On the Aug 13 review this is what put Danielle
     at 200% ("I think it's the same thing twice") — the load charts add both
     rows, so every over-allocation number downstream is wrong until one goes.

     Sequential rows on one project (phase 1 then phase 2) are normal and are
     NOT flagged — only overlapping windows are. Two genuine concurrent roles
     are possible too, which is exactly why this REPORTS and never deletes:
     the rows are shown with their overlap so a human decides. */
  /* ---------- AWARDED SYNC ----------
     A fee project moves to Won / Active / Closed in the fee tool, but the
     staffing rows on it were entered as Pursuit · Opportunity and nothing
     moves them — so firm bandwidth leaves them out and Insights still counts
     them as pursuit exposure. awardMismatches() lists those rows, grouped by
     project, each with what to do:
       award   — no awarded row for that person covers it: flip it to Active · Awarded
       remove  — the person already holds an awarded row on the project that
                 covers this window: the pursuit row was left behind, and
                 flipping it would count them twice
       review  — an awarded row overlaps part of it: a person has to decide
     markAwarded() applies award / remove through the ordinary verbs, so the
     write guard and the change log see every row. */
  const isPursuitRow = (a) => a.status === 'Pursuit' || a.type === 'Opportunity';
  function awardMismatches() {
    const S2 = window.UFC_Store;
    const booked = (S2 && S2.BOOKED_STATUSES) || new Set(['won', 'active', 'closed']);
    const all = readDb().allocations || [];
    const byFee = {};
    all.forEach(a => {
      if (!a || !a.feeId || !isPursuitRow(a) || !a.start) return;
      if (!inView(a.personId)) return;
      const d = describeKey('fee:' + a.feeId);
      if (d.missing || !booked.has(d.status)) return;
      const firm = all.filter(b => b !== a && b.feeId === a.feeId && b.personId === a.personId && !isPursuitRow(b) && b.start
        && b.start <= allocEnd(a) && a.start <= allocEnd(b));
      const covers = firm.find(b => b.start <= a.start && allocEnd(b) >= allocEnd(a));
      const row = { alloc: a, action: covers ? 'remove' : firm.length ? 'review' : 'award', firm: covers || firm[0] || null };
      const g = byFee[a.feeId] || (byFee[a.feeId] = { feeId: a.feeId, project: d.label, client: d.client || a.client || '', status: d.status, rows: [] });
      g.rows.push(row);
    });
    return Object.values(byFee).sort((x, y) => x.project.localeCompare(y.project));
  }
  /** Apply the award sync to the given allocation ids (default: every
      award/remove row awardMismatches() finds). Review rows are never touched.
      Returns { awarded, removed, skipped } — skipped = refused by the guard. */
  function markAwarded(ids) {
    const want = ids ? new Set(ids) : null;
    const out = { awarded: 0, removed: 0, skipped: 0 };
    awardMismatches().forEach(g => g.rows.forEach(r => {
      if (r.action === 'review') return;
      if (want && !want.has(r.alloc.id)) return;
      try {
        if (r.action === 'remove') { deleteAllocation(r.alloc.id); out.removed++; }
        else { saveAllocation(Object.assign({}, r.alloc, { status: 'Active', type: 'Awarded' })); out.awarded++; }
      } catch (e) { if (e && e.writeGuard) out.skipped++; else throw e; }
    }));
    return out;
  }

  function duplicateAllocations() {
    const db = readDb();
    const groups = {};
    (db.allocations || []).forEach(a => {
      if (!a || !a.personId) return;
      if (a.internal === 'leave' || isLeaveProject(a.project)) return;            // leave rows legitimately repeat
      if (!inView(a.personId)) return;
      if (isGroupPerson(db.people[a.personId] || { name: a.personName })) return;   // a group's rows add up to more heads, not a double count
      const k = a.personId + '|' + allocKey(a);
      (groups[k] = groups[k] || []).push(a);
    });
    const overlaps = (x, y) => {
      const xs = x.start || '', xe = allocEnd(x);
      const ys = y.start || '', ye = allocEnd(y);
      if (!xs || !ys) return false;
      return xs <= ye && ys <= xe;
    };
    const out = [];
    Object.values(groups).forEach(rows => {
      if (rows.length < 2) return;
      // Only keep rows that actually collide with another row in the group.
      const hit = rows.filter(r => rows.some(o => o !== r && overlaps(r, o)));
      if (hit.length < 2) return;
      const person = db.people[hit[0].personId] || { id: hit[0].personId, name: hit[0].personName || hit[0].personId };
      // The months where the doubling actually bites, and by how much.
      const months = {};
      hit.forEach(r => monthsBetween(r.start, r.end || ymAdd(r.start, 11)).forEach(m => {
        months[m] = (months[m] || 0) + (parseFloat(r.pct) || 0);
      }));
      const worst = Object.entries(months).sort((a, b) => b[1] - a[1])[0] || ['', 0];
      out.push({
        person, project: hit[0].project,
        rows: hit.slice().sort((a, b) => (a.start || '').localeCompare(b.start || '')),
        worstMonth: worst[0], worstPct: Math.round(worst[1]),
        /* Byte-identical twins (same window AND same %) are almost certainly
           one row saved twice — worth saying so, since that needs no thought. */
        identical: hit.length === 2 && hit[0].start === hit[1].start
          && (hit[0].end || '') === (hit[1].end || '')
          && (parseFloat(hit[0].pct) || 0) === (parseFloat(hit[1].pct) || 0),
      });
    });
    return out.sort((a, b) => b.worstPct - a.worstPct || a.person.name.localeCompare(b.person.name));
  }

  /** Total allocation % for a person in a given month (point-in-time). */
  function personLoad(personId, ym, opts) {
    const includePursuit = !opts || opts.includePursuit !== false;
    return readDb().allocations.reduce((s, a) => {
      if (a.personId !== personId) return s;
      if (!includePursuit && (a.status === 'Pursuit' || a.type === 'Opportunity')) return s;
      return s + (allocActiveIn(a, ym) ? (a.pct || 0) : 0);
    }, 0);
  }

  /** Bandwidth grid: rows = people, each with per-month load %. `opts.months`
      = array of YYYY-MM. Returns [{person, byMonth:{ym:pct}, peak, avg}]. */
  function bandwidthGrid(months, opts) {
    const db = readDb();
    const rows = Object.values(db.people).filter(inView).map(person => {
      const byMonth = {}; let peak = 0, sum = 0, n = 0;
      months.forEach(ym => {
        const v = personLoad(person.id, ym, opts);
        byMonth[ym] = v; if (v > peak) peak = v; if (v > 0) { sum += v; n++; }
      });
      return { person, byMonth, peak, avg: n ? sum / n : 0, activeMonths: n };
    });
    return rows;
  }

  // ---------- ENGINE: project roll-up ----------
  /** Per-project: distinct people, FTE this month (Σpct/100), and the fee-tool
      project it links to (name match), if any. */
  function projectRollup(months, opts) {
    const includePursuit = !opts || opts.includePursuit !== false;
    const db = readDb();
    const byProj = {};
    db.allocations.forEach(a => {
      if (!includePursuit && (a.status === 'Pursuit' || a.type === 'Opportunity')) return;
      if (!inView(a.personId)) return;
      const key = rollKey(allocKey(a));            // a change order's people are the project's people
      const b = byProj[key] || (byProj[key] = { key, project: key === allocKey(a) ? (a.project || '—') : describeKey(key).label, client: a.client || '', people: new Set(), status: a.status, type: a.type, byMonth: {}, allocs: [] });
      b.people.add(a.personId); b.allocs.push(a);
      if (a.client) b.client = a.client;
      months.forEach(ym => { if (allocActiveIn(a, ym)) b.byMonth[ym] = (b.byMonth[ym] || 0) + (a.pct || 0) / 100; });
    });
    return Object.values(byProj).map(b => {
      const d = describeKey(b.key);
      return {
        key: b.key, project: b.project, client: b.client, headcount: b.people.size,
        peakFte: Math.max(0, ...months.map(m => b.byMonth[m] || 0)),
        byMonth: b.byMonth, allocs: b.allocs,
        feeId: d.feeId || null, internal: d.internal || null, legacy: !!d.legacy,
        feeProject: d.feeId ? { id: d.feeId, name: d.name, client: d.client, via: 'mapped' } : null,
      };
    }).sort((a, b) => a.project.localeCompare(b.project));
  }

  /** Best-effort match of a matrix project name to a fee-tool project. */
  let _feeIndex = null, _feeRecords = null;
  // Invalidate when boot.js's live-refresh loop pulls a newer projects.json —
  // otherwise this cache goes stale for the rest of the tab's session the
  // moment a teammate adds/renames a project, and Staffing's fee-tool links
  // silently keep pointing at old data.
  if (typeof document !== 'undefined') {
    document.addEventListener('ufc:remote-updated', (e) => {
      if (e.detail && e.detail.projects) { _feeIndex = null; _feeRecords = null; _sfIndex = null; _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; _coMap = null; _univ = null; _cpMemo = null; }
    });
  }
  /** Fee-tool project records, parsed ONCE per page load — UFC_Store.getProject
      re-parses the whole projects.json every call, which froze the Compare tab. */
  let _feeRaw = null;
  function feeRecords() {
    // The store hands back the SAME projects object until the book changes,
    // so an identity check is a free staleness test — a record saved a moment
    // ago (a new pursuit, a test fixture) is seen on the very next call.
    try { const S2 = window.UFC_Store; const raw = S2 && S2.allProjectsRaw ? S2.allProjectsRaw() : null; if (raw !== _feeRaw) { _feeRaw = raw; _feeIndex = null; _feeRecords = null; _sfIndex = null; _ckCache = null; _actIdx = null; _labelCache = null; _tlCache = null; _coMap = null; _univ = null; _cpMemo = null; } } catch (e) {}
    if (_feeRecords) return _feeRecords;
    try { const S2 = window.UFC_Store; _feeRecords = (S2 && S2.listProjects) ? S2.listProjects() : []; } catch (e) { _feeRecords = []; }
    if (_viewProjects) _feeRecords = _feeRecords.filter(p => _viewProjects.has(String(p.id)));   // a team view: only the projects in scope exist
    return _feeRecords;
  }
  function feeIndex() {
    const recs = feeRecords();            // refreshes every cache if the book moved
    if (_feeIndex) return _feeIndex;
    _feeIndex = [];
    recs.forEach(p => {
      const name = (p.project && p.project.name) || '';
      const client = (p.project && p.project.client) || '';
      const label = client ? client + ' — ' + name : name;
      _feeIndex.push({ id: p.id, name, client, label, key: projKey(name) });
      /* Former names resolve to the SAME project, so a Clockify job still
         matched by name survives the fee project being renamed. The entry
         carries the CURRENT name and label — only the match key is historic —
         so nothing downstream ever displays a stale name. */
      ((p.source || {}).priorNames || []).forEach(old => {
        const k = projKey(old);
        if (!k || k === projKey(name)) return;
        _feeIndex.push({ id: p.id, name, client, label, key: k, viaPriorName: old });
      });
    });
    return _feeIndex;
  }
  /** Token-based name similarity — the smart part of project mapping. Splits
      names into significant words (drops filler + punctuation + SF-id-ish
      tokens), scores overlap. "JPMC — 270 Park Relocation" ↔ "270P" style
      abbreviations get partial-prefix credit. */
  // The one matcher lives in the store (UFC_Store.tokenScore) so staffing,
  // revenue import and reconciliation all score names the same way.
  const nameTokens = (s) => window.UFC_Store.nameTokens(s);
  const tokenScore = (a, b) => window.UFC_Store.tokenScore(a, b);

  function matchFeeProject(name, client) {
    const k = projKey(name); if (!k) return null;
    // Pure name matcher — pins live in mappings.clockify (resolveClockify)
    // and, for sheet names, in meta.legacyMappings (resolveLegacyName).
    const idx = feeIndex();
    // prefer same-client candidates when a client is given and names collide
    const byClient = (list) => {
      if (list.length < 2 || !client) return list[0];
      const cHit = list.find(p => p.client && tokenScore(client, p.client) >= 0.7);
      return cHit || list[0];
    };
    // 1) exact normalized name
    let hits = idx.filter(p => p.key === k);
    if (hits.length) { const h = byClient(hits); return { id: h.id, name: h.name, client: h.client, via: 'name' }; }
    // 2) containment (old behavior, kept for tight names)
    hits = idx.filter(p => p.key && (p.key.includes(k) || k.includes(p.key)) && Math.abs(p.key.length - k.length) < 8);
    if (hits.length) { const h = byClient(hits); return { id: h.id, name: h.name, client: h.client, via: 'name' }; }
    // 3) token scoring — best fee project sharing ≥70% of significant words
    let best = null, bestScore = 0;
    idx.forEach(p => { let s = tokenScore(name, p.name); if (client && p.client) s = s * 0.8 + tokenScore(client, p.client) * 0.2; if (s > bestScore) { bestScore = s; best = p; } });
    if (best && bestScore >= 0.7) return { id: best.id, name: best.name, client: best.client, via: 'tokens', score: Math.round(bestScore * 100) };
    return null;
  }

  /** Every fee project pinned to a matrix project — plural counterpart to
      matchFeeProject(). Multiple manual links all count (their figures sum
      wherever this feeds contractPlan); falls back to the single best
      auto-match when nothing's pinned yet, same as before multi-link existed. */
  function matchFeeProjects(name, client) {
    // a label / key / fee id answers directly — that is the whole model now
    const key = keyForRef(name);
    if (key) { const d = describeKey(key); return d.feeId && !d.missing ? [{ id: d.feeId, name: d.name, client: d.client, via: 'mapped' }] : []; }
    const auto = matchFeeProject(name, client);
    return auto ? [auto] : [];
  }
  /** Best fee record among several ids: live work first, change orders never. */
  function pickFeeId(ids) {
    const S2 = window.UFC_Store; const rank = { active: 0, won: 1, negotiation: 2, submitted: 2, draft: 2, hold: 2, '': 3, closed: 4, lost: 5 };
    const recs = (ids || []).map(id => feeRecords().find(p => p.id === id)).filter(Boolean)
      .filter(p => !(S2 && S2.isChangeOrder && S2.isChangeOrder(p)));
    recs.sort((a, b) => (rank[(a.project || {}).status || ''] ?? 3) - (rank[(b.project || {}).status || ''] ?? 3));
    return recs.length ? recs[0].id : (ids && ids[0]) || null;
  }
  /** A matrix / sheet project NAME → { feeId } | { internal } | null, for the
      migration and for sheet re-imports: internal lines by rule, a legacy pin,
      an exact or former fee name, then the token matcher. */
  function resolveLegacyName(name, client, legacyMaps) {
    if (!name) return null;
    const ik = internalKindFor(name); if (ik) return { internal: ik };
    const lm = legacyMaps || (readDb().meta || {}).legacyMappings || {};
    const pin = (lm.fee || {})[nkey(name)];
    if (pin) { const id = pickFeeId(Array.isArray(pin) ? pin : [pin]); if (id && feeIndex().some(p => p.id === id)) return { feeId: id }; }
    const k = projKey(name);
    const exact = feeIndex().filter(p => p.key === k);
    if (exact.length) {
      let hit = exact[0];
      if (exact.length > 1) { const byC = client ? exact.find(p => p.client && tokenScore(client, p.client) >= 0.7) : null; const best = pickFeeId(exact.map(p => p.id)); hit = byC || exact.find(p => p.id === best) || exact[0]; }
      return { feeId: hit.id };
    }
    const auto = matchFeeProject(name, client);
    return auto ? { feeId: auto.id } : null;
  }

  /** Salesforce-ID index over fee-tool projects — Clockify project names carry
      the SF ID, so it's the authoritative cross-system join. */
  let _sfIndex = null;
  function sfIndex() {
    if (_sfIndex) return _sfIndex;
    _sfIndex = [];
    try {
      feeRecords().forEach(p => {   // see sfHit() for how a name is matched
        const sf = String((p.project && p.project.salesforceId) || '').trim().toLowerCase();
        // Only an id that LOOKS like one (P001234, M02570, MI0014, 0009051).
        // A bare "2420" typed in that field used to catch every Clockify
        // name whose digits happened to contain it ("2024_20001").
        if (/^[a-z]{1,3}\d{4,}$/.test(sf) || /^\d{6,}$/.test(sf)) _sfIndex.push({ sf, id: p.id, name: (p.project && p.project.name) || '' });
      });
      _sfIndex.sort((a, b) => b.sf.length - a.sf.length);   // longest id first — avoids prefix collisions
    } catch (e) {}
    return _sfIndex;
  }
  /** The fee record whose Salesforce id appears in a Clockify name as a whole
      token ("P001234 - Exxon…", "exxon_p001234"), never as a run of digits
      inside a longer number. */
  function sfHit(raw) {
    const rawL = String(raw || '').toLowerCase();
    return sfIndex().find(e => new RegExp('(^|[^a-z0-9])' + e.sf.replace(/[^a-z0-9]/g, '') + '([^a-z0-9]|$)').test(rawL)) || null;
  }

  /** Fee-tool projects for pickers: [{id, name, client, label}] — label is
      "Client — Project" because project names collide across clients. */
  /** One entry per fee project. feeIndex() also carries a row per FORMER name
      so an old Clockify job still matches a renamed project — those rows share
      the current label and showed a renamed project twice in every picker. */
  function listFeeProjects() {
    const seen = new Set();
    return feeIndex().filter(p => !p.viaPriorName && !seen.has(p.id) && seen.add(p.id))
      .map(p => ({ id: p.id, name: p.name, client: p.client, label: p.label })).sort((a, b) => a.label.localeCompare(b.label));
  }

  // ---------- ENGINE: expected vs actual ----------
  function capacityHours(person) { return monthHours() * ((person && person.capacityPct != null ? person.capacityPct : 100) / 100); }

  /** Expected hours for a person on a project in a month = capacity × alloc%. */
  /* ---------- Clockify project → fee project ----------
     The one join between what Clockify calls a job and what the fee tool
     calls it. A pinned mapping wins; otherwise the Salesforce id in the
     Clockify name, then an exact (or former) fee project name, then the
     internal-line rules, then the token matcher as a SUGGESTION (via 'auto',
     shown unconfirmed until someone pins it). null = unmapped: the hours
     are kept, shown as "no project", never guessed onto a client. */
  let _ckCache = null, _ckFee = null;
  function resolveClockify(ckName) {
    const k = nkey(ckName); if (!k) return null;
    // read the index FIRST: feeIndex() clears _ckCache when the book moved, and
    // calling it after the new Map was made threw away the cache it just built
    const fi = feeIndex();
    if (!_ckCache || _ckFee !== fi) { _ckCache = new Map(); _actIdx = null; _tlCache = null; _ckFee = fi; }
    if (_ckCache.has(k)) return _ckCache.get(k);
    let out = null;
    const m = ((readDb().mappings || {}).clockify || {})[k];
    if (m === '__ignore__') out = { key: null, ignore: true, via: 'mapped' };
    else if (m && m.detached) { _ckCache.set(k, null); return null; }           // unmapped on purpose — no automatic match either
    else if (m && (m.feeIds || m.feeId)) {
      // several fee records may share one Clockify project (a base contract
      // and its extension, say); the first is the key, actualsIndex splits
      const ids = (m.feeIds || [m.feeId]).filter(id => feeIndex().some(p => p.id === id));
      out = ids.length ? { key: 'fee:' + ids[0], feeId: ids[0], feeIds: ids, via: 'mapped' } : null;
    }
    else if (m && m.internal) out = { key: 'int:' + m.internal, internal: m.internal, via: 'mapped' };
    if (!out) {
      const raw = String(ckName); const pk = projKey(raw);
      const sf = sfHit(raw);
      if (sf) out = { key: 'fee:' + sf.id, feeId: sf.id, feeIds: [sf.id], via: 'salesforce' };
      else {
        const exact = feeIndex().filter(p => p.key && p.key === pk);
        if (exact.length) { const id = exact.length === 1 ? exact[0].id : pickFeeId(exact.map(p => p.id)); out = { key: 'fee:' + id, feeId: id, feeIds: [id], via: 'name' }; }
        else {
          const ik = internalKindFor(raw);
          if (ik) out = { key: 'int:' + ik, internal: ik, via: 'rule' };
          else {
            const auto = matchFeeProject(raw, '');
            if (auto && auto.via === 'tokens') out = { key: 'fee:' + auto.id, feeId: auto.id, feeIds: [auto.id], via: 'auto', score: auto.score };
            else if (auto) out = { key: 'fee:' + auto.id, feeId: auto.id, feeIds: [auto.id], via: 'name' };
          }
        }
      }
    }
    _ckCache.set(k, out);
    return out;
  }
  /* Logged hours folded onto keys: key → pid → ym → hours, plus every
     Clockify name per key and the unmapped names with their hours. Rebuilt
     after any write. */
  /* A Clockify project shared by several fee records: a month's hours go to
     the record(s) whose timeline covers that month — the base contract until
     it ends, the extension after. Two active at once split by each one's
     planned hours for that person, evenly when nothing is planned; a month
     none covers goes to the record nearest in time. */
  let _tlCache = null;
  function recordMonths(id) {
    if (!_tlCache) _tlCache = new Map();
    if (_tlCache.has(id)) return _tlCache.get(id);
    let set = null;
    try { const p = feeRecords().find(x => x.id === id); const S2 = window.UFC_Store; if (p && p.timeline && S2 && S2.enumerateMonths) set = new Set(S2.enumerateMonths(p.timeline).map(m => m.year + '-' + String(m.month).padStart(2, '0'))); } catch (e) {}
    _tlCache.set(id, set); return set;
  }
  function splitShares(ids, personId, ym) {
    if (ids.length === 1) return { [ids[0]]: 1 };
    let active = ids.filter(id => { const ms = recordMonths(id); return ms && ms.has(ym); });
    if (!active.length) {
      const dist = (id) => { const ms = recordMonths(id); if (!ms || !ms.size) return 1e9; let best = 1e9; ms.forEach(m => { const d = Math.abs((+m.slice(0, 4) - +ym.slice(0, 4)) * 12 + (+m.slice(5) - +ym.slice(5))); if (d < best) best = d; }); return best; };
      const ranked = ids.slice().sort((a, b) => dist(a) - dist(b)); active = [ranked[0]];
    }
    if (active.length === 1) return { [active[0]]: 1 };
    const w = {}; let tot = 0;
    active.forEach(id => { const e = expectedHours(personId, 'fee:' + id, ym); w[id] = e; tot += e; });
    const out = {}; active.forEach(id => { out[id] = tot > 0 ? w[id] / tot : 1 / active.length; });
    return out;
  }
  let _actIdx = null;
  function actualsIndex() {
    if (_ckFee !== feeIndex()) { _ckCache = null; _actIdx = null; }
    if (_actIdx) return _actIdx;
    const db = readDb(); const byKey = {}, names = {}, unmapped = {}, ignored = {};
    const legacyKeys = new Set(); (db.allocations || []).forEach(a => { if (!a.feeId && !a.internal) legacyKeys.add(nkey(a.legacyName || a.project || '')); });
    Object.entries(db.actuals || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const pid = k.slice(0, i1), ck = k.slice(i1 + 1, i2), ym = k.slice(i2 + 1);
      const res = resolveClockify(ck);
      if (res && res.ignore) { ignored[ck] = (ignored[ck] || 0) + h; return; }
      // no fee project, but rows are planned under this very name: one job, still unplaced
      const legacy = !res && legacyKeys.has(nkey(ck));
      if (!res && !legacy) unmapped[ck] = (unmapped[ck] || 0) + h;
      const land = (key, hrs) => { (names[key] = names[key] || new Set()).add(ck); const kp = byKey[key] || (byKey[key] = {}); const pp = kp[pid] || (kp[pid] = {}); pp[ym] = (pp[ym] || 0) + hrs; };
      if (res && res.feeIds && res.feeIds.length > 1) { const sh = splitShares(res.feeIds, pid, ym); Object.entries(sh).forEach(([id, f]) => { if (f > 0) land('fee:' + id, h * f); }); }
      else land(res ? res.key : legacy ? 'legacy:' + nkey(ck) : 'ck:' + ck, h);
    });
    _actIdx = { byKey, names, unmapped, ignored };
    return _actIdx;
  }
  /** Clockify project names that feed a key (fee id, label or key accepted). */
  function clockifyNamesFor(ref) {
    const key0 = keyForRef(ref); if (!key0) return [];
    // a project answers for its change orders too: hours mapped to CO#2 are the project's hours
    const { kind, id } = keyParts(key0);
    const keys = kind === 'fee' ? [key0, ...coChildren(id).map(c => 'fee:' + c)] : [key0];
    const fromActuals = []; keys.forEach(key => fromActuals.push(...(actualsIndex().names[key] || [])));
    const pinned = Object.entries((readDb().mappings || {}).clockify || {}).filter(([, v]) => v && (((v.feeIds || (v.feeId ? [v.feeId] : [])).some(id => keys.includes('fee:' + id))) || (v.internal && keys.includes('int:' + v.internal)))).map(([k, v]) => v.name || k);
    const seen = new Set(); const out = [];
    [...fromActuals, ...pinned].forEach(n => { const nk2 = nkey(n); if (seen.has(nk2)) return; seen.add(nk2); out.push(n); });
    return out.sort();
  }
  /** Clockify projects with hours that resolve to nothing — the Mapping tab's worklist. */
  function unmappedClockify() {
    return Object.entries(actualsIndex().unmapped).map(([name, hours]) => ({ name, hours: Math.round(hours * 10) / 10 })).sort((a, b) => b.hours - a.hours);
  }
  /** Every Clockify project we know of (hours in the store, plus any names the
      caller pulled live) with where it lands: { name, hours, key, label, client,
      via, pinned, ignored, unmapped }. The admin Mapping tab's main table. */
  /** A record and its change orders are one job for mapping purposes. */
  function sameJob(idA, idB) {
    const a = feeParentId(idA) || idA, b = feeParentId(idB) || idB;
    return !!(idA && idB && a === b);
  }
  /* ===== Change orders roll into their project =====
     A change order is not a second job: its hours are the project's hours
     and its fee is part of the project's fee. Fanatics Miramar (November
     2026) showed what happens otherwise — the Clockify project was mapped
     to CO#2, so the Tracking view had a "CO#2" card drowning in hours and
     no Miramar card at all. The link is the calculator's own
     changeOrder.parentId when the record was created as a change order;
     most were not, so the name decides: "<project> - CO#2", "<project> CO
     02 - Extension", "<project> (CO 01 - ...)" roll into the same client's
     record named <project> (exact, else the one record whose name is that
     stem or begins with it). A CO-shaped name with no such parent stays its
     own project — rolling up to a guess would be worse than not rolling. */
  const CO_RE = /\bCO\s*#?\s*\d+/i;
  let _coMap = null, _coMapRaw = null;
  function coStem(name, client) {
    let n = String(name || '');
    const m = CO_RE.exec(n); if (!m || m.index === 0) return '';
    n = n.slice(0, m.index);
    const c = String(client || '').trim();
    if (c && n.toLowerCase().startsWith(c.toLowerCase())) { const rest = n.slice(c.length); if (/^\s*[-–—:]\s*/.test(rest)) n = rest.replace(/^\s*[-–—:]\s*/, ''); }
    n = n.replace(/[\s\-–—(:+&,]+$/, '').trim();
    return n;
  }
  function coParentMap() {
    const S2 = window.UFC_Store;
    const fr = feeRecords();                                 // refreshes every cache when the book moved (and is nulled on the book's own event)
    if (_coMap && fr === _coMapRaw) return _coMap;
    let all = []; try { all = (S2 && S2.listProjects) ? S2.listProjects() : []; } catch (e) {}   // the WHOLE book: a team view must still see a change order's parent
    const byId = {}; all.forEach(p => { byId[p.id] = p; });
    const map = {};
    const rank = { active: 0, won: 1, negotiation: 2, submitted: 2, draft: 2, hold: 2, '': 3, closed: 4, lost: 5 };
    const cands = all.filter(p => !(p.changeOrder && p.changeOrder.parentId) && !CO_RE.test((p.project || {}).name || ''));
    all.forEach(p => {
      const pj = p.project || {};
      if (p.changeOrder && p.changeOrder.parentId) { if (byId[p.changeOrder.parentId]) map[p.id] = p.changeOrder.parentId; return; }
      const stem = coStem(pj.name, pj.client); if (!stem) return;
      const sk = projKey(stem); if (sk.length < 6) return;
      const same = cands.filter(c => nkey((c.project || {}).client) === nkey(pj.client));
      let hits = same.filter(c => projKey((c.project || {}).name) === sk);
      if (!hits.length) hits = same.filter(c => { const k = projKey((c.project || {}).name); return k.startsWith(sk) || (k.length >= 10 && sk.startsWith(k)); });
      if (!hits.length) return;
      hits.sort((a, b) => (rank[(a.project || {}).status || ''] ?? 3) - (rank[(b.project || {}).status || ''] ?? 3));
      const keys = new Set(hits.map(c => projKey((c.project || {}).name)));
      if (keys.size > 1 && projKey((hits[0].project || {}).name) !== sk) return;   // several different stems could own it — leave it alone
      map[p.id] = hits[0].id;
    });
    _coMap = map; _coMapRaw = fr;
    return map;
  }
  /** The project a change-order record rolls into; null for a project in its own right. */
  function feeParentId(id) { if (!id) return null; const m = coParentMap(); return m[id] && m[id] !== id ? m[id] : null; }
  /** The change-order records that roll into a project (in view). */
  function coChildren(id) { const m = coParentMap(); return Object.keys(m).filter(k => m[k] === id); }
  /** A key with any change order rolled into its project. */
  function rollKey(key) { const { kind, id } = keyParts(key); if (kind !== 'fee') return key; const par = feeParentId(id); return par ? 'fee:' + par : key; }
  function clockifyProjectRows(extraNames) {
    const AX = actualsIndex(); const hours = {};
    const db = readDb();
    Object.entries(db.actuals || {}).forEach(([k, h]) => { const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|'); const ck = k.slice(i1 + 1, i2); hours[ck] = (hours[ck] || 0) + h; });
    const seen = new Set(); const out = [];
    const pins = (db.mappings || {}).clockify || {};
    const legacyRows = {}; (db.allocations || []).forEach(a => { if (!a.feeId && !a.internal) { const k = nkey(a.legacyName || a.project || ''); legacyRows[k] = (legacyRows[k] || 0) + 1; } });
    const live = extraNames && extraNames.length ? new Set(extraNames.map(nkey)) : null;
    [...Object.keys(hours), ...(extraNames || []), ...Object.values(pins).map(v => v && v.name).filter(Boolean), ...Object.keys(pins)].forEach(raw => {
      const k = nkey(raw); if (!k || seen.has(k)) return;
      if (live && !hours[raw] && !live.has(k) && !Object.keys(hours).some(h => nkey(h) === k)) return;   // pinned name Clockify does not know and never logged — not a project
      seen.add(k);
      const res = resolveClockify(raw);
      const pin = pins[k];
      const row = { name: raw, hours: Math.round((hours[raw] || 0) * 10) / 10, key: null, label: '', client: '', via: res ? res.via : null, pinned: !!pin && pin !== '__ignore__' && !pin.detached, detached: !!(pin && pin.detached), ignored: !!(res && res.ignore), unmapped: !res };
      if (res && res.key) {
        const ids = res.feeIds || (res.feeId ? [res.feeId] : []);
        const ds = ids.length ? ids.map(id => describeKey('fee:' + id)) : [describeKey(res.key)];
        row.key = res.key; row.keys = ds.map(d => d.key); row.label = ds.map(d => d.label).join(' + '); row.labels = ds.map(d => d.label); row.client = ds[0].client; row.feeId = res.feeId || null; row.feeIds = ids.length ? ids : null; row.internal = res.internal || null; row.shared = ids.length > 1;
      }
      if (row.unmapped && legacyRows[k]) row.plannedRows = legacyRows[k];   // planned under this very name too — placeName moves both
      // A pin that contradicts the Salesforce id in the Clockify name is the
      // old world's mistake carried forward — flagged, never silently fixed.
      if (row.pinned && row.feeId) {
        const sf = sfHit(raw); const ids = row.feeIds || [row.feeId];
        if (sf && !ids.includes(sf.id) && !ids.some(id => sameJob(sf.id, id))) row.conflict = describeKey('fee:' + sf.id).label;
      }
      out.push(row);
    });
    return out.sort((a, b) => (a.unmapped === b.unmapped ? 0 : a.unmapped ? -1 : 1) || b.hours - a.hours || a.name.localeCompare(b.name));
  }
  /** Rows the migration could not place, grouped by their old name. */
  function legacyProjects() {
    const by = {};
    readDb().allocations.forEach(a => { if (a.feeId || a.internal) return; const name = a.legacyName || a.project || ''; const g = by[nkey(name)] || (by[nkey(name)] = { name, key: 'legacy:' + nkey(name), client: a.client || '', rows: 0, people: new Set(), suggest: null }); g.rows++; g.people.add(a.personId); });
    return Object.values(by).map(g => { const t = resolveLegacyName(g.name, g.client); g.suggest = t && t.feeId ? describeKey('fee:' + t.feeId) : t && t.internal ? describeKey('int:' + t.internal) : null; g.people = g.people.size; return g; }).sort((a, b) => b.rows - a.rows || a.name.localeCompare(b.name));
  }
  /** One name, both sides: rows planned under it move to the target AND, if
      Clockify logs hours under that same name with no fee project, the name
      is pinned there too — so a fix on either tab finishes the job. */
  function placeName(name, target) {
    const t = typeof target === 'object' && target ? target : (INTERNAL_LINES[target] ? { internal: target } : projectRefToTarget(target));
    if (!t) throw new Error('Pick a fee project or an internal line.');
    const out = { rows: 0, pinned: false, label: describeKey(t.feeId ? 'fee:' + t.feeId : 'int:' + t.internal).label };
    if (readDb().allocations.some(a => allocKey(a) === 'legacy:' + nkey(name))) out.rows = retargetLegacy(name, t);
    const logged = Object.keys(readDb().actuals || {}).some(k => nkey(k.split('|')[1]) === nkey(name));
    const res = resolveClockify(name);
    if (logged && (!res || res.via === 'auto' || (res.feeId && t.feeId && res.feeId !== t.feeId) || (res.internal && t.internal && res.internal !== t.internal))) { setProjectMapping(name, t); out.pinned = true; }
    return out;
  }
  /** Move every row parked under an old name onto a fee project or internal line. */
  function retargetLegacy(legacyName, target) {
    const t = typeof target === 'object' && target ? target : (INTERNAL_LINES[target] ? { internal: target } : projectRefToTarget(target));
    if (!t) throw new Error('Pick a fee project or an internal line.');
    const fromKey = 'legacy:' + nkey(legacyName);
    const db = readDb(); let n = 0;
    db.allocations.forEach(a => { if (allocKey(a) !== fromKey) return; delete a.feeId; delete a.internal; Object.assign(a, t); delete a.legacyName; a.updatedAt = new Date().toISOString(); n++; });
    if (n) { writeDb(db); logStaff('staff-map', { kind: 'legacy rows', key: legacyName, to: describeKey(t.feeId ? 'fee:' + t.feeId : 'int:' + t.internal).label, rows: n }, t.feeId); }
    return n;
  }

  function expectedHours(personId, ref, ym) {
    const db = readDb(); const person = db.people[personId];
    const cap = capacityHours(person);
    const key = keyForRef(ref);
    return db.allocations.reduce((s, a) => {
      if (a.personId !== personId || allocKey(a) !== key) return s;
      return s + (allocActiveIn(a, ym) ? cap * (a.pct || 0) / 100 : 0);
    }, 0);
  }
  function actualKey(personId, project, ym) { return personId + '|' + project + '|' + ym; }
  function actualHours(personId, ref, ym) {
    const key = keyForRef(ref); if (!key) return 0;
    return (((actualsIndex().byKey[key] || {})[personId] || {})[ym]) || 0;
  }

  /** Full expected-vs-actual matrix over `months`, grouped by project (fee
      project / internal line / unmapped Clockify project) then person.
      Rows carry key, project (label), client, feeId, expected + actual +
      variance per month and totals. opts.project accepts a key, fee id or label. */
  function varianceMatrix(months, opts) {
    const db = readDb();
    const wantKey = opts && opts.project ? rollKey(keyForRef(opts.project)) : null;
    const wantPerson = opts && opts.person;
    const pairs = {};
    // change orders roll into their project: one row per person per PROJECT
    db.allocations.forEach(a => {
      const key = rollKey(allocKey(a));
      if (wantKey && key !== wantKey) return;
      if (wantPerson && a.personId !== wantPerson) return;
      if (!inView(a.personId)) return;
      if (!months.some(m => allocActiveIn(a, m))) return;
      pairs[a.personId + '|' + key] = { personId: a.personId, key, client: a.client };
    });
    const AX = actualsIndex();
    const actRolled = {};   // rolled key → person → ym → hours
    Object.entries(AX.byKey).forEach(([key0, people]) => {
      const key = rollKey(key0);
      const kp = actRolled[key] || (actRolled[key] = {});
      Object.entries(people).forEach(([personId, byYm]) => { const pp = kp[personId] || (kp[personId] = {}); Object.entries(byYm).forEach(([ym, h]) => { pp[ym] = (pp[ym] || 0) + h; }); });
    });
    Object.entries(actRolled).forEach(([key, people]) => {
      if (wantKey && key !== wantKey) return;
      Object.entries(people).forEach(([personId, byYm]) => {
        if (wantPerson && personId !== wantPerson) return;
        if (!inView(personId)) return;
        if (!months.some(m => byYm[m])) return;
        const pk = personId + '|' + key;
        if (!pairs[pk]) pairs[pk] = { personId, key, client: '' };
      });
    });
    const rows = Object.values(pairs).map(pr => {
      const person = db.people[pr.personId] || { id: pr.personId, name: pr.personId };
      const d = describeKey(pr.key);
      const cap = capacityHours(person);
      const mine = db.allocations.filter(a => a.personId === pr.personId && rollKey(allocKey(a)) === pr.key);
      const act = (actRolled[pr.key] || {})[pr.personId] || {};
      const byMonth = {}; let eTot = 0, aTot = 0;
      months.forEach(ym => {
        const e = mine.reduce((s2, a) => s2 + (allocActiveIn(a, ym) ? cap * (a.pct || 0) / 100 : 0), 0);
        const a = act[ym] || 0;
        byMonth[ym] = { e, a, v: a - e };
        eTot += e; aTot += a;
      });
      return { person, key: pr.key, project: d.label, client: pr.client || d.client || '', feeId: d.feeId || null, internal: d.internal || null, unmapped: !!d.unmapped, legacy: !!d.legacy, byMonth, expected: eTot, actual: aTot, variance: aTot - eTot };
    });
    return rows.sort((a, b) => a.project.localeCompare(b.project) || a.person.name.localeCompare(b.person.name));
  }

  function hasActuals() { return Object.keys(readDb().actuals).length > 0; }

  /** CONTRACT plan — the fee-tool staffing for a window, with a per-TITLE
      breakdown (contract knows titles + allocations, not names). Rate-free.
      A matrix project can be pinned to SEVERAL fee projects; their figures
      sum into one plan. { byMonth:{ym:hrs}, total, roles:[{title, fteMonths, hours}], feeProjects } */
  /** One fee record's planned hours into an aggregate: roles × FTE × hrs/mo,
      month by month, per title. Shared by contractPlan (a matrix project's
      linked fee records) and feeProjectPlan (one fee project, for its leader). */
  function addPlanOfRecord(p, inWin, agg) {
    const S2 = window.UFC_Store;
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!p || !p.roles || !p.roles.length || !p.timeline) return false;
    const hrs = (p.assumptions && p.assumptions.hrsPerMo) || S2.PRICING_HOURS_PER_MONTH;
    const byPhase = S2.computeMonthsByPhase(p);
    const phaseOf = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOf[m.year + '-' + m.month] = ph.id; }));
    const titleOf = (r) => {
      const t = cat && cat.titles && cat.titles.find(x => x.id === r.titleId);
      return (r.projectRole || '').trim() || (t && (t.name || t.label)) || r.titleId || 'Role';
    };
    let any = false;
    S2.enumerateMonths(p.timeline).forEach(m => {
      const ym = m.year + '-' + String(m.month).padStart(2, '0');
      if (!inWin.has(ym)) return;
      const mk = m.year + '-' + m.month;              // fee tool keys are non-padded
      p.roles.forEach(r => {
        if (!feeRoleInView(p, r)) return;            // the practice-group picker scopes contract roles too
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : ((r.fte && r.fte[phaseOf[mk]]) || 0)) / 100;
        if (!fte) return;
        const h = fte * hrs;
        agg.byMonth[ym] = (agg.byMonth[ym] || 0) + h;
        const tl = titleOf(r);
        const ra = agg.roleAgg[tl] || (agg.roleAgg[tl] = { title: tl, fteMonths: 0, hours: 0 });
        ra.fteMonths += fte; ra.hours += h;
        agg.total += h; any = true;
      });
    });
    return any;
  }
  /** Planned hours of ONE fee project over a window — what its leader priced.
      { byMonth, total, roles } or null when the roster is not priced. */
  function feeProjectPlan(feeProjectId, months) {
    const p = feeRecords().find(x => x.id === feeProjectId);
    const agg = { byMonth: {}, roleAgg: {}, total: 0 };
    if (!addPlanOfRecord(p, new Set(months), agg)) return null;
    return { byMonth: agg.byMonth, total: Math.round(agg.total * 10) / 10,
      roles: Object.values(agg.roleAgg).map(r => ({ title: r.title, fteMonths: Math.round(r.fteMonths * 100) / 100, hours: Math.round(r.hours * 10) / 10 })).sort((a, b) => b.hours - a.hours) };
  }
  /** Matrix projects whose fee link resolves to this fee project (pinned or auto). */
  /* ---------- DISPLAY NAME: the fee tool's name first ----------
     Three systems name the same job: the fee record (the one edited in the
     tool), the matrix row and the Clockify project. Every report reads by
     the FEE name; the matrix / Clockify name trails as an alias so the join
     stays visible. Keys, mappings and allocations keep the matrix name —
     this only changes what is printed. Unlinked, macro and time-off names
     print as they are. */
  let _labelCache = null;
  function projectLabel(ref, client) {
    const raw = String(ref || '');
    const key = keyForRef(raw);
    if (!key) return { name: raw, client: client || '', alias: '', fee: [] };
    const d = describeKey(key);
    return { name: d.label, client: client || d.client || '', alias: '', fee: d.feeId ? [{ id: d.feeId, name: d.name, client: d.client, via: 'mapped' }] : [], key, feeId: d.feeId || null, internal: d.internal || null, legacy: !!d.legacy, unmapped: !!d.unmapped };
  }
  /** Fee name, then the matrix name when it differs — for Excel cells and plain text. */
  function projectLabelText(matrixName, client) { const L = projectLabel(matrixName, client); return L.alias ? L.name + ' ⇐ ' + L.alias : L.name; }
  /** Allocated vs logged for ONE fee project, per person, over a window — the
      leader's view of their own project. Rows come from every matrix project
      linked to it; a person on two linked matrix names is one row.
      { rows:[{person, byMonth:{ym:{e,a}}, expected, actual}], matrixNames } */
  function feeProjectActuals(feeProjectId, months) {
    const rows = varianceMatrix(months, { project: 'fee:' + feeProjectId }).map(r => ({ person: r.person, byMonth: r.byMonth, expected: r.expected, actual: r.actual }));
    const names = clockifyNamesFor('fee:' + feeProjectId);
    return { rows: rows.sort((a, b) => b.actual - a.actual || a.person.name.localeCompare(b.person.name)), clockifyNames: names, matrixNames: names };
  }

  /** SAVILLS REVENUE for one record inside a window: the billed fee by month
      less any fee share (broker / co-party). A share paid ON TOP by the
      client leaves the fee whole. Pass-through is not revenue here — it is
      vendor money passing through. null when the record has no fee months
      in the window (or the catalog is not loaded). */
  function savillsRevenue(p, inWin, cat) {
    const S2 = window.UFC_Store;
    cat = cat || ((typeof window !== 'undefined') && window.RATES_CATALOG);
    if (!p || !(cat && cat.hydrated)) return null;
    try {
      const series = S2.monthlySeries(p, cat, _viewGroup ? { serviceLine: _viewGroup } : undefined) || [];
      if (!series.length) return null;
      const bill = {}; try { (S2.revenueSeries(p, cat) || []).forEach(b => { bill[b.year + '-' + b.month] = b; }); } catch (e) {}
      const feeByMonth = {}, revByMonth = {}; let feeTotal = 0, revTotal = 0, any = false;
      series.forEach(m => {
        const ym = m.year + '-' + String(m.month).padStart(2, '0'); if (inWin && !inWin.has(ym)) return;
        any = true;
        feeByMonth[ym] = (feeByMonth[ym] || 0) + m.amount; feeTotal += m.amount;
        const b = bill[m.year + '-' + m.month];
        const onTop = !!(b && (b.invoice - (b.passClient || 0)) > b.net + 0.005);
        const keep = (b && b.net && !onTop) ? Math.max(0, (b.net - (b.broker || 0)) / b.net) : 1;
        const rev = m.amount * keep;
        revByMonth[ym] = (revByMonth[ym] || 0) + rev; revTotal += rev;
      });
      return any && Math.abs(feeTotal) > 0.005 ? { feeByMonth, feeTotal, revByMonth, revTotal } : null;   // $0 months are not revenue
    } catch (e) { return null; }
  }
  /** Everything with Savills revenue in the window — the universe Tracking
      must show whether or not anyone is allocated or has logged an hour.
      One entry per PROJECT (change orders rolled in), dead pursuits out. */
  let _univ = null, _univKey = null;
  function revenueUniverse(months) {
    const S2 = window.UFC_Store; const recs = feeRecords();
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const key = months.join(',') + '|' + (_viewGroup || '') + '|' + recs.length + '|' + (cat && cat.hydrated ? 'cat' : 'nocat');   // an empty answer before the catalog loads must not stick
    if (_univ && _univKey === key && _univRaw === recs) return _univ;
    const inWin = new Set(months);
    const out = {};
    recs.forEach(p => {
      if (S2 && S2.isDeadPursuit && S2.isDeadPursuit(p)) return;
      const par = feeParentId(p.id) || p.id;
      const rv = savillsRevenue(p, inWin);
      if (!rv || !(rv.revTotal > 0.5)) return;
      const e = out[par] || (out[par] = { feeId: par, key: 'fee:' + par, revTotal: 0, feeTotal: 0, changeOrders: [] });
      e.revTotal += rv.revTotal; e.feeTotal += rv.feeTotal;
      if (par !== p.id) e.changeOrders.push(p.id);
    });
    const list = Object.values(out).map(e => { const d = describeKey(e.key); return Object.assign(e, { label: d.label, name: d.name, client: d.client }); })
      .sort((a, b) => a.label.localeCompare(b.label));
    _univ = list; _univKey = key; _univRaw = recs;
    return list;
  }
  let _univRaw = null;
  /* Memoised: the Tracking view asks for every project's plan on every
     keystroke of its search box, and each answer walks the fee record's
     months through the catalog. Inputs are the fee records (identity),
     the mappings (every staff write clears it), the window, the group and
     whether the catalog is loaded — so the memo is safe and the view is
     fluid. */
  let _cpMemo = null, _cpMemoRecs = null;
  function contractPlan(ref, months, client) {
    const recs = feeRecords();
    if (_cpMemoRecs !== recs) { _cpMemo = {}; _cpMemoRecs = recs; }
    const cat0 = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const mk = String(ref) + '|' + (months || []).join(',') + '|' + (client || '') + '|' + (_viewGroup || '') + '|' + (cat0 && cat0.hydrated ? 1 : 0);
    if (Object.prototype.hasOwnProperty.call(_cpMemo, mk)) return _cpMemo[mk];
    const out = contractPlanRaw(ref, months, client);
    _cpMemo[mk] = out;
    return out;
  }
  function contractPlanRaw(ref, months, client) {
    const links = matchFeeProjects(ref, client);
    if (!links.length) return null;
    const S2 = window.UFC_Store;
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const inWin = new Set(months);
    const agg = { byMonth: {}, roleAgg: {}, total: 0 }; let any = false;
    let feeByMonth = null, feeTotal = 0, anyFee = false, revByMonth = null, revTotal = 0;
    // a project and its change orders are one contract: every record rolls in
    const ids = []; links.forEach(link => { const par = feeParentId(link.id) || link.id; [par, ...coChildren(par)].forEach(id => { if (!ids.includes(id)) ids.push(id); }); });
    const coIds = [];
    ids.forEach(id => {
      const p = feeRecords().find(x => x.id === id);
      if (!p) return;
      const staffed = addPlanOfRecord(p, inWin, agg);
      if (staffed) any = true;
      if (feeParentId(id)) coIds.push(id);
      // billed fee $ by month (net of discounts/locks), and SAVILLS REVENUE —
      // the fee less any fee share — which is what the hours actually earn and
      // the yardstick the dollars view compares them to
      const rv = savillsRevenue(p, inWin, cat);
      if (rv) {
        feeByMonth = feeByMonth || {}; revByMonth = revByMonth || {};
        Object.entries(rv.feeByMonth).forEach(([ym, v]) => { feeByMonth[ym] = (feeByMonth[ym] || 0) + v; }); feeTotal += rv.feeTotal;
        Object.entries(rv.revByMonth).forEach(([ym, v]) => { revByMonth[ym] = (revByMonth[ym] || 0) + v; }); revTotal += rv.revTotal;
        anyFee = true; any = true;
      }
    });
    if (!any) return null;
    const roles = Object.values(agg.roleAgg).map(r => ({ title: r.title, fteMonths: Math.round(r.fteMonths * 100) / 100, hours: Math.round(r.hours * 10) / 10 })).sort((a, b) => b.hours - a.hours);
    return { byMonth: agg.byMonth, total: Math.round(agg.total * 10) / 10, roles, feeProjects: links, changeOrders: coIds, feeByMonth: anyFee ? feeByMonth : null, feeTotal: Math.round(feeTotal), revByMonth: anyFee ? revByMonth : null, revTotal: Math.round(revTotal) };
  }

  function actualsMeta() { const m = readDb().meta || {}; return { importedAt: m.clockifyImportedAt, rows: Object.keys(readDb().actuals).length, months: m.clockifyMonths || [] }; }

  // ---------- Clockify import ----------
  /** Parse a CSV string into rows of objects keyed by header. Handles quoted
      fields with commas + escaped quotes. */
  function parseCsv(text) {
    const rows = []; let row = [], field = '', inQ = false;
    text = text.replace(/^\uFEFF/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQ) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
        else field += c;
      } else {
        if (c === '"') inQ = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(field); if (row.some(x => x !== '')) rows.push(row); row = []; field = ''; }
        else field += c;
      }
    }
    if (field !== '' || row.length) { row.push(field); if (row.some(x => x !== '')) rows.push(row); }
    if (!rows.length) return [];
    const header = rows[0].map(h => h.trim());
    return rows.slice(1).map(r => { const o = {}; header.forEach((h, i) => o[h] = (r[i] || '').trim()); return o; });
  }

  function findCol(obj, candidates) {
    const keys = Object.keys(obj);
    for (const cand of candidates) {
      const k = keys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '') === cand);
      if (k) return k;
    }
    for (const cand of candidates) {
      const k = keys.find(k => k.toLowerCase().replace(/[^a-z0-9]/g, '').includes(cand));
      if (k) return k;
    }
    return null;
  }

  /** Convert a Clockify duration to decimal hours. Accepts "8.50", "8:30:00",
      "08:30" or a decimal string. */
  function toHours(v) {
    if (v == null || v === '') return 0;
    const s = String(v).trim();
    if (/^\d+:\d{2}(:\d{2})?$/.test(s)) { const p = s.split(':').map(Number); return p[0] + p[1] / 60 + (p[2] || 0) / 3600; }
    const n = parseFloat(s.replace(/[^0-9.\-]/g, ''));
    return isNaN(n) ? 0 : n;
  }

  /** Parse a date-ish string → YYYY-MM (Clockify uses MM/DD/YYYY or YYYY-MM-DD). */
  function toYm(v, fallback) {
    if (!v) return fallback || null;
    const s = String(v).trim();
    let m;
    if ((m = s.match(/^(\d{4})-(\d{2})/))) return m[1] + '-' + m[2];
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/))) return m[3] + '-' + String(+m[1]).padStart(2, '0');
    if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2})\b/))) return '20' + m[3] + '-' + String(+m[1]).padStart(2, '0');
    const d = new Date(s); if (!isNaN(d)) return ymOf(d);
    return fallback || null;
  }

  /** Dry-run a Clockify CSV → aggregated {person, project, ym, hours} plus a
      match report (which users/projects resolve to the roster/matrix). Does NOT
      write. `defaultMonth` buckets rows with no parseable date. */
  function analyzeClockify(text, defaultMonth) {
    const rows = parseCsv(text);
    if (!rows.length) return { error: 'No rows found in the file.' };
    const sample = rows[0];
    const cUser = findCol(sample, ['user', 'username', 'member', 'name']);
    const cEmail = findCol(sample, ['email', 'useremail']);
    const cProject = findCol(sample, ['project']);
    const cDurDec = findCol(sample, ['timeh', 'timedecimal', 'durationdecimal', 'durationh', 'durationhours', 'timehours', 'timeh']);
    const cDur = cDurDec || findCol(sample, ['duration', 'time']);
    const cDate = findCol(sample, ['startdate', 'date', 'day']);
    const cTitle = findCol(sample, ['jobtitle', 'title', 'position']);
    const cLast = findCol(sample, ['lastworked', 'lastday', 'lastentry']);
    const titles = {}, lastWorked = {};
    if (!cProject) return { error: 'Could not find a "Project" column. Export a Clockify Detailed or Summary report as CSV.' };
    if (!cDur) return { error: 'Could not find a duration/time column. Include "Duration (decimal)" or "Time (h)" in the export.' };

    const agg = {}; // key personId|project|ym -> hours
    const unmatchedUsers = {}, unmatchedProjects = {}, monthsSeen = new Set();
    const matchDetail = {};   // clockify name -> {to, via, hours}
    const skipped = {};       // '<clockify login>|<project>|<ym>' -> hours of a login that lands on nobody (ignored or unmatched)
    const db = readDb();
    let totalHours = 0, rowCount = 0, sfHits = 0;
    rows.forEach(r => {
      const uname = cUser ? r[cUser] : (cEmail ? r[cEmail] : '');
      const proj = r[cProject]; if (!proj) return;
      const hrs = toHours(r[cDur]); if (!hrs) return;
      const ym = toYm(cDate ? r[cDate] : '', defaultMonth); if (!ym) return;
      // saved mappings first — '__ignore__' drops the row (e.g. non-delivery staff, a Clockify project nobody wants counted)
      const maps = db.mappings || { users: {}, clockify: {} };
      const uMap = maps.users[nkey(uname)];
      const pRes = resolveClockify(proj);
      if (pRes && pRes.ignore) return;
      /* An ignored LOGIN still has its hours kept aside (skipped, below), so
         the Mapping tab can show who is being left out and how much, and so
         un-ignoring someone lands their hours at once. December 2026:
         Christine Freed's login sat on Ignore for weeks and nothing said so. */
      if (uMap === '__ignore__') { if (uname) { const sk = uname + '|' + proj + '|' + ym; skipped[sk] = (skipped[sk] || 0) + hrs; } return; }
      monthsSeen.add(ym);
      // match person: saved mapping → name match (exclusions block the fuzzy path)
      let person = (uMap && db.people[uMap]) ? db.people[uMap] : Object.values(db.people).find(p => namesMatch(p.name, uname) && !((maps.userX || {})[nkey(uname)] || []).includes(p.id));
      const personId = person ? person.id : ('unmatched:' + nkey(uname));
      if (!person) { unmatchedUsers[uname] = (unmatchedUsers[uname] || 0) + hrs; if (uname) { const sk = uname + '|' + proj + '|' + ym; skipped[sk] = (skipped[sk] || 0) + hrs; } }
      if (person && cTitle && r[cTitle] && !titles[personId]) titles[personId] = String(r[cTitle]).trim();
      if (person && cLast && /^\d{4}-\d{2}-\d{2}$/.test(String(r[cLast] || '').trim())) { const d = String(r[cLast]).trim(); if (!lastWorked[personId] || d > lastWorked[personId]) lastWorked[personId] = d; }
      // A detailed export carries a real day per row; that is a last-worked day too.
      if (person && cDate && !cLast && /^\d{4}-\d{2}-\d{2}/.test(String(r[cDate] || '').trim())) { const d = String(r[cDate]).trim().slice(0, 10); if (!/-01$/.test(d) && (!lastWorked[personId] || d > lastWorked[personId])) lastWorked[personId] = d; }   // a summary export dates every row the 1st; a detailed one carries real days
      // The hours stay under the Clockify name; the resolver says which fee
      // project (or internal line) they feed, and the Mapping tab fixes the rest.
      const via = pRes ? pRes.via : null;
      if (via === 'salesforce') sfHits++;
      if (!pRes) unmatchedProjects[proj] = (unmatchedProjects[proj] || 0) + hrs;
      const md = matchDetail[proj] || (matchDetail[proj] = { to: pRes ? describeKey(pRes.key).label : '— no project', via: via || 'unmapped', hours: 0 });
      md.hours += hrs;
      const key = actualKey(personId, proj, ym);
      agg[key] = (agg[key] || 0) + hrs;
      totalHours += hrs; rowCount++;
    });
    return {
      ok: true, agg, skipped, totalHours: Math.round(totalHours * 10) / 10, rowCount, sfHits, titles, lastWorked,
      matchDetail: Object.entries(matchDetail).map(([from, d]) => ({ from, to: d.to, via: d.via, hours: Math.round(d.hours * 10) / 10 })).sort((a, b) => b.hours - a.hours),
      months: [...monthsSeen].sort(),
      matchedUsers: Object.keys(db.people).length,
      unmatchedUsers: Object.entries(unmatchedUsers).map(([k, v]) => ({ name: k, hours: Math.round(v * 10) / 10 })).sort((a, b) => b.hours - a.hours),
      unmatchedProjects: Object.entries(unmatchedProjects).map(([k, v]) => ({ name: k, hours: Math.round(v * 10) / 10 })).sort((a, b) => b.hours - a.hours),
      cols: { user: cUser || cEmail, project: cProject, duration: cDur, date: cDate },
    };
  }

  /** Commit an analyzed Clockify report. mode 'replace' clears actuals for the
      report's months first (re-import a period cleanly); 'merge' adds. Drops
      rows whose person didn't match the roster (they carry no capacity). */
  function commitClockify(report, mode) {
    if (!report || !report.ok) return null;
    const db = readDb();
    db.actualsSkipped = db.actualsSkipped || {};
    if (mode === 'replace') {
      const set = new Set(report.months);
      Object.keys(db.actuals).forEach(k => { const ym = k.split('|')[2]; if (set.has(ym)) delete db.actuals[k]; });
      Object.keys(db.actualsSkipped).forEach(k => { if (set.has(k.slice(k.lastIndexOf('|') + 1))) delete db.actualsSkipped[k]; });
    }
    Object.entries(report.skipped || {}).forEach(([k, hrs]) => { db.actualsSkipped[k] = Math.round(((mode === 'merge' ? (db.actualsSkipped[k] || 0) : 0) + hrs) * 10) / 10; });
    let written = 0, skipped = 0;
    Object.entries(report.agg).forEach(([k, hrs]) => {
      if (k.startsWith('unmatched:')) { skipped++; return; }
      db.actuals[k] = Math.round((mode === 'merge' ? (db.actuals[k] || 0) : 0) + hrs * 10) / 10;
      written++;
    });
    /* A "[NEW HIRE]" placeholder that now has hours has started — clear the
       flag so Mapping and Clockify Reporting stop treating them as a slot. */
    const started = new Set();
    Object.entries(report.agg).forEach(([k, hrs]) => { const pid = k.split('|')[0]; if (hrs > 0 && db.people[pid] && db.people[pid].isNewHire) { db.people[pid].isNewHire = false; db.people[pid].updatedAt = new Date().toISOString(); started.add(pid); } });
    db.meta.clockifyImportedAt = new Date().toISOString();
    db.meta.clockifyMonths = [...new Set([...(db.meta.clockifyMonths || []), ...report.months])].sort();
    // One entry for the run, not one per row: a Clockify import lands thousands
    // of cells, and a trail nobody can read is a trail nobody reads.
    logStaff('staff-actuals', { mode, months: (report.months || []).join(', '), written, skipped });
    // Clockify carries the job title — fill roster titles that are still blank.
    Object.entries(report.titles || {}).forEach(([pid, t]) => { if (db.people[pid] && !db.people[pid].title) { db.people[pid].title = t; db.people[pid].updatedAt = new Date().toISOString(); } });
    // The day each person last logged time for — newest wins, never goes backwards.
    db.meta.lastWorked = db.meta.lastWorked || {};
    Object.entries(report.lastWorked || {}).forEach(([pid, d]) => { if (db.people[pid] && (!db.meta.lastWorked[pid] || d > db.meta.lastWorked[pid])) db.meta.lastWorked[pid] = d; });
    writeDb(db);
    return { written, skipped };
  }

  function clearActuals() {
    const db = readDb();
    const had = Object.keys(db.actuals || {}).length;
    db.actuals = {}; db.actualsSkipped = {}; delete db.meta.clockifyImportedAt; delete db.meta.clockifyMonths;
    writeDb(db);
    logStaff('staff-actuals-clear', { cleared: had });
  }

  /* ---------- entry-lateness stats (from /api/clockify?lateness=1) ---------- */
  function setLateness(rows) { const db = readDb(); db.lateness = rows; db.meta.latenessAt = new Date().toISOString(); writeDb(db); }
  /** PROFITABILITY MATRIX — the whole revenue projection (same math and
      row set as Revenue Projections) with Clockify burn (hours × cost rate)
      laid against it by month. Fee projects with no hours still show;
      matrix/Clockify projects with hours but no fee link show as $0-revenue
      rows. Ratings 5–7 grey out downstream, like Projections. */
  function profitability(monthsList) {
    const db = readDb(); const inWin = new Set(monthsList);
    const S2 = window.UFC_Store; const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!S2 || !cat || !cat.hydrated) return { ok: false, why: 'rates' };
    // ---- burned $ per MATRIX project → resolved onto fee-project ids where linked ----
    const burnByFee = {}; const burnLoose = {}; const noRate = new Set();
    const overhead = { byMonth: {}, hours: 0, cost: 0, ppl: {}, byProj: {} };   // macro / non-billable — real staff cost outside any fee
    /* PTO / vacation / holiday is macro time, but it is NOT discretionary
       overhead the way BD and internal work are — nobody should read a
       colleague's vacation as unproductive cost sitting against the fee book.
       It gets its own bucket so the non-billable line means what it says. */
    const timeOff = { byMonth: {}, hours: 0, cost: 0, ppl: {}, byProj: {} };
    /* Hours we could not price (no cost rate for the person's title). They are
       real effort that is missing from every cost figure below, so carry the
       size of the hole rather than letting margin quietly read as better. */
    const unpriced = { hours: 0, byPerson: {} };
    const addTo = (buck, proj, pid, person, rate, ym, h) => {
      buck.byMonth[ym] = (buck.byMonth[ym] || 0) + h * rate;
      buck.hours += h; buck.cost += h * rate;
      buck.byProj[proj] = (buck.byProj[proj] || 0) + h * rate;
      const op = buck.ppl[pid] || (buck.ppl[pid] = { name: person.name, title: person.title || '', rate, hours: 0, cost: 0, byMonth: {} });
      op.hours += h; op.cost += h * rate;
      const om = op.byMonth[ym] || (op.byMonth[ym] = { hours: 0, cost: 0 });
      om.hours += h; om.cost += h * rate;
    };
    Object.entries(db.actuals || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const pid = k.slice(0, i1), proj = k.slice(i1 + 1, i2), ym = k.slice(i2 + 1);
      if (!inWin.has(ym)) return;
      const person = db.people[pid];
      const rate = person ? costRateForTitle(person.title) : null;
      if (!rate) {
        const who = person ? (person.name + (person.title ? ' — ' + person.title : ' — no title')) : pid.replace(/^unmatched:/, '');
        noRate.add(who);
        unpriced.hours += h;
        unpriced.byPerson[who] = (unpriced.byPerson[who] || 0) + h;
        return;
      }
      const res = resolveClockify(proj);
      if (res && res.ignore) return;
      if ((res && res.internal) || isMacroProject(proj)) {
        const kind = res && res.internal ? res.internal : (isTimeOffProject(proj) ? 'timeoff' : 'overhead');
        addTo(kind === 'timeoff' ? timeOff : overhead, proj, pid, person, rate, ym, h);
        return;
      }
      const shares = res && res.feeIds && res.feeIds.length ? splitShares(res.feeIds, pid, ym) : (res && res.feeId ? { [res.feeId]: 1 } : null);
      const pour = (feeId, hrs) => {
        const bucket = feeId ? (burnByFee[feeId] = burnByFee[feeId] || { byMonth: {}, hours: 0, cost: 0, ppl: {}, srcNames: new Set() })
                             : (burnLoose[proj] = burnLoose[proj] || { byMonth: {}, hours: 0, cost: 0, ppl: {}, srcNames: new Set([proj]) });
        if (feeId) bucket.srcNames.add(proj);
        bucket.byMonth[ym] = (bucket.byMonth[ym] || 0) + hrs * rate;
        bucket.hours += hrs; bucket.cost += hrs * rate;
        const pp = bucket.ppl[pid] || (bucket.ppl[pid] = { name: person.name, title: person.title || '', rate, hours: 0, cost: 0, byMonth: {} });
        pp.hours += hrs; pp.cost += hrs * rate;
        const pm = pp.byMonth[ym] || (pp.byMonth[ym] = { hours: 0, cost: 0 });
        pm.hours += hrs; pm.cost += hrs * rate;
      };
      if (shares) Object.entries(shares).forEach(([id, f]) => { if (f > 0) pour(id, h * f); }); else pour(null, h);
    });
    // ---- revenue rows: SAME set + math as Revenue Projections ----
    const parents = (S2.listProjects() || []).filter(p => !(S2.isChangeOrder && S2.isChangeOrder(p)));
    const projects = S2.visibleProjects ? S2.visibleProjects(parents) : parents;
    const rows = [];
    const coIndex = S2.approvedChangeOrdersIndex ? S2.approvedChangeOrdersIndex() : null;
    projects.forEach(p => {
      const rating = S2.ratingFor ? S2.ratingFor(p) : 5;
      const revByMonth = {}; let revTotal = 0;
      const add = (ym, amt) => { if (inWin.has(ym)) { revByMonth[ym] = (revByMonth[ym] || 0) + amt; revTotal += amt; } };
      try {
        // One canonical series (store.billingSeries) — the frozen snapshot was
        // being read raw here too, so a slipped or adjusted month showed its
        // old figure against the moved effort.
        const dead = !!(S2.isDeadPursuit && S2.isDeadPursuit(p));
        ((dead ? [] : S2.billingSeries(p, cat)) || []).forEach(m => add(m.ym, m.invoice));
        (dead ? [] : (coIndex ? (coIndex[p.id] || []) : (S2.approvedChangeOrders ? S2.approvedChangeOrders(p.id) : []))).forEach(co => {
          try { S2.changeOrderDelta(co).byMonth.forEach(x => add(x.ym, x.net)); } catch (e) {}
        });
      } catch (e) {}
      const b = burnByFee[p.id];
      if (!revTotal && !b) return;                       // nothing in-window on either axis
      rows.push({
        key: 'fee:' + p.id, feeId: p.id, project: (p.project && p.project.name) || p.name || '(unnamed)', client: (p.project && p.project.client) || p.client || '', rating,
        included: rating >= 1 && rating <= 4, booked: rating === 1,
        revByMonth, revTotal: Math.round(revTotal),
        costByMonth: b ? b.byMonth : {}, cost: Math.round(b ? b.cost : 0), hours: b ? Math.round(b.hours * 10) / 10 : 0,
        ppl: b ? Object.values(b.ppl).sort((x, y) => y.cost - x.cost) : [],
        srcNames: b ? [...b.srcNames] : [],
      });
    });
    // ---- hours burning with NO fee link → $0-revenue rows ----
    Object.entries(burnLoose).forEach(([proj, b]) => {
      rows.push({ key: 'loose:' + proj, feeId: null, project: proj, client: '', rating: null, included: false, booked: false, revByMonth: {}, revTotal: 0, costByMonth: b.byMonth, cost: Math.round(b.cost), hours: Math.round(b.hours * 10) / 10, ppl: Object.values(b.ppl).sort((x, y) => y.cost - x.cost), srcNames: [proj], noLink: true });
    });
    rows.sort((a, b) => (a.rating || 9) - (b.rating || 9) || b.revTotal - a.revTotal || b.cost - a.cost);
    overhead.ppl = Object.values(overhead.ppl).sort((x, y) => y.cost - x.cost);
    timeOff.ppl = Object.values(timeOff.ppl).sort((x, y) => y.cost - x.cost);
    unpriced.people = Object.entries(unpriced.byPerson)
      .map(([name, hours]) => ({ name, hours: Math.round(hours * 10) / 10 }))
      .sort((a, b) => b.hours - a.hours);
    unpriced.hours = Math.round(unpriced.hours * 10) / 10;
    return { ok: true, rows, overhead, timeOff, unpriced, noRate: [...noRate], hasActuals: hasActuals() };
  }

  function getLateness() { const db = readDb(); return { rows: db.lateness || [], at: db.meta.latenessAt }; }
  /* The daily Clockify drop (clockify-latest.json, written by the scheduled
     job): the stamp of the last drop this store took, so a newer one is
     committed once and an older one never. */
  function clockifyDropAt() { return (readDb().meta || {}).clockifyDropAt || ''; }
  function markClockifyDrop(pulledAt) { const db = readDb(); db.meta.clockifyDropAt = String(pulledAt || ''); db.meta.clockifyDropTakenAt = new Date().toISOString(); writeDb(db); }
  /** Forget which drop was taken, so the next look at Box commits today's
      again — the repair when a merge or a stale tab has left the hours wrong. */
  function resetClockifyDrop() { const db = readDb(); delete db.meta.clockifyDropAt; delete db.meta.clockifyDropTakenAt; writeDb(db); logStaff('staff-actuals', { mode: 'retake', months: '', written: 0, skipped: 0 }); }
  /** personId → 'YYYY-MM-DD' of the last day they logged time for (from the
      actuals pull; the lateness pull tops it up). */
  function lastWorkedDays() {
    const db = readDb();
    const out = Object.assign({}, db.meta.lastWorked || {});
    (db.lateness || []).forEach(r => {
      if (!r.lastWorked) return;
      const person = Object.values(db.people).find(p => namesMatch(p.name, r.user));
      if (person && (!out[person.id] || r.lastWorked > out[person.id])) out[person.id] = r.lastWorked;
    });
    return out;
  }

  /** TIME-ENTRY COMPLIANCE — who logged how much of the bar that applies to
      THEM, month by month. Shared by the Time Entry tab and its Excel export
      so the two can never diverge.

      Fairness rules baked in (all of them deliberate):
        • the bar is the person's own capacity (part-timers judged against
          their %, never the full-time number); current month is pro-rata
        • months before someone's first-ever logged hour aren't expected
          (new joiners) → cell = null, excluded from the score
        • months on a leave of absence aren't expected → cell = 'leave'
        • people with no hours on record at all can't be measured → they
          come back in `untracked`, not as a 0% row
      opts.clockifyUsers (optional) sharpens the untracked reason text.
      Returns { months, rows, untracked, left, placeholders, prorata, nowYm }. */
  /* How much of the CURRENT month can fairly be expected so far.
     People log in arrears — end of day, end of week — so the month is judged
     by working days elapsed (Mon–Fri, before today) minus a grace of one
     working week. Until that grace is used up the month is "not yet due":
     nothing is expected, nothing is counted as missing. The previous month
     is always fully due: by the 1st it is over, and the grace has passed. */
  const COMPLIANCE_GRACE_WORKING_DAYS = 5;
  function workingDaysIn(y, m) { let n = 0; const d = new Date(Date.UTC(y, m - 1, 1)); while (d.getUTCMonth() === m - 1) { const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; d.setUTCDate(d.getUTCDate() + 1); } return n; }
  function workingDaysElapsed(now) { let n = 0; const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)); while (d.getUTCDate() < now.getUTCDate() && d.getUTCMonth() === now.getUTCMonth()) { const w = d.getUTCDay(); if (w !== 0 && w !== 6) n++; d.setUTCDate(d.getUTCDate() + 1); } return n; }
  function currentMonthExpectation(now) {
    now = now || new Date();
    const total = workingDaysIn(now.getUTCFullYear(), now.getUTCMonth() + 1);
    const elapsed = workingDaysElapsed(now);
    const due = Math.max(0, elapsed - COMPLIANCE_GRACE_WORKING_DAYS);
    return { frac: total ? Math.min(1, due / total) : 0, elapsed, total, grace: COMPLIANCE_GRACE_WORKING_DAYS, early: due <= 0 };
  }
  function complianceRows(monthsList, opts) {
    opts = opts || {};
    const now = opts.now ? new Date(opts.now) : new Date();
    const nowYm = ymOf(now);
    const ms = (monthsList || []).filter(m => m <= nowYm);
    const expect = currentMonthExpectation(now);
    const prorata = expect.frac;
    const db = readDb();
    const perPM = {};
    Object.entries(db.actuals).forEach(([k, h]) => { const [pid, , ym] = k.split('|'); (perPM[pid] = perPM[pid] || {})[ym] = (perPM[pid][ym] || 0) + h; });
    const firstEver = {}, lastEver = {};
    let dataStart = null;   // the earliest month ANYONE has hours — the edge of the data, not anyone's start
    Object.keys(db.actuals).forEach(k => { const [pid, , ym] = k.split('|'); if (!firstEver[pid] || ym < firstEver[pid]) firstEver[pid] = ym; if (!lastEver[pid] || ym > lastEver[pid]) lastEver[pid] = ym; if (!dataStart || ym < dataStart) dataStart = ym; });
    const onLeave = {};
    leaveStatus().forEach(l => {
      const set = onLeave[l.person.id] || (onLeave[l.person.id] = new Set());
      let m = l.start, guard = 0;
      while (m <= l.end && guard++ < 240) { set.add(m); m = ymAdd(m, 1); }
    });
    const ckUsers = opts.clockifyUsers || [];
    const userMaps = (db.mappings || {}).users || {};
    const hasCkMapping = (person) => !ckUsers.length ? true : ckUsers.some(u => {
      const m = userMaps[u.name.toLowerCase().replace(/\s+/g, ' ').trim()];
      if (m) return m === person.id;
      return namesMatch(person.name, u.name) && !userExcluded(u.name, person.id);
    });

    const rows = [], untracked = [], left = [], placeholders = [];
    listPeople().forEach(person => {
      if (!inView(person)) return;
      if (_viewClockifyTeam && !_viewClockifyTeam.has(person.id)) return;
      if (isPlaceholderPerson(person)) { placeholders.push(person); return; }   // an open role is need on a project, not someone to chase
      const logged = perPM[person.id] || {};
      if (person.isNewHire && !Object.keys(logged).length) return;   // a placeholder with no hours yet; one with hours has started
      // A start month set by hand wins; otherwise the first month with hours.
      const joined = person.joinedYm || firstEver[person.id] || null;
      const joinedByHand = !!person.joinedYm;
      /* Someone marked as left is off the list once the window is entirely
         after their last month — and straight away if they never logged an
         hour, since there is nothing of theirs to show. They come back in
         `left` (for a count and an undo link), not as a Not measured row. */
      if (person.leftYm && (!joined || (ms.length && ms.every(ym => hasLeftBy(person, ym))))) { left.push(person); return; }
      if (!joined) {
        const reason = !ckUsers.length ? 'no hours on record — not started, or not mapped to Clockify'
          : (hasCkMapping(person) ? 'mapped to Clockify, but no hours have arrived yet' : 'no Clockify user mapped');
        untracked.push({ person, reason });
        return;
      }
      const cap = capacityHours(person);
      const leaveMs = onLeave[person.id];
      const byMonth = {}; let expectedMonths = 0, okMonths = 0, totLogged = 0, totCap = 0, leaveMonths = 0, shortfall = 0;
      ms.forEach(ym => {
        if (ym < joined) { byMonth[ym] = null; return; }
        if (hasLeftBy(person, ym)) { byMonth[ym] = null; return; }   // gone — nothing expected after their last month
        /* The month someone FIRST logs is a partial month — they joined some
           day inside it — so it is shown but never scored. No start date to
           keep: the first logged hour is the start. */
        if (ym === joined && ym !== nowYm && (joinedByHand || joined > dataStart)) { byMonth[ym] = { h: logged[ym] || 0, capM: 0, pct: (logged[ym] || 0) > 0 ? 1 : 0, joinMonth: true }; return; }   // a first month AT the data edge is just where the data starts — unless someone said it is a start
        if (leaveMs && leaveMs.has(ym)) { byMonth[ym] = 'leave'; leaveMonths++; return; }
        /* Once someone has started logging, every month is expected of them
           until they are on leave or marked inactive — whether or not the
           matrix has an allocation for them that month. Gating on
           allocations let a person with no row for August read as "not
           expected" in August, which is exactly the month to chase. */
        const h = logged[ym] || 0;
        if (person.active === false && !h && ym > (lastEver[person.id] || '')) { byMonth[ym] = null; return; }
        if (ym === nowYm && expect.early) {
          // Too early in the month to expect anything: show what has been
          // logged, expect nothing, count nothing as missing.
          byMonth[ym] = { h, capM: 0, pct: h > 0 ? 1 : 0, early: true };
          return;
        }
        const capM = cap * (ym === nowYm ? prorata : 1);
        const pct = capM ? h / capM : 0;
        byMonth[ym] = { h, capM, pct };
        expectedMonths++; totLogged += h; totCap += capM;
        shortfall += Math.max(0, capM - h);                 // over-logging one month never banks credit for another
        if (pct >= 0.8) okMonths++;
      });
      if (!expectedMonths) { if (leaveMonths) untracked.push({ person, reason: 'on leave for this whole window' }); return; }
      const lastMs = ms.filter(m => byMonth[m] && byMonth[m] !== 'leave' && !byMonth[m].early).slice(-1)[0];
      const lastPct = lastMs ? byMonth[lastMs].pct : 0;
      rows.push({
        person, byMonth, expectedMonths, okMonths, totLogged, totCap,
        compliance: expectedMonths ? okMonths / expectedMonths : 0,
        lastMs, lastPct, behindHrs: Math.round(shortfall * 10) / 10, capMonth: cap,
        joinedMid: joined > ms[0] && (joinedByHand || joined > dataStart), joined, leaveMonths,
      });
    });
    rows.sort((a, b) => b.behindHrs - a.behindHrs || a.lastPct - b.lastPct);
    return { months: ms, rows, untracked, left, placeholders, prorata, nowYm, expect };
  }

  /* ---------- "behind": more than one month of their own hours missing ----------
     One rule for the tab, the Excel export, the status digest and the nudges.
     A person is behind when the hours missing across the window add up to
     more than a full month of THEIR capacity (a part-timer's month is
     smaller). A few hours light in a month is noise; a month's worth is a
     gap in the record. */
  function behindMonths(row) { const cap = row.capMonth || capacityHours(row.person); return cap ? (row.behindHrs || 0) / cap : 0; }
  function isBehind(row) { return (row.totCap || 0) > 0 && behindMonths(row) > 1; }
  /** Dollar value of the hours a person has not logged, at the internal cost
      rate for their title — null when no rate is known for them. */
  function missingCost(row) { const rate = personCostRate(row.person); return rate ? Math.round((row.behindHrs || 0) * rate) : null; }

  /** The one line that says where a person stands — the trend column on the
      Clockify Reporting tab and the Flags column of its export both read it.
      "last entry dated 9/3" is the DATE ON the latest time entry (the day the
      work was performed), never the day it was keyed in.
      Returns { text, tone } with tone 'bad' | 'warn' | 'ok' | 'mute' | 'leave'. */
  function fmtDayShort(iso) { const d = new Date(String(iso) + 'T00:00:00Z'); return isNaN(d) ? String(iso) : (d.getUTCMonth() + 1) + '/' + d.getUTCDate(); }
  function lastTimeEntered(row, months) {
    const day = (readDb().meta.lastWorked || {})[row.person.id];
    if (day) return 'last entry dated ' + fmtDayShort(day);   // the day the work was done, per the entry itself — not the day it was typed in
    const withHours = (months || []).filter(m => row.byMonth[m] && row.byMonth[m] !== 'leave' && row.byMonth[m].h > 0);
    return withHours.length ? 'last hours in ' + ymLabel(withHours[withHours.length - 1]) + ' (re-pull actuals for the exact day)' : 'no hours in this window';
  }
  function complianceNote(row, comp) {
    const ms = (comp && comp.months) || Object.keys(row.byMonth).sort();
    if (row.person.leftYm) return { text: 'left the firm ' + ymLabel(row.person.leftYm), tone: 'mute' };
    const exp = ms.filter(m => row.byMonth[m] && row.byMonth[m] !== 'leave' && !row.byMonth[m].early && !row.byMonth[m].joinMonth);
    if (!exp.length) return row.leaveMonths ? { text: 'on leave', tone: 'leave' } : { text: '—', tone: 'mute' };
    const pcts = exp.map(m => row.byMonth[m].pct);
    const last = pcts[pcts.length - 1];
    const lastM = ymLabel(exp[exp.length - 1]);
    if (last === 0) return { text: lastTimeEntered(row, ms), tone: 'bad' };
    if (last < 0.5) return { text: Math.round(last * 100) + '% in ' + lastM + ' · ' + lastTimeEntered(row, ms), tone: 'bad' };
    const avg = pcts.reduce((s, x) => s + x, 0) / pcts.length;
    if (avg >= 0.95) return { text: 'steady', tone: 'ok' };
    if (avg >= 0.8) return { text: 'mostly on target', tone: 'ok' };
    if (pcts.length >= 3 && last < pcts[0] - 0.25) return { text: 'slipping', tone: 'warn' };
    return { text: 'avg ' + Math.round(avg * 100) + '% of bar', tone: 'warn' };
  }

  /** Contract role titles with no allocated person whose title plausibly
      covers them — "who's this project's contract-priced role, unstaffed?"
      Shared by the Insights tab and the By Project view badge. */
  function unassignedRoles(months) {
    const out = [];
    planProjects().forEach(pp => {
      if (!pp.feeId) return;
      const pn = pp.label;
      const cp = contractPlan(pp.key, months, pp.client); if (!cp || !cp.roles.length) return;
      const staffedTitles = [...new Set(listAllocations().filter(a => allocKey(a) === pp.key).map(a => ((getPerson(a.personId) || {}).title || '').trim()))].filter(Boolean);
      const famOf = (t) => { const f = titleFamily(t); return f ? f.titleId : null; };
      const fams = new Set(staffedTitles.map(famOf).filter(Boolean));
      cp.roles.forEach(r => {
        if (r.hours < 20) return;                                  // ignore slivers
        const fam = famOf(r.title);
        const covered = (fam && fams.has(fam)) || staffedTitles.some(t => tokenScore(t, r.title) >= 0.5);
        if (!covered) out.push({ project: pn, role: r.title, hours: r.hours, fte: r.fteMonths });
      });
    });
    return out.sort((a, b) => b.hours - a.hours);
  }

  /** Contract → Allocation bridge: EVERY fee-tool role whose demand the
      staffing matrix hasn't (fully) covered on that project — named or not.
      A named resource diffs against that person's own allocations; an
      unnamed/placeholder role (blank, TBD, [NEW HIRE]) is still open demand,
      diffed against project allocations from people whose TITLE matches the
      role, and the page prompts for a name before anything is created.
      NOTHING is written here — the page shows a preview and the leader
      confirms before any allocation is created.
      Returns [{ project, client, open, roleTitle, resource|null, roles[],
                 person|null, isNew, personId|null, topUp, via,
                 segments:[{start,end,need,want,have}], totalNeedFteMo }] */
  /* ---------- dismissed contract-staffing rows ----------
     Not every named contract role becomes an allocation. A pursuit that never
     closed, a person named in a proposal who was never going to do the work —
     these are noise that used to sit on the list forever with no way to clear
     it. Dismissing is a JUDGEMENT, recorded with who and why, never a delete:
     the row is hidden from the working list and kept in a roll-up so it can
     be reopened. Lives in staff.json, so the whole team sees one decision.

     The key must survive recomputation (rows are rebuilt from scratch every
     call) AND a project rename, so it is built from the CANONICAL project
     name plus either the open role or the contract-named person. */
  function gapKey(row) {
    const who = row.open ? 'open:' + String(row.roleTitle || '').toLowerCase()
                         : 'who:' + nkey(canonicalName(row.resource || ''));
    return (row.feeId ? 'fee:' + row.feeId : nkey(row.project)) + '|' + who;
  }
  function dismissedGaps() { const db = readDb(); return db.dismissedGaps || {}; }
  /** Hide a contract-staffing row from the working list, with a reason. */
  function dismissGap(key, reason) {
    if (!key) return null;
    guardWrite('dismiss', gapKeyRow(key));
    const db = readDb();
    db.dismissedGaps = db.dismissedGaps || {};
    const S2 = window.UFC_Store;
    let by = '';
    try { by = (S2 && S2.getCurrentUser) ? (S2.getCurrentUser().name || S2.getCurrentUser().username || '') : ''; } catch (e) {}
    db.dismissedGaps[key] = { at: new Date().toISOString(), by, reason: String(reason || '').trim() };
    writeDb(db);
    logStaff('staff-gap-dismiss', { key, reason: db.dismissedGaps[key].reason || 'no reason given' });
    return db.dismissedGaps[key];
  }
  /** Put a dismissed row back on the working list. */
  function restoreGap(key) {
    guardWrite('restore', gapKeyRow(key));
    const db = readDb();
    if (!db.dismissedGaps || !db.dismissedGaps[key]) return false;
    delete db.dismissedGaps[key];
    writeDb(db);
    logStaff('staff-gap-restore', { key });
    return true;
  }
  function contractStaffingGaps() {
    const S2 = window.UFC_Store;
    if (!S2 || !S2.computeMonthsByPhase) return [];
    const db = readDb();
    const nowYm = currentYM();
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const out = [];

    // Diff ONE fee project's contract demand against the allocations keyed
    // to it, pushing gap entries into out. Coverage is by key, so every
    // Clockify name and every spelling of the job is one project here.
    const collect = (feeId, links) => {
      const key = 'fee:' + feeId; const d = describeKey(key);
      const pn = d.label, client = d.client;
      const sameJob = (a) => allocKey(a) === key;
      // Contract demand per NAMED person, summed across roles and linked fee
      // projects (one person can hold two roles, or appear in two links).
      const byName = {};
      links.forEach(link => {
        const p = feeRecords().find(x => x.id === link.id);
        if (!p || !p.roles || !p.roles.length || !p.timeline) return;
        if (p.project && p.project.status === 'lost') return;   // dead proposals aren't staffing demand
        let byPhase; try { byPhase = S2.computeMonthsByPhase(p); } catch (e) { return; }
        const phaseOf = {};
        (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOf[m.year + '-' + m.month] = ph.id; }));
        const pMonths = S2.enumerateMonths(p.timeline);
        p.roles.forEach(r => {
          if (!feeRoleInView(p, r)) return;
          // Blank, TBD and [NEW HIRE] resources aren't people — but the role
          // is still open demand: track it per role TITLE, to be named later.
          const nm = cleanName(r.resource || '');
          const isOpen = !nm || /^tbd\b/i.test(nm) || isNewHireName(r.resource);
          const t = cat && cat.titles && cat.titles.find(x => x.id === r.titleId);
          const roleLabel = (r.projectRole || '').trim() || (t && (t.name || t.label)) || 'Role';
          const key = isOpen ? ' open:' + roleLabel.toLowerCase() : nm.toLowerCase();
          const e = byName[key] || (byName[key] = { name: isOpen ? null : nm, open: isOpen, roleLabel, want: {}, roles: new Set(), via: link.via });
          e.roles.add(roleLabel);
          pMonths.forEach(m => {
            const ym = m.year + '-' + String(m.month).padStart(2, '0');
            const mk = m.year + '-' + m.month;                 // fee-tool keys are non-padded
            const fte = (r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : ((r.fte && r.fte[phaseOf[mk]]) || 0);
            if (fte) e.want[ym] = (e.want[ym] || 0) + fte;
          });
        });
      });
      Object.values(byName).forEach(e => {
        let person = null, existing = [];
        if (e.open) {
          // Open role: coverage = this project's allocations from people whose
          // TITLE matches the role (same heuristic as unassignedRoles), so a
          // PM already staffed against an open PM slot isn't double-demanded.
          const rf = titleFamily(e.roleLabel);
          const covers = (pt) => { if (!pt) return false; const f = titleFamily(pt); return (f && rf && f.titleId === rf.titleId) || tokenScore(pt, e.roleLabel) >= 0.5; };
          const roleKey = String(e.roleLabel).toLowerCase();
          existing = db.allocations.filter(a => sameJob(a) && (
            // an allocation created FOR this open role always counts, whatever
            // the assignee's title says — otherwise confirming never clears it
            String(a.contractRole || '').toLowerCase() === roleKey ||
            covers(((db.people[a.personId] || {}).title || '').trim())
          ));
        } else {
          person = personForContractName(e.name);   // saved alias first, then tolerant match
          // The name may match SEVERAL roster records (duplicate people are a
          // real condition) — coverage must count rows from ALL of them, or a
          // fully-staffed person "reports unstaffed" because the lookup picked
          // the duplicate that holds no rows. Anchor the entry on whichever
          // record actually has allocations on this project.
          const matches = Object.values(db.people).filter(pp => namesMatch(pp.name, e.name));
          if (person && !matches.some(m => m.id === person.id)) matches.push(person);
          const matchIds = new Set(matches.map(m => m.id));
          const nameKey = nkey(canonicalName(e.name));
          existing = db.allocations.filter(a => sameJob(a) && (
            matchIds.has(a.personId) ||
            // allocation created FOR this contract name (leader mapped it to
            // someone else) counts even before/without a saved alias
            nkey(canonicalName(a.contractResource || '')) === nameKey
          ));
          const onProj = matches.find(m => db.allocations.some(a => a.personId === m.id && sameJob(a)));
          if (onProj) person = onProj;
        }
        const covAt = (ym) => existing.reduce((s, a) => s + (allocActiveIn(a, ym) ? (a.pct || 0) : 0), 0);
        // Month-by-month shortfall (contract minus what's already allocated),
        // compressed into consecutive equal-% segments — Option A: one
        // proposed allocation per distinct FTE window, faithful to the phases.
        const segs = []; let cur = null;
        Object.keys(e.want).sort().forEach(ym => {
          const want = Math.round(e.want[ym]);
          const have = Math.round(covAt(ym));
          const need = Math.max(0, want - have);
          if (!need) { cur = null; return; }
          if (cur && cur.need === need && ymAdd(cur.end, 1) === ym) { cur.end = ym; }
          else { cur = { start: ym, end: ym, need, want, have }; segs.push(cur); }
        });
        // Segments that ended before this month are history, not a staffing action.
        const future = segs.filter(sg => sg.end >= nowYm);
        if (!future.length) return;
        /* Judgement context, so "is this real?" can be answered on the row.
           A rating-6 pursuit naming someone is not a staffing decision; a
           rated-1 booked project is. The revenue leader is who to ask. */
        let rating = null, lead = '', status = '';
        try {
          const lp = links.map(l => feeRecords().find(x => x.id === l.id)).filter(Boolean)
            .sort((a, b) => (S2.ratingFor ? S2.ratingFor(a) : 9) - (S2.ratingFor ? S2.ratingFor(b) : 9))[0];
          if (lp) {
            rating = S2.ratingFor ? S2.ratingFor(lp) : null;
            const pj = lp.project || {};
            status = pj.status || '';
            lead = (S2.leaderDisplay ? S2.leaderDisplay(pj.leadId || pj.lead) : (pj.lead || '')) || '';
          }
        } catch (err) {}
        const row = {
          feeId, project: pn, client,
          pursuit: !(status === 'won' || status === 'active'), status,
          open: !!e.open, roleTitle: e.roleLabel || [...e.roles][0] || 'Role',
          resource: e.name, roles: [...e.roles],
          person, isNew: e.open ? false : !person,
          personId: e.open ? null : (person ? person.id : personIdForName(e.name)),
          topUp: existing.length > 0,
          via: e.via,
          rating, lead,
          segments: future,
          totalNeedFteMo: Math.round(future.reduce((s, sg) => s + sg.need * monthsBetween(sg.start, sg.end).length, 0)) / 100,
        };
        row.key = gapKey(row);
        row.dismissed = dismissedGaps()[row.key] || null;
        out.push(row);
      });
    };

    // Every live fee project with a staffed roster: signed work AND the
    // pursuits — a new proposal's staffing is the earliest signal the
    // bandwidth plan gets, so it is suggested the moment it is priced,
    // flagged as a pursuit and accepted as pursuit rows. Only dead work
    // (lost, rating 7) and closed work demand nothing.
    const planned = new Set(db.allocations.map(a => a.feeId).filter(Boolean));
    feeRecords().forEach(p => {
      if (!p.roles || !p.roles.length || !p.timeline) return;
      const st = (p.project && p.project.status) || '';
      if (st === 'lost' || st === 'closed') return;
      if (S2.isDeadPursuit && S2.isDeadPursuit(p)) return;
      if (S2.isChangeOrder && S2.isChangeOrder(p)) return;
      collect(p.id, [{ id: p.id, via: planned.has(p.id) ? 'mapped' : 'direct' }]);
    });

    return out.sort((a, b) => b.totalNeedFteMo - a.totalNeedFteMo);
  }

  /* ===== Schedule shifts — carrying the PEOPLE with the contract =====
     When Reconciliation slips a project, shiftSchedule moves the contract
     staffing (fteMonthly) and stamps `staffingShiftPending` on the project.
     This store holds the NAMED-people allocations, so they don't move by
     themselves — these three close that loop: list what's waiting, find the
     rows, move them. The Staffing page surfaces it as a one-click banner. */

  /** Every allocation row whose matrix project resolves to this fee project
      (through the saved fee-link first, fuzzy match otherwise). */
  function allocationsForFeeProject(feeProjectId) { return listAllocations().filter(a => a.feeId === feeProjectId); }

  /** Shift every allocation on a fee project by N months (start and end move
      together, so row lengths are preserved). Returns how many rows moved. */
  function shiftAllocationsForFeeProject(feeProjectId, months) {
    const n = parseInt(months, 10);
    if (!n) return 0;
    const rows = allocationsForFeeProject(feeProjectId);
    rows.forEach(a => {
      if (a.start) a.start = ymAdd(a.start, n);
      if (a.end) a.end = ymAdd(a.end, n);
      saveAllocation(a);
    });
    return rows.length;
  }

  /** Projects whose schedule moved but whose people allocations haven't —
      the Staffing page's worklist. */
  function pendingContractShifts() {
    try {
      const S2 = window.UFC_Store;
      if (!S2 || !S2.listProjects) return [];
      return S2.listProjects().filter(p => p.staffingShiftPending).map(p => ({
        id: p.id,
        name: (p.project && p.project.name) || 'Untitled',
        months: +p.staffingShiftPending.months || 0,
        at: p.staffingShiftPending.at || '',
        by: p.staffingShiftPending.by || '',
        allocations: allocationsForFeeProject(p.id).length,
      }));
    } catch (e) { return []; }
  }


  /** Bandwidth freeing up over the next 3 months, per person — the biggest
      drop below the 100% line and when it lands. Always looks forward from
      "now", independent of whatever window the page happens to be showing. */
  function comingAvailable(opts) {
    const o = opts || {};
    /* PURSUITS ARE OUT by default. This report exists to start "who can take
       new work" conversations, and unwon pursuit load makes people look busy
       who are not actually committed. Callers must opt in explicitly. */
    const gridOpts = Object.assign({}, o, { includePursuit: !!o.includePursuit });
    /* The threshold is on capacity freed BELOW the 100% line, not on the raw
       drop. Someone at 315% falling to 90% sheds 225 points on paper but only
       frees 10 points of real capacity — they were over-committed, not
       available. Reading the raw drop is what put a 315%-allocated person at
       the top of a "coming available" list. */
    const minFreedPct = o.minFreedPct == null ? 25 : o.minFreedPct;
    const nowYm = currentYM();
    const nextMs = []; { let [fy, fm] = nowYm.split('-').map(Number); for (let i = 0; i < 4; i++) { nextMs.push(fy + '-' + String(fm).padStart(2, '0')); fm++; if (fm > 12) { fm = 1; fy++; } } }
    return bandwidthGrid(nextMs, gridOpts).filter(r => !(r.person && (r.person.nonBillable || isGroupPerson(r.person)))).map(r => {
      const cur = r.byMonth[nextMs[0]] || 0;
      const capped = Math.min(cur, 100);
      let best = null;
      nextMs.slice(1).forEach(m => {
        const v = r.byMonth[m] || 0;
        if (v < 100 && (capped - v) >= minFreedPct && (!best || v < best.v)) best = { m, v };
      });
      if (!best) return null;
      const freedPct = capped - best.v;
      const freedH = Math.round(freedPct / 100 * capacityHours(r.person));
      return freedH > 0 ? { person: r.person, cur, to: best.v, m: best.m, freedH, freedPct,
                            stillLoaded: cur > 100 } : null;
    }).filter(Boolean)
      /* Sorted by how AVAILABLE they end up — the person dropping to 20% is a
         better answer to "who can take this?" than one dropping to 95% who
         happens to have more raw hours. Hours freed breaks ties. */
      .sort((a, b) => a.to - b.to || b.freedH - a.freedH);
  }

  /** People with meaningfully large non-client ("macro") time in the window —
      the >40h leadership threshold. Dedicated BOH staff (≥90% internal) are
      split out separately since that's expected, not a flag. */
  function substantialMacroTime(months) {
    const all = (hasActuals() && macroHours) ? macroHours(months) : [];
    // People explicitly MARKED non-billable (Mapping tab) are pure overhead:
    // heavy internal time is their job, not a flag. They surface in their own
    // strip instead of the table — visible, never alarming.
    const isNB = (r) => !!(r.person && r.person.nonBillable);
    return {
      overhead: all.filter(r => isNB(r) && r.hours > 40),
      boh: all.filter(r => !isNB(r) && r.pct >= 0.9 && r.hours > 40),
      flagged: all.filter(r => !isNB(r) && r.pct < 0.9 && r.hours > 40),
    };
  }

  /** Apply Clockify job titles to the roster (Clockify is the source of truth
      for titles). users: [{name, title}] from /api/clockify?list=users&titles=1.
      Uses saved people-mappings first, then tolerant name match. */
  function applyClockifyTitles(users) {
    const db = readDb(); const maps = (db.mappings && db.mappings.users) || {};
    let set = 0;
    (users || []).forEach(u => {
      const t = (u.title || '').trim(); if (!t) return;
      let person = null;
      const mapped = maps[nkey(u.name)];
      if (mapped && db.people[mapped]) person = db.people[mapped];
      if (!person) person = Object.values(db.people).find(p => namesMatch(p.name, u.name));
      if (person && person.title !== t) { person.title = t; person.updatedAt = new Date().toISOString(); set++; }
    });
    // Clockify's email is the address the nudges go to — keep it on the
    // roster so it is there even when the live list cannot be pulled.
    let mails = 0;
    (users || []).forEach(u => {
      const e = String(u.email || '').trim().toLowerCase(); if (!e || !/@/.test(e)) return;
      const mapped = maps[nkey(u.name)];
      const person = (mapped && db.people[mapped]) || Object.values(db.people).find(p => namesMatch(p.name, u.name));
      if (person && person.email !== e) { person.email = e; person.updatedAt = new Date().toISOString(); mails++; }
    });
    if (set || mails) { writeDb(db); if (set) logStaff('staff-titles', { titles: set }); }
    return set;
  }
  /** The address a person is reached at: the roster's (filled from Clockify
      or typed by an admin), else the firm's pattern — first initial + surname
      @savills.us — marked as a guess so a sender can check it. */
  function personEmail(person) {
    if (!person) return { email: '', source: 'none' };
    if (person.email && /@/.test(person.email)) return { email: String(person.email).toLowerCase(), source: 'roster' };
    if (isPlaceholderPerson(person) || isNewHireName(person.name)) return { email: '', source: 'none' };
    // the fee tool's own directory knows its leaders' logins (Brianna King is bsheppardking@, not bking@)
    try { const S2 = window.UFC_Store; const L = (S2 && S2.REVENUE_LEADERS) || []; const hit = L.find(l => l.username && /@/.test(l.username) && (namesMatch(person.name, l.displayName || '') || (l.aliases || []).some(a => !/@/.test(a) && namesMatch(person.name, a)))); if (hit) return { email: String(hit.username).toLowerCase(), source: 'directory' }; } catch (e) {}
    const parts = cleanName(flipComma(person.name)).toLowerCase().replace(/[^a-z\s'-]/g, '').split(/\s+/).filter(Boolean);
    if (parts.length < 2) return { email: '', source: 'none' };
    const first = parts[0], last = parts.slice(1).join('').replace(/['-]/g, '');
    return { email: first[0] + last + '@savills.us', source: 'guess' };
  }
  function setPersonEmail(personId, email) {
    const db = readDb(); const p = db.people[personId]; if (!p) return null;
    const e = String(email || '').trim().toLowerCase();
    if ((p.email || '') === e) return p;
    p.email = e || undefined; if (!e) delete p.email; p.updatedAt = new Date().toISOString();
    writeDb(db); logStaff('staff-person', { person: p.name, changes: [{ field: 'email', to: e || '(cleared)' }] });
    return p;
  }

  /* ---------- dollars: internal cost rates by title ----------
     A person's job title (captured from Clockify) maps to a rate family + tier
     via the catalog's staff-title map; the tier's costFloor is the internal
     cost rate. Rates exist only post-login (rates.json), never stored here. */
  function titleFamily(title) {
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!cat || !title) return null;
    const t = String(title).trim().toLowerCase(); if (!t) return null;
    // saved manual mapping (Mapping tab) wins — shared via staff.json
    const db = readDb();
    const saved = db.mappings && db.mappings.titles && db.mappings.titles[t];
    if (saved) return { titleId: saved.titleId, tierId: saved.tierId };
    const map = cat.staffTitleMap || [];
    let hit = map.find(m => m.staffTitle.toLowerCase() === t);
    if (!hit) hit = map.find(m => t.includes(m.staffTitle.toLowerCase()));
    if (!hit) hit = map.find(m => m.staffTitle.toLowerCase().includes(t));
    if (hit) return { titleId: hit.titleId, tierId: hit.tierId };
    const byName = (cat.titles || []).find(x => (x.name || '').toLowerCase() === t);
    return byName ? { titleId: byName.id, tierId: 'mid' } : null;
  }
  function costRateForTitle(title) {
    const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!cat || !cat.hydrated) return null;
    const fam = titleFamily(title); if (!fam) return null;
    const fx = (cat.titles || []).find(x => x.id === fam.titleId); if (!fx) return null;
    const tier = (fx.tiers || []).find(t => t.id === fam.tierId) || (fx.tiers || [])[1];
    return (tier && tier.costFloor) || null;
  }
  function personCostRate(person) { return person ? costRateForTitle(person.title) : null; }
  /* ---------- the CONTRACTED rate: what a role on a fee project bills at ----------
     Per role: the grid (or contracted) rate, escalated to the project's start
     year, less the client discount — the rate the client was charged for that
     hour. Averaged per title weighted by the role's hours, plus the project's
     blended rate (fee ÷ contract hours) for a person whose title the contract
     does not carry. Against Savills revenue this answers "did the hours we
     spent bill out at what we priced?", where the cost rate answers "did we
     make money?". */
  function contractRates(feeId) {
    const S2 = window.UFC_Store; const cat = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const p = feeRecords().find(x => x.id === feeId);
    if (!p || !cat || !cat.hydrated || !p.roles || !p.roles.length || !p.timeline) return null;
    const a = p.assumptions || {}; const hrs = a.hrsPerMo || S2.PRICING_HOURS_PER_MONTH;
    const esc = (a.escalation || 0) / 100, baseYear = a.catalogBaseYear || 2025, startYear = p.timeline.startYear || baseYear, disc = (a.discount || 0) / 100;
    const byPhase = S2.computeMonthsByPhase(p); const phaseOf = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOf[m.year + '-' + m.month] = ph.id; }));
    const months = S2.enumerateMonths(p.timeline);
    const byTitle = {}; let dollars = 0, hours = 0;
    p.roles.forEach(r => {
      const tier = S2.getTierRateFromCatalog(r, cat, p); if (!tier) return;
      const eff = tier * Math.pow(1 + esc, startYear - baseYear) * (1 - disc);
      let h = 0;
      months.forEach(m => { const mk = m.year + '-' + m.month; const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : ((r.fte && r.fte[phaseOf[mk]]) || 0)) / 100; h += fte * hrs; });
      if (!h) return;
      const t = byTitle[r.titleId] || (byTitle[r.titleId] = { dollars: 0, hours: 0 });
      t.dollars += eff * h; t.hours += h; dollars += eff * h; hours += h;
    });
    if (!hours) return null;
    const byTitleId = {}; Object.keys(byTitle).forEach(k => { byTitleId[k] = byTitle[k].dollars / byTitle[k].hours; });
    return { byTitleId, blended: dollars / hours };
  }
  /** The rate a person's hours on a fee project were priced at: their title's
      contracted rate on that project, else the project's blended rate. */
  function personContractRate(person, feeId) {
    const cr = contractRates(feeId); if (!cr) return null;
    const fam = titleFamily(person && person.title);
    return (fam && cr.byTitleId[fam.titleId]) || cr.blended || null;
  }

  /* ---------- macro / non-client time ----------
     "PPM", "Macro" — General Non-Billable Work, Business Development: hours
     worked that are not attributed to a client. */
  const MACRO_RX = /\bmacro\b|non-?billable|business\s*development|^\s*ppm\b/i;
  function isMacroProject(name) { return MACRO_RX.test(String(name || '')); }
  /** PTO/vacation/holiday time — a distinct slice of "macro" worth breaking
      out on its own (e.g. "Macro- Time Off"), rather than blending into
      general non-billable/overhead time. */
  const TIMEOFF_RX = /time\s*-?\s*off|\bpto\b|\bvacation\b|\bholiday\b/i;
  function isTimeOffProject(name) { return TIMEOFF_RX.test(String(name || '')); }

  /* ---------- leaves of absence ----------
     A leave is logged as an ordinary allocation to a special "Leaves of
     Absence" project (typically 100%), so it consumes capacity like any
     commitment: load charts show the person as unavailable, and other
     rows on them correctly flag over-allocation. These helpers recognize
     the special project and report timing so the pages can style leave
     rows distinctly and flag returns 1–2 months out. */
  function isLeaveProject(name) {
    const k = nkey(name);
    return k === 'loa' || (k.includes('leave') && k.includes('absence'));
  }
  /** Every leave row, classified against the current month:
      out (on leave now) · upcoming (starts later) · past (already back).
      monthsToReturn/monthsToStart are whole months, 0 = this month. */
  function leaveStatus() {
    const db = readDb();
    const now = currentYM();
    const diff = (a, b) => { const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number); return (ay - by) * 12 + (am - bm); };
    const out = [];
    db.allocations.forEach(a => {
      if (!isLeaveProject(a.project)) return;
      if (!inView(a.personId)) return;
      const person = db.people[a.personId] || { id: a.personId, name: a.personId };
      const start = a.start || now, end = a.end || start;
      const status = now < start ? 'upcoming' : (now > end ? 'past' : 'out');
      out.push({
        alloc: a, person, start, end, status,
        monthsToStart: status === 'upcoming' ? diff(start, now) : 0,
        monthsToReturn: status === 'past' ? 0 : Math.max(0, diff(end, now) + 1),
        returningSoon: status === 'out' && diff(end, now) <= 2,   // Jeff: heads-up 1–2 months before return
        startingSoon: status === 'upcoming' && diff(start, now) <= 2,
      });
    });
    return out.sort((a, b) => a.end.localeCompare(b.end) || a.person.name.localeCompare(b.person.name));
  }
  function macroHours(monthsList) {
    const db = readDb(); const inWin = new Set(monthsList); const per = {};
    Object.entries(db.actuals || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const pid = k.slice(0, i1), proj = k.slice(i1 + 1, i2), ym = k.slice(i2 + 1);
      if (!inWin.has(ym)) return;
      if (!inView(pid)) return;
      const rec = per[pid] || (per[pid] = { person: db.people[pid] || { id: pid, name: pid.replace(/^unmatched:/, '') }, hours: 0, total: 0, ptoHours: 0, byProj: {} });
      rec.total += h;
      const res = resolveClockify(proj);
      if (res && res.ignore) return;
      const isInternal = (res && res.internal) ? res.internal !== 'leave' : isMacroProject(proj);
      if (!isInternal) return;
      /* Time off is macro time but nobody should be flagged for taking it.
         `hours` counts WORK-type macro only (BD, internal, admin); PTO is
         tallied beside it so the detail still reconciles to the total. */
      if ((res && res.internal === 'timeoff') || isTimeOffProject(proj)) { rec.ptoHours += h; rec.byProj[proj] = (rec.byProj[proj] || 0) + h; return; }
      rec.hours += h; rec.byProj[proj] = (rec.byProj[proj] || 0) + h;
    });
    return Object.values(per).filter(r => r.hours > 0 || r.ptoHours > 0)
      .map(r => ({ ...r, pct: r.total ? r.hours / r.total : 0, ptoPct: r.total ? r.ptoHours / r.total : 0 }))
      .sort((a, b) => b.hours - a.hours);
  }

  /* ---------- saved Clockify → roster mappings (map once, keeps forever;
     lives in staff.json so the whole team shares it) ---------- */
  function getMappings() { const db = readDb(); return db.mappings || { users: {}, clockify: {} }; }
  /** Pin a roster/Clockify job title to a rate-grid family + tier. Shared via
      staff.json. Pass null titleId to unpin. */
  function setTitleMapping(title, titleId, tierId) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, clockify: {} };
    db.mappings.titles = db.mappings.titles || {};
    const k = String(title || '').trim().toLowerCase(); if (!k) return;
    if (titleId) db.mappings.titles[k] = { titleId, tierId: tierId || 'mid' };
    else delete db.mappings.titles[k];
    writeDb(db);
    // Mappings decide how a name resolves — a wrong one silently moves hours
    // and cost onto the wrong person or project, so who set it matters.
    logStaff('staff-map', { kind: 'title', key: title, to: titleId ? titleId + ' / ' + (tierId || 'mid') : null });
  }

  function setUserMapping(clockifyName, personId) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, clockify: {} };
    const was = db.mappings.users[nkey(clockifyName)] || null;
    if (personId) db.mappings.users[nkey(clockifyName)] = personId; else delete db.mappings.users[nkey(clockifyName)];
    /* BACKFILL NOW. The last import kept this login's hours aside if it
       landed on nobody (ignored or unmatched); mapping it to a person moves
       them onto that person straight away, instead of the page reading zero
       until the next pull. The import stamp moves with it, so this copy
       wins the "newer import" rule when two copies of staff.json merge. */
    let backfilled = 0;
    if (personId && personId !== '__ignore__' && db.people[personId]) {
      const k0 = nkey(clockifyName);
      Object.keys(db.actualsSkipped || {}).forEach(k => {
        const i1 = k.indexOf('|'); if (nkey(k.slice(0, i1)) !== k0) return;
        const nk2 = personId + k.slice(i1);
        db.actuals[nk2] = Math.round(((db.actuals[nk2] || 0) + db.actualsSkipped[k]) * 10) / 10;
        backfilled += db.actualsSkipped[k]; delete db.actualsSkipped[k];
      });
      if (backfilled) db.meta.clockifyImportedAt = new Date().toISOString();
    }
    writeDb(db);
    logStaff('staff-map', { kind: 'person', key: clockifyName,
      from: was && (db.people[was] || {}).name || was, to: personId && (db.people[personId] || {}).name || personId, backfilled: Math.round(backfilled * 10) / 10 });
    return { backfilled: Math.round(backfilled * 10) / 10 };
  }
  /** Clockify logins whose hours the last import left out — ignored, or
      matching no one on the roster — with their hours, latest month, and
      the roster person an ignored login looks like (an Ignore that should
      not be there). Biggest first. */
  function skippedLogins() {
    const db = readDb(); const um = (db.mappings || {}).users || {};
    const by = {};
    Object.entries(db.actualsSkipped || {}).forEach(([k, h]) => {
      const i1 = k.indexOf('|'), i2 = k.lastIndexOf('|');
      const name = k.slice(0, i1), ym = k.slice(i2 + 1), nk2 = nkey(name);
      const o = by[nk2] || (by[nk2] = { name, hours: 0, lastYm: '', byMonth: {} });
      o.hours += h; o.byMonth[ym] = (o.byMonth[ym] || 0) + h; if (ym > o.lastYm) o.lastYm = ym;
    });
    const people = Object.values(db.people || {}).filter(p => !isPlaceholderPerson(p));
    return Object.entries(by).map(([nk2, o]) => {
      const m = um[nk2];
      const reason = m === '__ignore__' ? 'ignored' : (m && db.people[m]) ? 'mapped' : 'unmatched';
      const look = people.find(p => namesMatch(p.name, o.name) || (p.email && /@/.test(o.name) && nkey(p.email) === nk2));
      return { name: o.name, reason, hours: Math.round(o.hours * 10) / 10, lastYm: o.lastYm, byMonth: o.byMonth, looksLike: look ? { id: look.id, name: look.name } : null };
    }).filter(r => r.reason !== 'mapped' && r.hours > 0).sort((a, b) => b.hours - a.hours);
  }
  /** Explicit "this Clockify user is NOT this person" — blocks the fuzzy match. */
  function setUserExclusion(clockifyName, personId, on) {
    const db = readDb(); db.mappings = db.mappings || { users: {}, clockify: {} };
    db.mappings.userX = db.mappings.userX || {};
    const k = nkey(clockifyName);
    const list = db.mappings.userX[k] || [];
    db.mappings.userX[k] = on ? [...new Set([...list, personId])] : list.filter(x => x !== personId);
    if (!db.mappings.userX[k].length) delete db.mappings.userX[k];
    writeDb(db);
    logStaff('staff-map', { kind: 'person-exclusion', key: clockifyName,
      to: ((db.people[personId] || {}).name || personId) + (on ? ' — blocked' : ' — unblocked') });
  }
  function userExcluded(clockifyName, personId) {
    const x = (readDb().mappings || {}).userX || {};
    return (x[nkey(clockifyName)] || []).includes(personId);
  }
  /** Point a Clockify project at a fee project (id), an internal line
      ('int:<kind>' or the kind), '__ignore__', or null to unpin. Hours stay
      under the Clockify name; every view re-reads the join. */
  /** Point a Clockify project at a fee project (id / key / label), an internal
      line ('int:<kind>' or the kind), '__ignore__' (hours not counted),
      '__detach__' (unmapped on purpose — no automatic match either), or
      null to drop the pin. opts.add adds a fee record beside the ones already
      pinned (several records can share one Clockify project); opts.remove
      takes one away — taking the last one away detaches. */
  function setProjectMapping(clockifyName, target, opts) {
    opts = opts || {};
    const db = readDb(); db.mappings = db.mappings || { users: {}, clockify: {} }; db.mappings.clockify = db.mappings.clockify || {};
    const k = nkey(clockifyName); if (!k) return;
    const name = String(clockifyName).trim();
    const prev = db.mappings.clockify[k];
    const prevIds = prev && prev !== '__ignore__' ? (prev.feeIds || (prev.feeId ? [prev.feeId] : [])) : [];
    let value = null, toLabel = null;
    const resolve = (target) => {
      if (typeof target === 'object') return target;
      if (String(target).startsWith('int:') && INTERNAL_LINES[String(target).slice(4)]) return { internal: String(target).slice(4) };
      if (INTERNAL_LINES[target]) return { internal: target };
      return projectRefToTarget(target);
    };
    const feeValue = (ids) => { const u = [...new Set(ids)]; return { name, feeId: u[0], feeIds: u }; };
    if (target === '__ignore__') { value = '__ignore__'; toLabel = 'ignored — hours not counted'; }
    else if (target === '__detach__') { value = { name, detached: true }; toLabel = 'unmapped — detached from every fee project'; }
    else if (target) {
      const t = resolve(target);
      if (!t) throw new Error('Pick a fee project or an internal line.');
      if (opts.remove) {
        const left = t.feeId ? prevIds.filter(id => id !== t.feeId) : [];
        if (left.length) { value = feeValue(left); toLabel = left.map(id => describeKey('fee:' + id).label).join(' + '); }
        else { value = { name, detached: true }; toLabel = 'unmapped — detached from every fee project'; }
      } else if (t.feeId) {
        const ids = opts.add ? [...prevIds, t.feeId] : [t.feeId];
        value = feeValue(ids); toLabel = ids.map(id => describeKey('fee:' + id).label).join(' + ');
      } else { value = Object.assign({ name }, t); toLabel = describeKey('int:' + t.internal).label; }
    }
    if (value) db.mappings.clockify[k] = value; else delete db.mappings.clockify[k];
    writeDb(db);
    logStaff('staff-map', { kind: 'clockify project', key: clockifyName, to: toLabel }, value && value.feeId ? value.feeId : undefined);
  }

  /* ---------- the leader's mapping verbs: flag and claim ----------
     A Clockify project points at ONE fee project, so a leader cannot move
     one that belongs to another project. They can CLAIM a Clockify project
     nothing has claimed (setProjectMapping pins it) or FLAG the rest for an
     admin. Flags live in staff.json with who and why, and surface as
     a queue at the top of the admin Mapping tab. */
  function mappingFlags() { return ((readDb().mappings || {}).flags) || {}; }
  function flagMapping(feeProjectId, note, feeName) {
    if (!feeProjectId) return null;
    const db = readDb(); db.mappings = db.mappings || { users: {}, clockify: {} };
    db.mappings.flags = db.mappings.flags || {};
    let by = '', byName = '';
    try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser(); if (u) { by = u.username || ''; byName = u.name || u.username || ''; } } catch (e) {}
    db.mappings.flags[feeProjectId] = { at: new Date().toISOString(), by, byName, note: String(note || '').trim(), feeName: feeName || '' };
    writeDb(db);
    logStaff('staff-map', { kind: 'flag', key: feeName || feeProjectId, to: String(note || '').trim() || 'mapping looks wrong' }, feeProjectId);
    return db.mappings.flags[feeProjectId];
  }
  function clearMappingFlag(feeProjectId) {
    const db = readDb(); if (!db.mappings || !db.mappings.flags || !db.mappings.flags[feeProjectId]) return false;
    const f = db.mappings.flags[feeProjectId]; delete db.mappings.flags[feeProjectId];
    writeDb(db);
    logStaff('staff-map', { kind: 'flag resolved', key: f.feeName || feeProjectId, to: null }, feeProjectId);
    return true;
  }
  /** Clockify project names (from the list given, plus every project that
      has logged hours) that resolve to nothing. Safe for a leader to take. */
  function unclaimedClockifyProjects(names) {
    const db = readDb(); const seen = new Set(); const out = [];
    const fromActuals = new Set(Object.keys(db.actuals || {}).map(k => k.split('|')[1]).filter(Boolean));
    [...(names || []), ...fromActuals].forEach(raw => {
      const k = nkey(raw); if (!k || seen.has(k)) return; seen.add(k);
      const r = resolveClockify(raw); if (r && r.via !== 'auto') return;   // a name-only guess is still up for grabs
      out.push(raw);
    });
    return out.sort((a, b) => a.localeCompare(b));
  }
  /** Take an unclaimed Clockify project for a fee project. */
  function claimClockifyForFee(clockifyName, feeProjectId) {
    const p = feeRecords().find(x => x.id === feeProjectId);
    if (!p) throw new Error('No such fee project.');
    const res = resolveClockify(clockifyName);
    if (res && res.feeId && res.feeId !== feeProjectId && res.via !== 'auto') throw new Error('That Clockify project is already claimed by another fee project (' + describeKey(res.key).label + ') — flag it for an admin instead.');
    setProjectMapping(clockifyName, feeProjectId);
    return describeKey('fee:' + feeProjectId).label;
  }

  /* ---------- CLOCKIFY STATUS EMAILS ----------
     Composed here from the same complianceRows the tab and the Excel export
     read, sent only when an admin presses the button on the Clockify
     Reporting tab and confirms the preview. Two shapes: the whole-team
     status (one email, Excel attached) and a personal nudge per person who
     is behind. Nothing here sends anything. */
  const CLOCKIFY_URL = 'https://app.clockify.me/tracker';
  const escM = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtHm = (n) => n ? (Math.round(n * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 }) : '—';
  const fmtH0 = (n) => (Math.round((n || 0) * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 });   // a nudge says "0 of 7.8", never "— of 7.8"
  // Outlook drops the wrapper font at every table boundary — state it on each cell (see store.emailFonts).
  const MAIL_FONT = 'Segoe UI,Arial,sans-serif';
  function outlookFonts(html) {
    const S2 = (typeof window !== 'undefined') && window.UFC_Store;
    if (S2 && S2.emailFonts) return S2.emailFonts(html);
    return String(html || '')
      .replace(/<(td|th|table)(\s[^>]*?)?\sstyle="(?![^"]*font-family)/gi, (m, tag, attrs) => '<' + tag + (attrs || '') + ' style="font-family:' + MAIL_FONT + ';')
      .replace(/<(td|th|table)(?=[\s>])(?![^>]*\sstyle=)([^>]*)>/gi, (m, tag, attrs) => '<' + tag + attrs + ' style="font-family:' + MAIL_FONT + '">');
  }
  function mailShell(title, paras, cta, footer) {
    const S2 = window.UFC_Store;
    paras = (paras || []).map(outlookFonts);
    if (S2 && S2.noticeHtml) return S2.noticeHtml(title, paras, cta, footer);
    return '<div><h2>' + escM(title) + '</h2>' + paras.map(p => '<p>' + p + '</p>').join('') + (cta ? '<p><a href="' + escM(cta.href) + '">' + escM(cta.label) + '</a></p>' : '') + '<p>' + escM(footer || '') + '</p></div>';
  }
  /** The notice shell at table width — the status grid has a column per month. */
  function mailShellWide(title, paras, cta, footer) {
    const S2 = window.UFC_Store;
    if (S2 && S2.noticeHtml) return S2.noticeHtml(title, paras.map(outlookFonts), cta, footer, { wide: true });
    paras = (paras || []).map(outlookFonts);
    const btn = cta ? '<p style="margin:18px 0"><a href="' + escM(cta.href) + '" style="background:#25273A;color:#fff;padding:10px 16px;text-decoration:none;font-weight:700">' + escM(cta.label) + '</a></p>' : '';
    return '<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#25273A;line-height:1.5;max-width:1040px">' +
      '<p style="font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#79828C;margin:0 0 6px">Savills PPM · Fee tool</p>' +
      '<h2 style="margin:0 0 12px;font-size:18px">' + escM(title) + '</h2>' +
      paras.map(p => '<p style="margin:0 0 10px">' + p + '</p>').join('') + btn +
      '<p style="font-size:12px;color:#79828C;margin-top:20px">' + escM(footer || 'Sent automatically by the fee tool.') + '</p></div>';
  }
  /** ctx: { lagOf(pid) → days|null, reasonFor(row) → text, nowYm, dueLbl, teamLag, toolUrl } */
  function clockifyStatusEmail(comp, ctx) {
    const c = ctx || {}; const rows = comp.rows || [], untracked = comp.untracked || [], ms = comp.months || [];
    const label = ms.length ? (ms.length === 1 ? ymLabel(ms[0]) : ymLabel(ms[0]) + ' – ' + ymLabel(ms[ms.length - 1])) : '';
    const measured = rows.filter(r => r.totCap > 0);
    const behind = measured.filter(isBehind);
    const ok = measured.filter(r => !isBehind(r)).sort((a, b) => a.person.name.localeCompare(b.person.name));
    const notMeasured = rows.filter(r => r.totCap <= 0);
    const totMissing = rows.reduce((s, r) => s + r.behindHrs, 0);
    // $ at cost rate — people without a rate are counted, not guessed
    let totCost = 0, noRate = 0, noRateHrs = 0;
    rows.forEach(r => { const d = missingCost(r); if (d == null) { if (r.behindHrs > 1) { noRate++; noRateHrs += r.behindHrs; } } else totCost += d; });
    const fmtD = (n) => '$' + Math.round(n || 0).toLocaleString();
    const fmtMo = (r) => { const m = behindMonths(r); return m >= 0.95 ? (Math.round(m * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' mo' : ''; };
    let nowH = 0, nowEff = 0; rows.forEach(r => { const x = r.byMonth[c.nowYm]; if (x && x !== 'leave' && !x.early && !x.joinMonth) { nowH += x.h; nowEff += x.capM; } });
    const nowPct = nowEff ? Math.round(nowH / nowEff * 100) : null;
    const stat = (v, lab, warn) => '<td style="padding:10px 14px;background:' + (warn ? '#FBE9EA' : '#F6F5F1') + ';border-right:4px solid #fff;vertical-align:top"><div style="font-size:22px;font-weight:800;color:' + (warn ? '#A6131A' : '#25273A') + ';line-height:1.1">' + v + '</div><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#79828C;margin-top:3px">' + lab + '</div></td>';
    const kpis = '<table style="border-collapse:collapse;width:100%;margin:4px 0 14px"><tr>' +
      stat(fmtHm(totMissing) + ' h', 'hours missing · vs each person\'s own bar', totMissing > 40) +
      stat(fmtD(totCost), 'value of missing hours · at cost rate' + (noRate ? ' · ' + noRate + ' without a rate' : ''), totCost > 0) +
      stat(behind.length + '<span style="font-size:13px;font-weight:400;color:#79828C"> of ' + rows.length + '</span>', 'people behind (&gt;1 month of their hours)', behind.length > 0) +
      stat(nowPct != null ? nowPct + '%' : '—', escM(c.dueLbl || 'logged this month to date'), nowPct != null && nowPct < 80) +
      stat(c.teamLag != null ? c.teamLag.toFixed(1) + ' d' : '—', 'avg days to log an entry', false) + '</tr></table>';
    /* The grid the tab shows: one column per month, each cell that month's %
       of the person's own bar in the tab's colours, then Behind and Months
       on target. The chase reason sits under the name on Behind rows. */
    const nCols = ms.length + 5;
    const th = (t, right, extra) => '<th style="text-align:' + (right ? 'right' : 'left') + ';padding:6px 6px;border-bottom:1px solid #D9D6CE;color:#79828C;font-weight:600;font-size:11px;white-space:nowrap;' + (extra || '') + '">' + t + '</th>';
    const cell = (x) => {
      const base = 'text-align:center;padding:5px 4px;border-bottom:1px solid #EFEDE7;font-size:11.5px;font-weight:700;white-space:nowrap;';
      if (x === 'leave') return '<td style="' + base + 'background:#efe6f7;color:#6b3fa0" title="On leave">leave</td>';
      if (!x) return '<td style="' + base + 'color:#C9C5BB">·</td>';
      if (x.joinMonth) return '<td style="' + base + 'background:#f4f2ef;color:#79828C;font-weight:400">' + (x.h ? fmtHm(x.h) + 'h' : 'joined') + '</td>';
      if (x.early) return '<td style="' + base + 'background:#f4f2ef;color:#79828C;font-weight:400">' + (x.h ? fmtHm(x.h) + 'h' : 'soon') + '</td>';
      const p = Math.round(x.pct * 100);
      const bg = p >= 100 ? '#cfe6e4' : p >= 80 ? '#eef4f4' : p > 0 ? '#fce7c2' : '#CE181E';
      return '<td style="' + base + 'background:' + bg + ';color:' + (p === 0 ? '#fff' : '#25273A') + '" title="' + fmtHm(x.h) + ' / ' + fmtHm(x.capM) + ' h">' + p + '%</td>';
    };
    const grp = (label, note, n) => '<tr><td colspan="' + nCols + '" style="padding:12px 0 4px;font-weight:800;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#25273A">' + escM(label) + ' · ' + n + ' <span style="font-weight:400;color:#79828C;text-transform:none;letter-spacing:0">— ' + escM(note) + '</span></td></tr>';
    const row = (r) => {
      const isBehind = behind.includes(r);
      const dollars = missingCost(r);
      const nameCell = '<td style="padding:6px 8px 6px 0;border-bottom:1px solid #EFEDE7;vertical-align:top;min-width:150px"><b>' + escM(r.person.name) + '</b><div style="font-size:11px;color:#79828C">' + escM(r.person.title || '') + '</div>' +
        (isBehind && c.reasonFor ? '<div style="font-size:11px;color:#4a4f5e;margin-top:3px;max-width:260px">' + escM(c.reasonFor(r)) + '</div>' : '') + '</td>';
      return '<tr>' + nameCell + ms.map(m => cell(r.byMonth[m])).join('') +
        '<td style="text-align:right;padding:5px 8px;border-bottom:1px solid #EFEDE7;white-space:nowrap;' + (isBehind ? 'color:#A6131A;font-weight:800' : '') + '">' + (r.behindHrs > 1 ? fmtHm(r.behindHrs) + 'h' : '—') + '</td>' +
        '<td style="text-align:right;padding:5px 8px;border-bottom:1px solid #EFEDE7;white-space:nowrap;' + (isBehind ? 'color:#A6131A;font-weight:800' : 'color:#79828C') + '">' + (r.behindHrs > 1 ? fmtMo(r) || '<1 mo' : '—') + '</td>' +
        '<td style="text-align:right;padding:5px 8px;border-bottom:1px solid #EFEDE7;white-space:nowrap;' + (isBehind ? 'font-weight:800' : '') + '" title="' + (dollars == null ? 'no cost rate for this title' : 'hours missing × cost rate') + '">' + (r.behindHrs > 1 ? (dollars == null ? '<span style="color:#79828C">no rate</span>' : fmtD(dollars)) : '—') + '</td>' +
        '<td style="text-align:right;padding:5px 8px;border-bottom:1px solid #EFEDE7;white-space:nowrap;' + (r.compliance < 0.5 ? 'color:#A6131A;font-weight:800' : '') + '">' + Math.round((r.compliance || 0) * 100) + '%</td>' +
        '<td style="text-align:right;padding:5px 8px;border-bottom:1px solid #EFEDE7;white-space:nowrap">' + ((c.lagOf && c.lagOf(r.person.id) != null) ? c.lagOf(r.person.id).toFixed(1) + ' d' : '—') + '</td></tr>';
    };
    let body = '';
    if (behind.length) body += grp('Behind', 'more than a month of their own hours missing', behind.length) + behind.map(row).join('');
    if (ok.length) body += grp('On target', 'nothing to do', ok.length) + ok.map(row).join('');
    if (notMeasured.length + untracked.length) body += grp('Not measured', 'on leave all window, or no hours can arrive for them', notMeasured.length + untracked.length) +
      notMeasured.map(row).join('') + untracked.map(u => '<tr><td style="padding:6px 8px 6px 0;border-bottom:1px solid #EFEDE7"><b>' + escM(u.person.name) + '</b><div style="font-size:11px;color:#79828C">' + escM(u.person.title || '') + '</div></td><td colspan="' + (nCols - 1) + '" style="padding:6px 0;border-bottom:1px solid #EFEDE7;font-size:12px;color:#79828C">' + escM(u.reason) + '</td></tr>').join('');
    const monthHead = ms.map(m => th(escM(ymLabel(m)) + (m === c.nowYm ? '<div style="font-weight:400;text-transform:none;letter-spacing:0">to date</div>' : ''), false, 'text-align:center')).join('');
    const table = '<table style="border-collapse:collapse;font-size:12px;width:100%"><tr>' + th('Person') + monthHead + th('Behind', true) + th('≈ months', true) + th('$ at cost', true) + th('Months on target', true) + th('Avg lag', true) + '</tr>' + body + '</table>' +
      '<div style="font-size:11px;color:#79828C;margin-top:8px">Each cell is that month as a % of the person\'s own bar. <span style="background:#cfe6e4;padding:1px 6px">≥100%</span> <span style="background:#eef4f4;padding:1px 6px">80–99% on target</span> <span style="background:#fce7c2;padding:1px 6px">1–79% behind</span> <span style="background:#CE181E;color:#fff;padding:1px 6px">0% nothing logged</span> <span style="background:#efe6f7;color:#6b3fa0;padding:1px 6px">leave</span> · Behind = more than one month of the person\'s own hours missing across the range · $ = hours missing × internal cost rate for the title' + (noRate ? ' (' + noRate + ' ' + (noRate === 1 ? 'person has' : 'people have') + ' no rate — ' + fmtHm(noRateHrs) + ' h unpriced)' : '') + '</div>';
    const title = 'Clockify status · ' + label;
    const subject = 'Clockify status · ' + label + ' · ' + behind.length + ' behind, ' + fmtHm(totMissing) + ' h missing' + (totCost ? ' (' + fmtD(totCost) + ' at cost)' : '');
    const html = mailShellWide(title, [
      kpis,
      'Where everyone stands on time entry for <b>' + escM(label) + '</b>, measured against each person\'s own capacity (part-timers against their percentage, the current month pro-rata, leave and start months left out). The full workbook is attached.',
      table,
      '<p style="margin:14px 0 0"><a href="' + escM(CLOCKIFY_URL) + '" style="color:#25273A;font-weight:700">Open Clockify</a>' + (c.toolUrl ? ' · <a href="' + escM(c.toolUrl) + '" style="color:#25273A;font-weight:700">Clockify Reporting in the fee tool</a>' : '') + '</p>'],
      { href: CLOCKIFY_URL, label: 'Open Clockify' },
      'Sent from the Savills Program & Project Management fee tool. Hours are as last pulled from Clockify' + (c.pulledAt ? ' on ' + escM(c.pulledAt) : '') + '.');
    const text = subject + '. ' + behind.map(r => r.person.name + ': ' + fmtHm(r.behindHrs) + ' h missing').join('; ') + '. ' + CLOCKIFY_URL;
    return { subject, html, text, counts: { people: rows.length, behind: behind.length, missing: totMissing, cost: totCost, noRate } };
  }
  /** One person's nudge. row from complianceRows; ctx: { nowYm, expect, lastEntry(row) → 'last entry dated 7/13' | '' }
      Leads with what is actually missing — whole months first — and never
      quotes a few hours of a month that has barely started. */
  function clockifyNudgeEmail(row, ctx) {
    const c = ctx || {}; const p = row.person; const first = String(p.name || '').split(' ')[0];
    /* THE GAP, anchored on the last entry. "No time entered since 8/14/2026,
       your last entry, through 10/27/2026: 51 working days, about 2.6 months
       of your usual hours." Working days are counted strictly after the
       last entry and before today; months behind is the shortfall against
       the person's own month. Someone who logged recently but runs light
       gets the hours-short form instead. */
    const today = c.today ? new Date(c.today) : new Date();
    const todayUTC = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    const fmtD = (t) => { const d = new Date(t); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + '/' + String(d.getUTCFullYear()).slice(-2); };
    const lw = c.lastWorked ? c.lastWorked(row) : (lastWorkedDays()[p.id] || null);   // 'YYYY-MM-DD', the day the work was done
    const lwUTC = (lw && /^\d{4}-\d{2}-\d{2}/.test(lw)) ? Date.UTC(+lw.slice(0, 4), +lw.slice(5, 7) - 1, +lw.slice(8, 10)) : null;
    let gapWd = 0; if (lwUTC != null) { for (let t = lwUTC + 86400000; t < todayUTC; t += 86400000) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) gapWd++; } }
    const mo = behindMonths(row); const moTxt = mo >= 0.5 ? (Math.round(mo * 10) / 10).toLocaleString(undefined, { maximumFractionDigits: 1 }) : null;
    const grace = (c.expect && c.expect.grace) || COMPLIANCE_GRACE_WORKING_DAYS;
    const asOf = c.pulledAt ? 'Our Clockify records, last pulled on <b>' + escM(c.pulledAt) + '</b>, show ' : 'Our Clockify records show ';
    /* LEAD with the whole shortfall, then every piece of evidence that
       applies, strongest first: a stretch with nothing since the last entry,
       months with nothing at all (as a dated span with working days), light
       months with their percentage, the current month so far. Someone with
       sporadic gaps and a recent entry is no longer read as a week behind. */
    const ms = Object.keys(row.byMonth || {}).sort();
    const expMs = ms.filter(m => row.byMonth[m] && row.byMonth[m] !== 'leave' && !row.byMonth[m].early && !row.byMonth[m].joinMonth);
    const past = expMs.filter(m => m !== c.nowYm);
    const zeroPast = past.filter(m => row.byMonth[m].h === 0);
    const lightPast = past.filter(m => row.byMonth[m].h > 0 && row.byMonth[m].pct < 0.8);
    const cur = row.byMonth[c.nowYm];
    const curIn = cur && cur !== 'leave' && !cur.early && !cur.joinMonth && c.expect && c.expect.elapsed >= (c.expect.grace || 0) + 5;
    const dStr = (y, m, d, withYear) => new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', withYear ? { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
    const runs = []; zeroPast.forEach(m => { const last = runs[runs.length - 1]; if (last && ymAdd(last[last.length - 1], 1) === m) last.push(m); else runs.push([m]); });
    const spanOf = (run) => {
      const [y1, m1] = run[0].split('-').map(Number), [y2, m2] = run[run.length - 1].split('-').map(Number);
      const lastDay = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
      const wd = run.reduce((t, m) => { const [y, mm] = m.split('-').map(Number); return t + workingDaysIn(y, mm); }, 0);
      return 'nothing at all from <b>' + dStr(y1, m1, 1, y1 !== y2) + ' to ' + dStr(y2, m2, lastDay, true) + '</b> (' + wd + ' working days)';
    };
    const ev = [];
    const gapForm = lwUTC != null && gapWd > grace;
    if (gapForm) ev.push('no time entered since <b>' + fmtD(lwUTC) + '</b> (<b>' + gapWd + ' working days</b> ago)');
    // an empty span that lies entirely after the last entry is already said by the gap
    runs.filter(r => !(gapForm && Date.UTC(+r[0].slice(0, 4), +r[0].slice(5, 7) - 1, 1) > lwUTC)).forEach(r => ev.push(spanOf(r)));
    if (lightPast.length) ev.push(lightPast.map(m => '<b>' + escM(ymLabel(m)) + '</b> at ' + Math.round(row.byMonth[m].pct * 100) + '%').join(', ').replace(/, ([^,]*)$/, ' and $1') + ' of your usual hours');
    if (curIn && cur.h === 0 && !(lwUTC != null && gapWd > grace)) ev.push('nothing yet for <b>' + escM(ymLabel(c.nowYm)) + '</b> (' + c.expect.elapsed + ' working days in)');
    else if (curIn && cur.h > 0 && cur.pct < 0.6) ev.push('<b>' + escM(ymLabel(c.nowYm)) + '</b> at ' + Math.round(cur.pct * 100) + '% so far');
    if (lwUTC != null && !(gapWd > grace)) ev.push('your last entry is dated <b>' + fmtD(lwUTC) + '</b>');
    const over = expMs.length ? (expMs.length === 1 ? ymLabel(expMs[0]) : ymLabel(expMs[0]) + ' to ' + ymLabel(expMs[expMs.length - 1])) : '';
    const lead = 'you <b>' + fmtH0(row.behindHrs) + ' hours</b> short of your usual time' + (over ? ' over ' + escM(over) : '') + (moTxt ? ', about <b>' + moTxt + ' months</b> behind' : '');
    const situation = asOf + lead + (ev.length ? ': ' + ev.join('; ') : '') + '.';
    /* The deadline is set on the nudge screen; it lands bold and red. The
       year's pattern (share of entries logged late, average lag) comes from
       the lateness pull through ctx.yearOf and is left out without data. */
    const due = c.deadlineLbl ? String(c.deadlineLbl) : 'end of day Friday';
    const dueShort = c.deadlineShort ? String(c.deadlineShort) : 'Friday';
    const dueHtml = '<b style="color:#CE181E">' + escM(due) + '</b>';
    const yr = c.yearOf ? (c.yearOf(p.id) || null) : null;
    const pattern = (yr && yr.latePct != null)
      ? 'Over the last ' + (yr.span || 12) + ' months, <b>' + Math.round(yr.latePct) + '%</b> of your entries went in more than a week after the work was performed' + (yr.avgLag != null ? ' (on average <b>' + (Math.round(yr.avgLag * 10) / 10) + ' days</b> after)' : '') + '.'
      : '';
    const subject = 'Clockify: please bring your time up to date by ' + dueShort;
    const html = mailShell('Please bring your Clockify time up to date', [
      'Hi ' + escM(first) + ',',
      situation,
      pattern,
      'Clockify is how we measure staffing, project health and profitability. Time that is not logged reads as work that did not happen, and as hours you were paid for that we cannot account for or accurately bill.',
      'Please bring your entries up to date by ' + dueHtml + '.',
      'If something is in the way: planned PTO, a Clockify access problem, or a client commitment that keeps you from completing your entries, coordinate with your manager before the deadline and agree on a date by which you will be current.',
      'Thank you.'].filter(Boolean),
      { href: CLOCKIFY_URL, label: 'Open Clockify' },
      'Sent from the Savills Program & Project Management fee tool. Figures are as pulled from Clockify' + (c.pulledAt ? ' on ' + c.pulledAt : '') + '; entries made since then are not reflected.');
    const strip = (h) => String(h).replace(/<[^>]+>/g, '');
    const text = subject + '. ' + strip(situation) + (pattern ? ' ' + strip(pattern) : '') + ' Please bring your entries up to date by ' + due + '. If something is in the way (planned PTO, a Clockify access problem, a client commitment), coordinate with your manager before the deadline. ' + CLOCKIFY_URL;
    return { subject, html, text };
  }

  /* ---------- MAPPING SEEDS ----------
     Mapping decisions made outside the app (a leader's pilot, a review of a
     mis-link) shipped as code and applied ONCE per shared staff.json by the
     first browser that loads them — recorded in meta.mappingSeeds — so they
     still go through the normal claim/link verbs, the change log and the Box
     merge instead of someone hand-editing the file. A seed that cannot apply
     yet (its fee project is not loaded) is left for the next load. */
  const MAPPING_SEEDS = [
    // Tonya Williams' revenue-leader pilot (Oct 2026)
    { id: '2026-10-tonya-murphy',  claim: 'Murphy Oil - Occupancy Planning', fee: 'proj_g4jcid84z' },
    { id: '2026-10-tonya-ws2025',  claim: 'Workplace Strategy (2025)',       fee: 'proj_c7fi5fyh3' },
    // Clockify "P008778 - ExxonMobil - Global Site Survey" IS Salesforce P008778,
    // the active Global Site Survey — it had been pinned to two unrelated records.
    { id: '2026-10-tonya-p008778', relink: 'P008778 - ExxonMobil - Global Site Survey', fee: ['proj_njzrnaq3j'] },   // relink = Clockify name → fee project
  ];
  function applyMappingSeeds() {
    const applied = [];
    MAPPING_SEEDS.forEach(seed => {
      const db0 = readDb(); const done = (db0.meta || {}).mappingSeeds || {};
      if (done[seed.id]) return;
      const feeIds = seed.relink ? seed.fee : [seed.fee];
      if (!feeIds.every(id => feeRecords().some(p => p.id === id))) return;    // not loaded yet — next time
      try {
        if (seed.claim) claimClockifyForFee(seed.claim, seed.fee);
        else if (seed.relink) setProjectMapping(seed.relink, pickFeeId(seed.fee));
      } catch (e) { console.warn('mapping seed not applied', seed.id, e.message); return; }
      const db = readDb(); db.meta = db.meta || {}; db.meta.mappingSeeds = Object.assign({}, db.meta.mappingSeeds, { [seed.id]: new Date().toISOString() });
      writeDb(db);
      applied.push(seed.id);
    });
    return applied;
  }

  /* ---------- THE MIGRATION to fee keys ----------
     Runs once per shared store, in the first browser that has both the
     staffing data and the fee records loaded; the result is written back
     like any edit, so every other browser receives the new shape. Every row
     keeps its old name under legacyName. */
  let _migrating = false;
  function migrateToFeeKeys(db) {
    const lm = { fee: (db.mappings || {}).fee || {}, projects: (db.mappings || {}).projects || {}, renames: (db.mappings || {}).renames || {} };
    const counts = { rows: 0, fee: 0, internal: 0, legacy: 0, clockify: 0 };
    const canon = (n) => lm.renames[nkey(n)] || n;
    (db.allocations || []).forEach(a => {
      counts.rows++;
      if (a.feeId || a.internal) return;
      const name = canon(a.project || '');
      a.legacyName = a.project || '';
      const t = resolveLegacyName(name, a.client, lm) || (name !== a.project ? resolveLegacyName(a.project, a.client, lm) : null);
      if (t && t.feeId) { a.feeId = t.feeId; counts.fee++; }
      else if (t && t.internal) { a.internal = t.internal; counts.internal++; }
      else counts.legacy++;
    });
    // Clockify → matrix pins become Clockify → fee project; matrix names that
    // carry hours (imports keyed them that way) resolve the same way, so the
    // history keeps landing until the next pull re-keys it by Clockify name.
    db.mappings = db.mappings || { users: {} }; db.mappings.clockify = db.mappings.clockify || {};
    const actualNames = new Set(Object.keys(db.actuals || {}).map(k => k.split('|')[1]));
    const casing = {}; actualNames.forEach(n => { casing[nkey(n)] = n; });
    const put = (ckName, target) => { const k = nkey(ckName); if (!k || db.mappings.clockify[k]) return; db.mappings.clockify[k] = target === '__ignore__' ? target : Object.assign({ name: casing[k] || String(ckName).trim() }, target); counts.clockify++; };
    Object.entries(lm.projects).forEach(([ck, matrix]) => {
      if (matrix === '__ignore__') { put(ck, '__ignore__'); return; }
      const t = resolveLegacyName(canon(matrix), '', lm); if (t) put(ck, t);
    });
    actualNames.forEach(n => { if (resolveClockifyFresh(n)) return; const t = resolveLegacyName(canon(n), '', lm); if (t) put(n, t); });
    // old matrix → fee pins become Clockify pins only where Clockify really
    // logs under that name; a matrix-only name is not a Clockify project
    Object.keys(lm.fee).forEach(mn => { if (!casing[nkey(mn)]) return; const t = resolveLegacyName(mn, '', lm); if (t) put(mn, t); });
    db.meta = db.meta || {}; db.meta.legacyMappings = lm; db.meta.feeKeyed = new Date().toISOString(); db.meta.feeKeyedCounts = counts;
    delete db.mappings.fee; delete db.mappings.projects; delete db.mappings.renames;
    return counts;
  }
  /** Would the resolver place this name on its own (no mapping needed)? Migration pass only. */
  function resolveClockifyFresh(ckName) {
    const raw = String(ckName || ''); const pk = projKey(raw);
    if (sfHit(raw)) return true;
    if (feeIndex().some(p => p.key && p.key === pk)) return true;
    if (internalKindFor(raw)) return true;
    return false;
  }
  function ensureModel(db) {
    if (!db || !db.meta || db.meta.feeKeyed || _migrating) return false;
    if (!(db.allocations || []).length && !Object.keys(db.actuals || {}).length) { db.meta.feeKeyed = 'fresh'; return false; }
    if (!feeIndex().length) return false;                       // fee records not loaded yet — next read
    _migrating = true;
    try {
      const counts = migrateToFeeKeys(db);
      _ckCache = null; _actIdx = null;
      writeDb(db);
      logStaff('staff-model', Object.assign({ model: 'fee-keyed' }, counts));
      return true;
    } finally { _migrating = false; }
  }

  /* ---------- CLEANUP SEEDS ----------
     Data repairs decided from a review of staff.json, shipped as code and
     applied ONCE by the first browser that loads them (recorded in
     meta.cleanupSeeds) — through the ordinary verbs, so every step lands in
     the change log and carries a tombstone that survives a merge with a
     teammate's copy. Row ids are checked; anything already gone is skipped.
     2026-10-19: the allocations deep dive. Roster twins folded together,
     three projects planned under two names folded onto the name Clockify
     uses, the Excel-import rows left under hand-entered re-plans, pursuit
     rows left behind once the work went active, zero-percent rows, and
     contract accepts that landed on top of an existing plan. */
  const CLEANUP_SEEDS = [
    Object.assign({ id: '2026-10-19-allocations' }, {
  "merges": {
    "joe-guarneri": "joe-guarnieri",
    "joseph-guarneri": "joe-guarnieri",
    "beatriz-de-paulis": "beatriz-depaulis",
    "zac-sargeant": "zac-sargent",
    "nora-hassan": "nora-hasan",
    "anthony-mallozzi": "anthony-malozzi",
    "danica-woo-newhire": "newhire-danica-woo",
    "ashlee-mejia-newhire": "newhire-ashlee-mejia"
  },
  "renames": {
    "EM NALI": "Exxon NALI",
    "Workplace Strategy (2026)": "Exxon PMO",
    "TIAA PMO": "P007733 - TIAA-PMO Capital Planning"
  },
  "deletes": {
    "al_fe5gtdb": "pursuit row left behind; the active row exists",
    "al_z18b71o": "contract accept on top of an existing hand-entered plan",
    "al_7ixucb2": "contract accept on top of an existing hand-entered plan",
    "al_ka2fysy": "Excel import row under a later hand-entered plan",
    "al_eex4lu8": "contract accept on top of an existing hand-entered plan",
    "al_9vlwuls": "Excel import row under a later hand-entered plan",
    "al_93svzl3": "pursuit row left behind; the active row exists",
    "al_5tix9cb": "contract accept on top of an existing hand-entered plan",
    "al_ztf0hpv": "contract accept on top of an existing hand-entered plan",
    "al_q4u350d": "contract accept on top of an existing hand-entered plan",
    "al_8w9m58l": "Excel import row under a later hand-entered plan",
    "al_148tbnu": "Excel import row under a later hand-entered plan",
    "al_lyj7nl9": "Excel import row under a later hand-entered plan",
    "al_qwz0fot": "contract accept on top of an existing hand-entered plan",
    "al_tn0a8mm": "Excel import row under a later hand-entered plan",
    "al_jxsp4ig": "contract accept on top of an existing hand-entered plan",
    "al_uypunkf": "Excel import row under a later hand-entered plan",
    "al_id3721m": "Excel import row under a later hand-entered plan",
    "al_lukbytw": "pursuit row left behind; the active row exists",
    "al_be3oo7y": "zero-percent row",
    "al_7wgthed": "zero-percent row",
    "al_zml7sie": "Excel import row under a later hand-entered plan",
    "al_zydj9bw": "zero-percent row",
    "al_xnkcmu9": "Excel import row under a later hand-entered plan",
    "al_a0pjj9b": "zero-percent row",
    "al_7dapwea": "pursuit row left behind; the active row exists",
    "al_0fdrefb": "contract accept on top of an existing hand-entered plan",
    "al_r1dc8aq": "Excel import row under a later hand-entered plan",
    "al_ui7np5g": "Excel import row under a later hand-entered plan",
    "al_txqnhpf": "pursuit row left behind; the active row exists",
    "al_919gh70": "pursuit row left behind; the active row exists",
    "al_abiqtkw": "Excel import row under a later hand-entered plan",
    "al_p10esre": "Excel import row under a later hand-entered plan",
    "al_zyq6pxd": "Excel import row under a later hand-entered plan",
    "al_2jtikhn": "Excel import row under a later hand-entered plan",
    "al_uxkjcgh": "Excel import row under a later hand-entered plan",
    "al_iwm91xx": "Excel import row under a later hand-entered plan",
    "al_mvbf5or": "Excel import row under a later hand-entered plan",
    "al_vsll6gz": "Excel import row under a later hand-entered plan",
    "al_03ogg6n": "Excel import row under a later hand-entered plan",
    "al_bnb8h7e": "Excel import row under a later hand-entered plan",
    "al_roygcnc": "Excel import row under a later hand-entered plan",
    "al_wbepmy3": "Excel import row under a later hand-entered plan",
    "al_onirgls": "Excel import row under a later hand-entered plan",
    "al_9leapid": "pursuit row left behind; the active row exists",
    "al_5p40mh7": "Excel import row under a later hand-entered plan",
    "al_sh76emw": "Excel import row under a later hand-entered plan",
    "al_z7otqfj": "Excel import row under a later hand-entered plan",
    "al_c64fxgp": "Excel import row under a later hand-entered plan",
    "al_y8tt3nm": "Excel import row under a later hand-entered plan",
    "al_ijxkrol": "Excel import row under a later hand-entered plan",
    "al_1ge8cte": "Excel import row under a later hand-entered plan",
    "al_ghbpkj1": "Excel import row under a later hand-entered plan",
    "al_ik5d9mu": "Excel import row under a later hand-entered plan",
    "al_jha1a7x": "Excel import row under a later hand-entered plan",
    "al_f44f067": "Excel import row under a later hand-entered plan",
    "al_0drtbue": "Excel import row under a later hand-entered plan",
    "al_0ret1ke": "Excel import row under a later hand-entered plan",
    "al_cswxvd4": "Excel import row under a later hand-entered plan",
    "al_yc7uxar": "Excel import row under a later hand-entered plan",
    "al_kqp5lpg": "Excel import row under a later hand-entered plan",
    "al_qtg49n2": "pursuit row left behind; the active row exists",
    "al_v05h4y7": "Excel import row under a later hand-entered plan",
    "al_54qogop": "Excel import row under a later hand-entered plan",
    "al_njeuh9z": "Excel import row under a later hand-entered plan",
    "al_c1j288d": "Excel import row under a later hand-entered plan",
    "al_7btvynf": "Excel import row under a later hand-entered plan",
    "al_p9w5uz3": "pursuit row left behind; the active row exists",
    "al_jzaam9g": "Excel import row under a later hand-entered plan",
    "al_482lyvw": "Excel import row under a later hand-entered plan",
    "al_9zl3jf5": "pursuit row left behind; the active row exists",
    "al_bpz7qw5": "Excel import row under a later hand-entered plan"
  },
  "endRows": {
    "al_wlfwugb": "2026-07"
  }
}),
  ];
  function applyCleanupSeed(seed) {
    const result = { merges: 0, renames: 0, deletes: 0, ended: 0 };
    Object.entries(seed.merges || {}).forEach(([from, to]) => { if (readDb().people[from] && readDb().people[to]) { if (mergePeople(from, to)) result.merges++; } else if (!readDb().people[from] && readDb().allocations.some(a => a.personId === from) && readDb().people[to]) { /* orphan id with no roster record: move its rows */ const db = readDb(); db.allocations.forEach(a => { if (a.personId === from) { a.personId = to; a.personName = db.people[to].name; } }); writeDb(db); result.merges++; } });
    // A "rename" in the fee-keyed model: rows still parked under the old
    // name move to whatever the new name resolves to (a fee project or an
    // internal line), and a Clockify project logged under the old name is
    // pinned there too. Rows the migration already placed are untouched.
    Object.entries(seed.renames || {}).forEach(([from, to]) => {
      const target = projectRefToTarget(to) || resolveLegacyName(to, '');
      const fromKey = 'legacy:' + nkey(from);
      const db = readDb(); let touched = 0;
      db.allocations.forEach(a => { if (allocKey(a) !== fromKey) return; if (target) { Object.assign(a, target); delete a.legacyName; } else a.legacyName = to; touched++; });
      if (touched) { writeDb(db); result.renames++; }
      const logged = Object.keys(readDb().actuals).some(k => nkey(k.split('|')[1]) === nkey(from));
      if (logged && target && !resolveClockify(from)) { setProjectMapping(from, target); result.renames++; }
    });
    Object.keys(seed.deletes || {}).forEach(id => { if (storedAlloc(id)) { deleteAllocation(id); result.deletes++; } });
    Object.entries(seed.endRows || {}).forEach(([id, end]) => { const a = storedAlloc(id); if (a && a.end !== end) { const row = Object.assign({}, a, { end }); saveAllocation(row); result.ended++; } });
    return result;
  }
  function applyCleanupSeeds() {
    const applied = [];
    CLEANUP_SEEDS.forEach(seed => {
      const done = (readDb().meta || {}).cleanupSeeds || {};
      if (done[seed.id]) return;
      let result;
      // a one-time data repair, not a person's edit: the leader write guard does not apply
      const g = _writeGuard; _writeGuard = null;
      try { result = applyCleanupSeed(seed); } catch (e) { console.warn('cleanup seed failed', seed.id, e); return; } finally { _writeGuard = g; }
      const db = readDb(); db.meta = db.meta || {}; db.meta.cleanupSeeds = Object.assign({}, db.meta.cleanupSeeds, { [seed.id]: Object.assign({ at: new Date().toISOString() }, result) });
      writeDb(db);
      logStaff('staff-cleanup', Object.assign({ seed: seed.id }, result));
      applied.push(Object.assign({ id: seed.id }, result));
    });
    return applied;
  }

  /** Persistent contract-name → roster-person link, shared via staff.json.
      Covers nicknames and spelling drift ("Anastasia Long" ↔ "Tasia Long"):
      once a leader maps a contract name onto an existing person, every
      future contract using that name resolves to them automatically. */
  function setPersonAlias(contractName, personId) {
    const k = nkey(cleanName(contractName)); if (!k || !personId) return;
    const db = readDb(); db.mappings = db.mappings || { users: {}, clockify: {} };
    db.mappings.personAliases = db.mappings.personAliases || {};
    db.mappings.personAliases[k] = personId;
    writeDb(db);
    logStaff('staff-map', { kind: 'contract-name alias', key: contractName,
      to: (db.people[personId] || {}).name || personId });
  }
  function personForContractName(name) {
    const db = readDb();
    const aliasId = ((db.mappings || {}).personAliases || {})[nkey(canonicalName(name))];
    if (aliasId && db.people[aliasId]) return db.people[aliasId];
    return Object.values(db.people).find(pp => namesMatch(pp.name, name)) || null;
  }

  function excelSerialToYm(n) { const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
  function anyToYm(v) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    if (/^\d{4,6}(\.\d+)?$/.test(s)) { const n = +s; if (n > 20000 && n < 80000) return excelSerialToYm(n); }  // Excel serial
    return toYm(s, null);
  }
  const MATRIX_HEADS = {
    proj: ['projectname', 'project'], status: ['status'], type: ['type'],
    client: ['clientname', 'client'], person: ['personallocated', 'person', 'name', 'resource'],
    start: ['allocationstartdate', 'startdate', 'start'], end: ['allocationenddate', 'enddate', 'end'],
    pct: ['allocation', 'allocationpct', 'pct', 'percent'], note: ['comments', 'comment', 'notes', 'note'],
  };
  function mapMatrixHeader(cells) {
    const norm = cells.map(h => String(h || '').toLowerCase().replace(/[^a-z0-9]/g, ''));
    const col = {};
    Object.keys(MATRIX_HEADS).forEach(k => {
      for (const cand of MATRIX_HEADS[k]) { const i = norm.findIndex(h => h === cand || (cand.length > 4 && h.startsWith(cand))); if (i >= 0) { col[k] = i; return; } }
      const i2 = norm.findIndex(h => MATRIX_HEADS[k].some(c => h.includes(c)));
      if (i2 >= 0) col[k] = i2;
    });
    return (col.proj != null && col.person != null && col.pct != null) ? col : null;
  }
  function matrixRowsFromGrid(grid) {
    // find the header row (first row that maps), then read the rest
    for (let h = 0; h < Math.min(grid.length, 8); h++) {
      const col = mapMatrixHeader(grid[h]);
      if (!col) continue;
      const rows = [];
      for (let i = h + 1; i < grid.length; i++) {
        const r = grid[i];
        const proj = (r[col.proj] || '').toString().trim();
        const person = (r[col.person] || '').toString().trim();
        if (!proj || !person) continue;
        rows.push({
          proj, person,
          status: col.status != null ? String(r[col.status] || '').trim() : '',
          type: col.type != null ? String(r[col.type] || '').trim() : '',
          client: col.client != null ? String(r[col.client] || '').trim() : '',
          start: col.start != null ? anyToYm(r[col.start]) : null,
          end: col.end != null ? anyToYm(r[col.end]) : null,
          pct: col.pct != null ? (parseFloat(String(r[col.pct]).replace('%', '')) || 0) : 0,
          note: col.note != null ? String(r[col.note] || '').trim() : '',
        });
      }
      return rows;
    }
    return null;
  }
  /** Parse an uploaded staffing-matrix file (.xlsx Data tab, or CSV export).
      Returns { rows } or { error }. */
  async function parseMatrixFile(file) {
    try {
      if (/\.xlsx?$/i.test(file.name)) {
        const grid = await xlsxSheetGrid(await file.arrayBuffer(), 'data');
        if (!grid) return { error: 'Could not find a "Data" tab (or any sheet with Project / Person / Allocation % columns).' };
        const rows = matrixRowsFromGrid(grid);
        return rows && rows.length ? { rows } : { error: 'No allocation rows found — expected columns like Project Name, Person Allocated, Allocation %.' };
      }
      const parsed = parseCsv(String(await file.text()));
      if (!parsed.length) return { error: 'Empty file.' };
      const grid = [Object.keys(parsed[0])].concat(parsed.map(o => Object.values(o)));
      const rows = matrixRowsFromGrid(grid);
      return rows && rows.length ? { rows } : { error: 'Could not map the CSV columns — expected Project Name, Person Allocated, Allocation %…' };
    } catch (e) { return { error: 'Parse failed: ' + (e && e.message || e) }; }
  }
  /** Minimal XLSX reader: unzips in-browser (DecompressionStream) and returns the
      named sheet (fallback: first sheet that maps) as a 2-D grid of strings. */
  async function xlsxSheetGrid(buf, wantName) {
    const bytes = new Uint8Array(buf);
    const u16 = (o) => bytes[o] | (bytes[o + 1] << 8);
    const u32 = (o) => (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
    let e = -1; for (let i = bytes.length - 22; i >= 0; i--) { if (u32(i) === 0x06054b50) { e = i; break; } }
    if (e < 0) return null;
    let p = u32(e + 16); const cc = u16(e + 10); const files = {};
    for (let i = 0; i < cc; i++) {
      if (u32(p) !== 0x02014b50) break;
      const comp = u16(p + 10), cs = u32(p + 20), nl = u16(p + 28), el = u16(p + 30), cl = u16(p + 32), lho = u32(p + 42);
      files[new TextDecoder().decode(bytes.slice(p + 46, p + 46 + nl))] = { comp, cs, lho };
      p += 46 + nl + el + cl;
    }
    async function ex(n) {
      const f = files[n]; if (!f) return null;
      const lh = f.lho, nl = u16(lh + 26), el = u16(lh + 28), st = lh + 30 + nl + el, d = bytes.slice(st, st + f.cs);
      if (f.comp === 0) return new TextDecoder().decode(d);
      const stream = new Response(d).body.pipeThrough(new DecompressionStream('deflate-raw'));
      return new TextDecoder().decode(new Uint8Array(await new Response(stream).arrayBuffer()));
    }
    const unesc = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    const wb = await ex('xl/workbook.xml'); if (!wb) return null;
    const rels = await ex('xl/_rels/workbook.xml.rels') || '';
    const relMap = {}; [...rels.matchAll(/Id="([^"]*)"[^>]*Target="([^"]*)"/g)].forEach(m => relMap[m[1]] = m[2].replace(/^\//, ''));
    const sheets = [...wb.matchAll(/<sheet [^>]*name="([^"]*)"[^>]*r:id="([^"]*)"/g)].map(m => ({ name: unesc(m[1]), path: 'xl/' + (relMap[m[2]] || '').replace(/^xl\//, '') }));
    const ssXml = await ex('xl/sharedStrings.xml') || '';
    const ss = []; for (const m of ssXml.matchAll(/<si>([\s\S]*?)<\/si>/g)) ss.push(unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join('')));
    async function grid(sheetPath) {
      const xml = await ex(sheetPath); if (!xml) return null;
      const colN = (c) => { let n = 0; for (const ch of c) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
      const out = [];
      for (const rm of xml.matchAll(/<row r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
        const row = [];
        for (const cm of rm[2].matchAll(/<c r="([A-Z]+)\d+"(?:[^>]*t="([^"]*)")?[^>]*>(?:<is><t[^>]*>([\s\S]*?)<\/t><\/is>|<v>([\s\S]*?)<\/v>)?/g)) {
          let v = cm[3] != null ? unesc(cm[3]) : cm[4];
          if (cm[2] === 's' && v != null) v = ss[+v];
          row[colN(cm[1])] = v == null ? '' : v;
        }
        out.push(row);
      }
      return out;
    }
    const want = sheets.find(s => s.name.toLowerCase().trim() === String(wantName).toLowerCase());
    if (want) { const g = await grid(want.path); if (g && matrixRowsFromGrid(g)) return g; }
    for (const s of sheets) { const g = await grid(s.path); if (g && matrixRowsFromGrid(g)) return g; }
    return null;
  }
  /** Replace the allocation matrix with freshly-parsed rows. Keeps actuals and
      per-person capacity/title edits; stamps the source for the meta line. */
  function importMatrix(rows, sourceName) {
    const db = readDb();
    const keepActuals = db.actuals || {};
    const keep = {}; Object.values(db.people).forEach(p => { keep[p.id] = { capacityPct: p.capacityPct, title: p.title, homeTeam: p.homeTeam, nonBillable: p.nonBillable, serviceLine: p.serviceLine }; });
    const fresh = defaultDb();
    fresh.actuals = keepActuals; fresh.meta = db.meta || fresh.meta;
    /* A person's id is a slug of their name, so a sheet that spells a name
       differently used to mint a second person: the old id's capacity, title
       and actuals orphaned. Resolve against the roster we already have first
       (namesMatch handles initials, order and diacritics); slug only for a
       genuinely new name. Rows with no start month are skipped and counted. */
    const roster = Object.values(db.people || {});
    let skipped = 0;
    rows.forEach(r => {
      if (!r.start || !/^\d{4}-\d{2}$/.test(String(r.start))) { skipped++; return; }
      const known = roster.find(p => namesMatch(p.name, r.person));
      const shown = flipComma(canonicalName(r.person));
      const pid = known ? known.id : slug(shown + (isNewHireName(r.person) ? ' newhire' : ''));
      if (!fresh.people[pid]) fresh.people[pid] = { id: pid, name: known ? known.name : shown, isNewHire: isNewHireName(r.person), title: '', homeTeam: '', capacityPct: 100, active: true };
      if (keep[pid]) Object.assign(fresh.people[pid], keep[pid]);
      const row = { id: 'al_' + Math.random().toString(36).slice(2, 9), personId: pid, project: r.proj, client: r.client, status: r.status || 'Active', type: r.type || 'Awarded', start: r.start, end: r.end || '', pct: clampFor(r.pct, fresh.people[pid]), note: r.note || '' };
      const t = resolveLegacyName(r.proj, r.client); if (t) Object.assign(row, t); else row.legacyName = r.proj;
      fresh.allocations.push(row);
    });
    fresh.mappings = db.mappings || fresh.mappings; fresh.meta.feeKeyed = (db.meta && db.meta.feeKeyed) || new Date().toISOString();
    fresh.meta.matrixImportedAt = new Date().toISOString();
    fresh.meta.matrixSource = sourceName || 'upload';
    const before = { people: Object.keys(db.people || {}).length, allocations: (db.allocations || []).length };
    writeDb(fresh);
    logStaff('staff-import', { source: sourceName || 'upload',
      people: Object.keys(fresh.people).length, allocations: fresh.allocations.length,
      replacedPeople: before.people, replacedAllocations: before.allocations, skipped: skipped || undefined });
    return { people: Object.keys(fresh.people).length, allocations: fresh.allocations.length, skipped };
  }

  /* ---------- the Excel round trip (staffing-roundtrip.js builds the plan) ----------
     Applied in ONE write, ONE trail entry: a sweep of 300 rows is one event
     ("Allocations round trip · 12 added, 40 changed, 3 removed"), with the
     rows listed in its meta, not 300 anonymous saves. */
  function applyRoundTrip(plan) {
    const db = readDb(); const now = new Date().toISOString();
    let by = ''; try { const u = window.UFC_Store && window.UFC_Store.getCurrentUser(); if (u && u.username) by = u.username; } catch (e) {}
    db.deleted = db.deleted || {}; db.mappings = db.mappings || { users: {}, clockify: {} };
    const byId = {}; db.allocations.forEach(a => { byId[a.id] = a; });
    const ensurePerson = (a, title) => {
      if (!a.personId) return;
      if (!db.people[a.personId]) db.people[a.personId] = { id: a.personId, name: a.personName || a.personId, isNewHire: isNewHireName(a.personName), isPool: /\bpool/i.test(a.personName || ''), title: title || '', homeTeam: '', capacityPct: 100, active: true, updatedAt: now };
      else if (title && !(db.people[a.personId].title || '').trim()) { db.people[a.personId].title = title; db.people[a.personId].updatedAt = now; }
    };
    const rows = [];
    (plan.removes || []).forEach(r => {
      const a = byId[r.id]; if (!a) return;
      db.allocations = db.allocations.filter(x => x.id !== r.id); db.deleted[r.id] = now;
      rows.push('− ' + ((db.people[a.personId] || {}).name || a.personName || a.personId) + ' · ' + (a.project || ''));
    });
    const applyRef = (a) => { if (a.project && !a.feeId && !a.internal) { const t = projectRefToTarget(a.project); if (t) { Object.assign(a, t); delete a.legacyName; } else a.legacyName = a.project; } };
    (plan.updates || []).forEach(u => {
      const a = byId[u.id]; if (!a) return;
      if (u.next.project != null) { delete a.feeId; delete a.internal; }
      Object.assign(a, u.next); applyRef(a); a.updatedAt = now; if (by) a.updatedBy = by;
      ensurePerson(a, u.title);
      a.pct = clampFor(a.pct, db.people[a.personId]);
      rows.push('~ ' + (u.person || '') + ' · ' + (a.project || '') + ': ' + (u.summary || ''));
    });
    (plan.adds || []).forEach(r => {
      const a = Object.assign({ id: 'al_' + Math.random().toString(36).slice(2, 9) }, r.next, { updatedAt: now });
      if (by) a.updatedBy = by;
      applyRef(a);
      ensurePerson(a, r.title);
      a.pct = clampFor(a.pct, db.people[a.personId]);
      db.allocations.push(a);
      // Contract name ≠ roster name (nickname, spelling drift)? Remember it, as the bridge does.
      if (a.contractResource && a.personName && !namesMatch(a.personName, a.contractResource)) {
        db.mappings.personAliases = db.mappings.personAliases || {};
        db.mappings.personAliases[nkey(cleanName(a.contractResource))] = a.personId;
      }
      rows.push('+ ' + (a.personName || a.personId) + ' · ' + (a.project || '') + ' · ' + a.start + (a.end ? '–' + a.end : '') + ' · ' + a.pct + '%');
    });
    db.meta = db.meta || {}; db.meta.roundTripAt = now;
    writeDb(db);
    const out = { added: (plan.adds || []).length, changed: (plan.updates || []).length, removed: (plan.removes || []).length };
    logStaff('staff-roundtrip', Object.assign({}, out, { unchanged: plan.unchanged || 0, skipped: plan.skipped || 0, errors: (plan.errors || []).length, rows: rows.slice(0, 60) }));
    return out;
  }

  // ---------- export ----------

  window.UFC_Staff = {
    MON, DEFAULT_MONTH_HOURS,
    // month utils
    ymLabel, ymAdd, monthsBetween, currentYM,
    // store
    feeParentId, coChildren, rollKey, coStem, savillsRevenue, revenueUniverse,
    readDb, resetAll, attachRemote, hydrateFromRemote, adoptRemote, hasUnpushedEdits, markPushed, currentRev, pushNow,
    mergeStaffDb, mergeFromRemote,
    parseMatrixFile, importMatrix, applyRoundTrip,
    // roster
    listPeople, getPerson, savePerson, monthHours, setMonthHours, capacityHours,
    // practice group
    DEFAULT_GROUP, groupList, personGroup, setPersonGroup, setViewGroup, viewGroup, inView,
    setWriteGuard, leaderMayWrite, setViewTeam, viewTeam, setViewClockifyTeam, viewClockifyTeam, setViewProjects, viewProjects, orgDb, orgAt, setOrg, orgPerson, orgSelf, orgTeam, orgRaw, orgEdits, setOrgEdit, addOrgPerson, orgManagers, orgMatch, teamPeople, teamScope, teamProjects,
    // allocations
    listAllocations, saveAllocation, deleteAllocation, personIdForName,
    distinctProjects, distinctClients, allocationWindow,
    // engine
    personLoad, allocActiveIn, bandwidthGrid, projectRollup, matchFeeProject, matchFeeProjects, listFeeProjects,
    expectedHours, actualHours, varianceMatrix, hasActuals, actualsMeta, contractPlan, feeProjectPlan, feeProjectActuals,
    // the fee-keyed model
    INTERNAL_LINES, INTERNAL_ORDER, allocKey, keyParts, describeKey, keyForRef, labelIndex, planProjects, projectRefToTarget, resolveClockify, actualsIndex, clockifyNamesFor, unmappedClockify, clockifyProjectRows, legacyProjects, retargetLegacy, placeName, splitShares, sfHit, resolveLegacyName, pickFeeId, migrateToFeeKeys, ensureModel,
    mappingFlags, flagMapping, clearMappingFlag, unclaimedClockifyProjects, claimClockifyForFee, applyMappingSeeds, MAPPING_SEEDS, mergePeople, surnameSimilarity, applyCleanupSeed, applyCleanupSeeds, CLEANUP_SEEDS,
    unassignedRoles, contractStaffingGaps, dismissGap, restoreGap, dismissedGaps, gapKey, duplicateAllocations, awardMismatches, markAwarded, loggingWithoutAllocation, comingAvailable, substantialMacroTime, setPersonEmployment, personEmploymentType, setPersonLeft, setPersonJoined, setPersonPlaceholder, isPlaceholderPerson, isGroupPerson, maxPctFor, GROUP_MAX_PCT, likelyDuplicates, mergeDuplicate, addPersonFromClockify, hasLeftBy, complianceRows, complianceNote, lastTimeEntered, currentMonthExpectation, lastWorkedDays, COMPLIANCE_GRACE_WORKING_DAYS,
    allocationsForFeeProject, shiftAllocationsForFeeProject, pendingContractShifts,
    // clockify
    analyzeClockify, commitClockify, clearActuals,
    getMappings, setUserMapping, setProjectMapping, setTitleMapping, setPersonAlias, personForContractName, tokenScore,
    clockifyDropAt, markClockifyDrop, resetClockifyDrop,
    titleFamily, costRateForTitle, personCostRate, contractRates, personContractRate, behindMonths, isBehind, missingCost, projectLabel, projectLabelText, allocContractDrift, macroHours, isMacroProject, isTimeOffProject, isLeaveProject, leaveStatus, profitability,
    setLateness, getLateness, setUserExclusion, userExcluded, skippedLogins, applyClockifyTitles, personEmail, setPersonEmail,
    parseCsvRows: parseCsv,
    // helpers
    namesMatch, cleanName, isNewHireName, allocEnd, clampPct,
    clockifyStatusEmail, clockifyNudgeEmail, CLOCKIFY_URL,
  };
})();
