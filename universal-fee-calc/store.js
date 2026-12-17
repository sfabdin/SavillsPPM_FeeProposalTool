/* ============================================================
   SAVILLS PPM · FEE & REVENUE SYSTEM · localStorage data store
   Schema-versioned project records.
   ============================================================ */
(function () {
  'use strict';
  const KEY = 'savills-ppm-fee-db:v1';
  const STUDIO_KEY = 'savills-ppm-studio-db:v1';   // studio.json (retired Revenue Studio baselines) — SEPARATE store/file
  const REVENUE_KEY = 'savills-ppm-revenue-db:v1'; // Revenue Reconciliation — SEPARATE store/file (revenue.json in Box)
  const SCHEMA = 2;

  const STATUSES = ['draft','submitted','negotiation','won','lost','active','closed','hold'];
  /* Status sets, named once. BOOKED = the fee is contracted and counts as
     revenue; CO_ELIGIBLE = a change order can be raised against it;
     ENDED = no further work or billing is expected. */
  const BOOKED_STATUSES = new Set(['won', 'active', 'closed']);
  const CO_ELIGIBLE_STATUSES = new Set(['won', 'active']);
  const ENDED_STATUSES = new Set(['lost', 'closed']);
  /* Hours in a month. PRICING is what a fee is priced on (a 2,080-hour year
     ÷ 12); CAPACITY is what a person can log (staff.js), per SA. They differ
     on purpose — do not "fix" one to match the other. */
  const PRICING_HOURS_PER_MONTH = 173.33;
  const CAPACITY_HOURS_PER_MONTH = 172;
  /* The assumptions block every record carries, with the values a blank
     record starts from. Importers and the calculator pass their own
     overrides (e.g. a seeded 3% escalation) on top of this shape. */
  function defaultAssumptions(over) {
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    return Object.assign({
      hrsPerMo: PRICING_HOURS_PER_MONTH, escalation: 0, industryAdj: 0, discount: 0, rateLock: false,
      feeBasis: 'fixed', nteCeiling: 0, billingMode: 'phase',
      feeShare: { enabled: false, pct: 10, mode: 'offtop' },
      catalogBaseYear: (catalog && catalog.baseYear) || new Date().getFullYear(),
    }, over || {});
  }
  const STATUS_LABELS = {
    draft: 'Draft',
    submitted: 'Submitted',
    negotiation: 'In negotiation',
    won: 'Won',
    lost: 'Lost',
    active: 'Active',
    closed: 'Closed out',
    hold: 'On hold',
  };

  /* Why a proposal was lost — captured on the record when status = 'lost',
     so win/loss analytics can answer "why do we lose?". */
  const BASE_LOST_REASONS = ['Too expensive', 'Relationship', 'Incumbent', 'Scope', 'Procurement', 'Client cancelled', 'Internal / no-bid', 'No decision', 'Other'];

  /* Standard proposal assumptions / exclusions — the conditions a fee is
     priced under. Captured as a checklist on the record so two proposals are
     actually comparable (a $5M with decommissioning ≠ a $5M without). Users
     pick from this library and may add custom lines. */
  const ASSUMPTION_LIBRARY = [
    'Client provides movers',
    'Night / weekend work',
    'Standard business hours only',
    'No swing space required',
    'Single occupancy / phased move',
    'Furniture reused (no new FF&E)',
    'FF&E procurement included',
    'No IT disconnect / reconnect',
    'Client-managed IT/AV',
    'No decommissioning',
    'Decommissioning included',
    'Vendor-managed logistics',
    'Client provides building / security access',
    'Client supplies inventory & data',
    'No change management',
    'Permitting by others',
    'Single phase / single building',
  ];

  /* Revenue-projection probability rating (the 1–7 scale used today).
     Coexists with the lifecycle status above; `weight` is the probability
     used for any weighted view. 1 = booked, 7 = dead. */
  const RATINGS = [
    { n: 1, label: 'Booked',        short: 'Booked',   weight: 1.00, booked: true },
    { n: 2, label: '90% and up',    short: '90%+',     weight: 0.95 },
    { n: 3, label: '75–89%',        short: '75–89%',   weight: 0.82 },
    { n: 4, label: '50–74%',        short: '50–74%',   weight: 0.62 },
    { n: 5, label: '25–49%',        short: '25–49%',   weight: 0.37 },
    { n: 6, label: 'Less than 25%', short: '<25%',     weight: 0.15 },
    { n: 7, label: 'Dead Pursuit',  short: 'Dead',     weight: 0.00, dead: true },
  ];
  /* Default rating when a project hasn't been rated explicitly — derived
     from its lifecycle status so existing records still sort sensibly. */
  const STATUS_DEFAULT_RATING = {
    active: 1, won: 2, closed: 1,
    negotiation: 4, submitted: 4, draft: 5,
    hold: 6, lost: 7,
  };
  function ratingFor(p) {
    // Coerce: the Bulk Editor used to store the rating as a string, and a
    // string never matches the strict compare in ratingMeta — the project
    // read as Dead Pursuit. Records already written that way heal here.
    const r = resolveRating(p && p.project && p.project.rating);
    if (r) return r;
    return STATUS_DEFAULT_RATING[(p && p.project && p.project.status) || 'draft'] || 5;
  }
  function ratingMeta(n) { return RATINGS.find(r => r.n === n) || RATINGS[RATINGS.length - 1]; }
  /* DEAD PURSUITS. Rated 7 (Dead Pursuit, 0%) or status lost: the record
     stays in the book — the Projects Index, Proposal Analytics and the
     calculator still show what was priced, for history and win/loss — but it
     bills NOTHING. Every revenue view reads revenueSeries(), not
     billingSeries(), so a dead pursuit is zero in Revenue Projections, the
     confirmed book, Executive Reporting, Revenue Reconciliation, the staffing
     revenue bridge and every export. Lost wins over a stale rating; 7 wins
     over a live status. */
  function isDeadPursuit(p) {
    const pj = (p && p.project) || {};
    return pj.status === 'lost' || ratingFor(p) === 7;
  }
  /** billingSeries() for revenue reporting: empty for a dead pursuit. */
  function revenueSeries(p, catalog) { return isDeadPursuit(p) ? [] : billingSeries(p, catalog); }
  /** 1–7 from a number, numeric text, or a rating label/short label; null if none match. */
  function resolveRating(raw) {
    if (raw == null || raw === '') return null;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= 7) return n;
    const key = String(raw).trim().toLowerCase().replace(/[-–—]/g, '–');
    const hit = RATINGS.find(r => r.label.toLowerCase() === key || r.short.toLowerCase() === key
      || key === 'r' + r.n || key === 'rating ' + r.n);
    return hit ? hit.n : null;
  }

  /* ------------------------------------------------------------
     PLACEHOLDER — "this revenue is a guess, not a contract"
     ------------------------------------------------------------
     A rating tells you how likely we are to WIN the work. It says
     nothing about whether the dollar figure was priced or invented.
     Those come apart on big unsigned pursuits: a rating-4 line can
     carry a round $127k/month that somebody typed to hold the space,
     and on the projection it looks exactly like contracted revenue.

     This flag is the difference, set by a human on the record. It
     changes no math anywhere — a placeholder still forecasts at its
     rating weight, because excluding it would understate the pipeline
     just as badly as dressing it up overstates it. It only makes the
     number say what it is.

     Booked work cannot be a placeholder: if it is signed, the dollars
     are contractual, and leaving a stale flag on it would be the very
     misread this exists to prevent. isPlaceholder() enforces that, so
     no caller has to remember.                                     */
  function isPlaceholder(p) {
    const pj = (p && p.project) || {};
    if (!pj.placeholder) return false;
    return !ratingMeta(ratingFor(p)).booked;
  }

  /* Controlled service-line list — the service area a group's fees roll up to.
     Each group in a project carries a serviceLine; roles inherit their group's.
     Drives the by-service-line projection roll-up. */
  const SERVICE_LINES = [
    'Program & Project Management',
    'Change Management',
    'Workplace',
    'Relocation',
    'Other Savills Group',
  ];
  /* Best-effort map from a free-text group name to a controlled service line. */
  function inferServiceLine(name) {
    const s = (name || '').toLowerCase();
    if (/change|comm|engagement/.test(s)) return 'Change Management';
    if (/workplace|fit.?out|design|occupanc/.test(s)) return 'Workplace';
    if (/reloc|move|logist|field/.test(s)) return 'Relocation';
    if (/program|project|\bpm\b|\bppm\b|core|leadership|management|cost|report|data|analy/.test(s)) return 'Program & Project Management';
    return 'Other Savills Group';
  }
  /** Service lines a group's fees roll up to (array). Explicit group.serviceLines
      if set, else a single inferred line from the name. */
  function serviceLinesOfGroup(group) {
    if (!group) return ['Other Savills Group'];
    const arr = group.serviceLines;
    if (Array.isArray(arr) && arr.length) return arr.filter(s => SERVICE_LINES.includes(s));
    if (group.serviceLine && SERVICE_LINES.includes(group.serviceLine)) return [group.serviceLine];
    return [inferServiceLine(group.name)];
  }
  /** Back-compat single-value accessor (first tagged line). */
  function serviceLineOfGroup(group) { return serviceLinesOfGroup(group)[0] || 'Other Savills Group'; }
  /** Distinct service lines present in a project. */
  function projectServiceLines(p) {
    const set = new Set();
    (p.groups || []).forEach(g => serviceLinesOfGroup(g).forEach(s => set.add(s)));
    return [...set];
  }
  const BASE_INDUSTRIES = [
    'Financial Services',
    'Law',
    'TAMI',
    'Retail',
    'Data Center',
    'Energy',
    'Life Sciences',
    'Healthcare',
    'Industrial',
    'Defense / Aerospace',
    'Public Sector',
    'Education',
    'Hospitality',
    'Other',
  ];

  /* Project Type — the service line / engagement type, distinct from the client's
     Industry. Each type has a bucket of representative sub-services shown once the
     type is selected. Drawn from the Savills PPM service taxonomy. */
  const BASE_PROJECT_TYPES = [
    { name: 'Relocation & Migration', subs: ['Corporate relocations', 'Restacks', 'Occupancy changes', 'Employee moves', 'Headquarters transitions'] },
    { name: 'Workplace Transformation', subs: ['Change management', 'Workplace strategy', 'Hybrid work initiatives', 'Employee engagement and readiness programs', 'Organizational transformation'] },
    { name: 'Capital Projects & Construction', subs: ['Tenant fit-outs', 'Renovations', 'New office development', 'Construction oversight', "Owner's representation"] },
    { name: 'Program & Portfolio Management', subs: ['PMO services', 'Multi-project governance', 'Portfolio planning', 'Executive reporting', 'Enterprise-wide initiatives'] },
    { name: 'Furniture, Equipment & Procurement', subs: ['FF&E management', 'Procurement support', 'Medical equipment projects', 'Vendor sourcing and selection', 'Asset deployment'] },
    { name: 'Real Estate Strategy & Advisory', subs: ['Site selection', 'Due diligence', 'Portfolio optimization', 'Occupancy planning', 'Strategic real estate consulting'] },
    { name: 'Operational Transition & Decommissioning', subs: ['Facility closures', 'Space decommissioning', 'Asset disposition', 'Business continuity planning', 'Transition management'] },
    { name: 'Technology & Infrastructure Deployment', subs: ['Technology relocations', 'Broadcast projects', 'Infrastructure migrations', 'Workplace technology implementations'] },
    { name: 'Specialized Consulting & Advisory', subs: ['Process improvement', 'Organizational assessments', 'Strategic planning', 'Custom client advisory engagements', 'Business case development'] },
    { name: 'Development Management', subs: ['New development', 'Core & shell', "Owner's representation"] },
    { name: 'Cost Management', subs: ['Estimating', 'Cost planning & control', 'Change order management', 'Value engineering', 'Contingency management'] },
  ];
  /* ===== Vocabulary =====
     The built-in lists above are the floor, not the ceiling: a superuser can
     extend them (today from the Bulk Editor's Lists sheet) and the additions
     live on the shared db, so every dropdown in every browser picks them up
     through the normal sync. Exposed as GETTERS on the public object, so the
     ~30 call sites that read STORE.INDUSTRIES keep working unchanged. */
  function readVocab() {
    const v = (readDb() || {}).vocab || {};
    return { industries: v.industries || [], projectTypes: v.projectTypes || [], lossReasons: v.lossReasons || [], leaders: v.leaders || [],
             admins: v.admins || [], toolAdmins: v.toolAdmins || [], notifyMarketing: v.notifyMarketing || [], reportYears: v.reportYears || null, cleanups: v.cleanups || {} };
  }
  /* ---- One-time data cleanups ----
     Run in a leadership admin's browser after the book has been pulled from
     Box; each is keyed in vocab.cleanups (synced), so it runs once for the
     whole team and is logged as its own Change Log entry. */
  const CLEANUPS = {
    /* The July small-works import seeded every pass-through line with a
       hidden month split in its anticipated billing month. Leaders since
       moved timelines and re-costed lines; the pricing already follows the
       edit (passThroughMonths), this rewrites the stored split to match so
       the "imported into Aug-26" notes and red totals go away. */
    'pt-splits-2026-09': (db) => {
      const out = []; let lines = 0;
      Object.values(db.projects || {}).forEach(p => {
        if (!p || p._deleted || !ptActive(p)) return;
        const months = enumerateMonths(p.timeline);
        let touched = 0;
        (p.passthrough.lines || []).forEach(l => {
          if (!ptLineActive(l) || !l.monthly || !Object.keys(l.monthly).length || !months.length) return;
          const d = ptLineDistribution(l, months);
          if (d.source === 'split' && !d.scaled && !d.droppedMonths.length) return;   // already exact
          const next = {};
          Object.keys(d.byMonth).forEach(ym => { const [y, m] = ym.split('-').map(Number); next[y + '-' + m] = Math.round(d.byMonth[ym] * 100) / 100; });
          l.monthly = next; touched++;
        });
        if (touched) { lines += touched; p.updatedAt = new Date().toISOString(); out.push({ id: p.id, name: (p.project || {}).name || p.id, lines: touched }); }
      });
      return { projects: out, lines };
    },
    /* The old "Seed demo data" button (gone since August) planted four sample
       projects on 2026-06-26. Two are still counted — Pfizer at $859k booked
       and Citi as a dead pursuit. Tombstone them the way a delete would, so
       the trail shows it and they can be restored if anyone objects. The
       names are checked too: a real project that happened to reuse an id
       would be left alone. */
    'demo-rows-2026-09': (db) => {
      const DEMO = [
        { id: 'proj_2bcv5yx5h', name: 'Hudson Yards Build-out', client: 'Pfizer' },
        { id: 'proj_1fr0atzcn', name: 'Park Avenue HQ Refit', client: 'Citi' },
      ];
      const out = [];
      const now = new Date().toISOString();
      const who = (getCurrentUser() && getCurrentUser().username) || null;
      DEMO.forEach(d => {
        const p = db.projects[d.id];
        if (!p || p._deleted) return;
        const pj = p.project || {};
        if ((pj.name || '').trim() !== d.name || (pj.client || '').trim() !== d.client) return;
        db.projects[d.id] = { id: d.id, _deleted: true, deletedAt: now, updatedAt: now, deletedBy: who,
                              project: { name: pj.name || '', client: pj.client || '' } };
        out.push({ id: d.id, name: pj.name || d.id });
      });
      return { projects: out, lines: 0 };
    },
  };
  function runDataCleanups() {
    if (!seesAllProjects(getCurrentUser())) return [];
    const db = readDb();
    if (!db.projects || !Object.keys(db.projects).length) return [];
    const v = db.vocab = db.vocab || { industries: [], projectTypes: [], lossReasons: [] };
    v.cleanups = v.cleanups || {};
    const ran = [];
    Object.keys(CLEANUPS).forEach(key => {
      if (v.cleanups[key]) return;
      let res = null;
      try { res = CLEANUPS[key](db); } catch (e) { console.warn('cleanup ' + key + ' failed', e); return; }
      const cu = getCurrentUser() || {};
      v.cleanups[key] = { at: new Date().toISOString(), by: cu.username || '', projects: (res && res.projects || []).length, lines: (res && res.lines) || 0 };
      ran.push({ key, res });
    });
    /* The 120-day tombstone sweep lives here, not in boot. Run on every page
       in every browser, it made read-only pages upload projects.json, from
       members' browsers, before their copy had necessarily caught up. Here it
       runs once the real book has landed, in a leadership admin's browser. */
    const purged = sweepTombstones(db);
    if (!ran.length && !purged) return [];
    writeDb(db);
    if (purged) ran.push({ key: 'tombstones', res: { purged } });
    ran.forEach(({ key, res }) => {
      if (key === 'pt-splits-2026-09') logSystem('pt-months-cleanup', { lines: res.lines, projects: res.projects.map(x => x.name) });
      if (key === 'demo-rows-2026-09') res.projects.forEach(x => logActivity('delete', x.id, { name: x.name, demo: true }));
    });
    return ran;
  }
  /* ---- Default year ----
     The calendar year the pages open on (Projects Index cards, Revenue
     Projections cards and window, Financial Tracking's annual view).
     Executive Reporting follows its budget's year instead.
     Sarah (Dec 2026): planning has moved to next year by December, so from
     December on the pages open on next year; Jan–Nov they open on this year.
     Any other year is still one pick away on each page. */
  function defaultYear(d) {
    const n = d instanceof Date ? d : new Date();
    return n.getMonth() === 11 ? n.getFullYear() + 1 : n.getFullYear();
  }
  /* ---- Reporting years ----
     The calendar years reports and exports cover — this year and next by
     default, moved forward by a leadership admin as the year turns (come
     November, next year is the one that matters). A data setting synced
     through projects.json, so one change reaches every browser. */
  function getReportYears() {
    const v = readVocab().reportYears;
    const y = new Date().getFullYear();
    let from = v && Number(v.from), to = v && Number(v.to);
    if (!from || !to || from > to || to - from > 5) { from = y; to = y + 1; }
    const out = []; for (let k = from; k <= to; k++) out.push(k);
    return out;
  }
  function getReportYearsSetting() { return readVocab().reportYears || null; }
  function setReportYears(from, to) {
    assertWritable();
    if (!seesAllProjects(getCurrentUser())) throw new Error('Only a leadership admin can change the reporting years.');
    const f = Number(from), t = Number(to);
    if (!f || !t || f < 2000 || t < f) throw new Error('Pick a first year and a last year, in order.');
    if (t - f > 5) throw new Error('Six years at most.');
    const db = readDb();
    const v = db.vocab = db.vocab || { industries: [], projectTypes: [], lossReasons: [] };
    const cu = getCurrentUser() || {};
    v.reportYears = { from: f, to: t, setAt: new Date().toISOString(), setBy: cu.username || '' };
    writeDb(db);
    logSystem('report-years', { from: f, to: t });
    return getReportYears();
  }
  function allIndustries() {
    const extra = readVocab().industries.filter(x => x && !BASE_INDUSTRIES.includes(x));
    return BASE_INDUSTRIES.concat(extra);
  }
  function allLostReasons() {
    const extra = readVocab().lossReasons.filter(x => x && !BASE_LOST_REASONS.includes(x));
    return BASE_LOST_REASONS.concat(extra);
  }
  /** Custom types append; a custom entry naming a built-in type ADDS its
      sub-services to that type rather than replacing them. */
  function allProjectTypes() {
    const out = BASE_PROJECT_TYPES.map(t => ({ name: t.name, subs: t.subs.slice() }));
    readVocab().projectTypes.forEach(ct => {
      if (!ct || !ct.name) return;
      const hit = out.find(t => t.name === ct.name);
      if (hit) (ct.subs || []).forEach(s2 => { if (s2 && !hit.subs.includes(s2)) hit.subs.push(s2); });
      else out.push({ name: ct.name, subs: (ct.subs || []).slice() });
    });
    return out;
  }
  /** Add to the vocabulary. Superuser only — this reshapes every dropdown in
      the system. Additive by design: nothing already in use can be removed
      out from under the projects that reference it. */
  function addVocab(patch) {
    if (!isSuperuser()) throw new Error('Only a superuser can extend the vocabulary lists.');
    const db = readDb();
    const v = db.vocab = db.vocab || { industries: [], projectTypes: [], lossReasons: [] };
    v.industries = v.industries || []; v.projectTypes = v.projectTypes || []; v.lossReasons = v.lossReasons || []; v.leaders = v.leaders || [];
    let added = 0;
    (patch.industries || []).forEach(x => { if (x && !BASE_INDUSTRIES.includes(x) && !v.industries.includes(x)) { v.industries.push(x); added++; } });
    (patch.lossReasons || []).forEach(x => { if (x && !BASE_LOST_REASONS.includes(x) && !v.lossReasons.includes(x)) { v.lossReasons.push(x); added++; } });
    (patch.leaders || []).forEach(l => {
      if (!l || !l.id || !l.displayName) return;
      if (BASE_REVENUE_LEADERS.some(b => b.id === l.id) || v.leaders.some(x => x.id === l.id)) return;
      v.leaders.push({ id: l.id, displayName: l.displayName, username: l.username || '', aliases: l.aliases || [l.displayName] });
      added++;
    });
    (patch.projectTypes || []).forEach(ct => {
      if (!ct || !ct.name) return;
      const base = BASE_PROJECT_TYPES.find(t => t.name === ct.name);
      const subsNew = (ct.subs || []).filter(s2 => s2 && !(base ? base.subs : []).includes(s2));
      let cur = v.projectTypes.find(t => t.name === ct.name);
      if (!cur && !base) { cur = { name: ct.name, subs: [] }; v.projectTypes.push(cur); added++; }
      if (!cur && base && subsNew.length) { cur = { name: ct.name, subs: [] }; v.projectTypes.push(cur); }
      if (cur) subsNew.forEach(s2 => { if (!cur.subs.includes(s2)) { cur.subs.push(s2); added++; } });
    });
    // Admin grants — an email in `admins` gets the full book, one in
    // `toolAdmins` gets the admin tools with member-scoped visibility.
    // Data change, not a deploy: syncs to every browser with the db.
    v.admins = v.admins || []; v.toolAdmins = v.toolAdmins || [];
    const addEmail = (list, x, already) => {
      const k = String(x || '').trim().toLowerCase();
      if (k && k.includes('@') && !already.has(k) && !list.includes(k)) { list.push(k); added++; }
    };
    (patch.admins || []).forEach(x => addEmail(v.admins, x, ADMINS));
    (patch.toolAdmins || []).forEach(x => addEmail(v.toolAdmins, x, TOOL_ADMINS));
    // Who hears about a closed project (case-study candidates) — on top of MARKETING_TEAM.
    v.notifyMarketing = v.notifyMarketing || [];
    (patch.notifyMarketing || []).forEach(x => addEmail(v.notifyMarketing, x, new Set(MARKETING_TEAM)));
    if (added) {
      writeDb(db);
      logSystem('vocab', { added, industries: (patch.industries || []).length || undefined,
        lossReasons: (patch.lossReasons || []).length || undefined,
        projectTypes: (patch.projectTypes || []).length || undefined,
        leaders: (patch.leaders || []).length || undefined,
        admins: ((patch.admins || []).length + (patch.toolAdmins || []).length) || undefined });
    }
    return added;
  }
  function projectTypeSubs(name) {
    const t = allProjectTypes().find(x => x.name === name);
    return t ? t.subs : [];
  }

  function defaultDb() {
    return { schemaVersion: SCHEMA, projects: {}, activity: [] };
  }

  /* ===== Schema migration pipeline =====
     Each key upgrades the db FROM the prior version. Additive/defensive only —
     read sites all default their own fields, so an un-migrated db never crashes;
     this just normalizes shape and stamps the version. Runs once at boot. */
  const MIGRATIONS = {
    2: (db) => { if (!Array.isArray(db.activity)) db.activity = []; },
  };
  function runMigrations() {
    const raw = cacheGet(KEY);
    if (!raw) return 0;
    let db;
    try { db = JSON.parse(raw); } catch (e) { return 0; }
    const from = db.schemaVersion || 1;
    if (from >= SCHEMA) return 0;
    for (let v = from + 1; v <= SCHEMA; v++) {
      if (MIGRATIONS[v]) { try { MIGRATIONS[v](db); } catch (e) { console.warn('migration ' + v + ' failed', e); } }
    }
    db.schemaVersion = SCHEMA;
    safeSet(KEY, JSON.stringify(db), 'the project book');   // local-only normalize; next real save pushes
    return SCHEMA - from;
  }

  /* PARSED-DB CACHE.
     readDb() is called everywhere — resolveLeader() alone reaches it through
     allRevenueLeaders() -> readVocab(), several times per project — and it
     used to JSON.parse the ENTIRE book on every single call. Drawing the
     Projects Index with 300 projects did 2,133 full reads and parsed ~2 GB
     of JSON, which took 9.8 SECONDS with no network involved at all. That,
     not Box, was why the tool felt slow.

     The cache is keyed on the RAW STRING rather than on an invalidation
     protocol, deliberately: comparing the stored text is far cheaper than
     re-parsing it, and it stays correct even when something writes to
     localStorage without going through writeDb() — another tab, the test
     harness, a future caller who doesn't know the rules. No discipline
     required at the call sites, which is the only kind of cache that
     survives contact with a codebase this size.

     Callers mutate the object they get back and then writeDb() it; that is
     the existing contract (staff.js has worked this way all along) and it is
     why the cached object is returned rather than a clone. */
  /* Every big document goes through the cache layer (cache-store.js): a
     synchronous read, and a write that never fails for want of room. */
  const cacheGet = (k) => (window.UFC_Cache ? window.UFC_Cache.get(k) : localStorage.getItem(k));
  const cacheSet = (k, v) => { if (window.UFC_Cache) { window.UFC_Cache.set(k, v); return; } localStorage.setItem(k, v); };
  let _dbCache = null, _dbRaw = null;
  /* Even the raw-string compare got too expensive once the book passed a
     megabyte: localStorage.getItem copies the whole string on every call,
     and the staffing pages read the book thousands of times per render —
     the copy alone was 12 of a 14-second load. So the compare now runs only
     when something COULD have changed the stored text:
       · a write from this tab — every writer here primes the cache, and any
         other writer (the test harness, an adapter, a future caller) goes
         through localStorage.setItem, which is wrapped below to flag it;
       · a write from another tab — the storage event;
       · time — as a last resort the stored text is re-compared at most once
         every 1.5s, so nothing that slips past the two hooks above stays
         stale for longer than that.
     The contract for callers is unchanged. */
  let _dbDirty = true, _dbChecked = 0;
  const DB_REVALIDATE_MS = 1500;
  function invalidateDbCache() { _dbDirty = true; }
  function primeDbCache(db, raw) { _dbCache = db; _dbRaw = raw; _dbDirty = false; _dbChecked = Date.now(); }
  try { window.addEventListener('storage', (e) => { if (!e || !e.key || e.key === KEY) _dbDirty = true; }); } catch (e) {}
  // The same, for a book that lives in memory + IndexedDB: cache-store.js relays another tab's write.
  try { window.addEventListener('ufc:cache-changed', (e) => { const k = e && e.detail && e.detail.key; if (!k || k === KEY) _dbDirty = true; }); } catch (e) {}
  try {
    // Wrapped on the instance, not the prototype: a page (or the test
    // harness) may already have put its own methods on the instance, and
    // those have to stay in the chain.
    const ls = window.localStorage;
    if (ls && !ls.__ufcDbHook) {
      const oSet = ls.setItem, oRem = ls.removeItem, oClr = ls.clear;
      ls.setItem = function (k) { if (k === KEY) _dbDirty = true; return oSet.apply(ls, arguments); };
      ls.removeItem = function (k) { if (k === KEY) _dbDirty = true; return oRem.apply(ls, arguments); };
      ls.clear = function () { _dbDirty = true; return oClr.apply(ls, arguments); };
      ls.__ufcDbHook = true;
    }
  } catch (e) {}
  function readDb() {
    try {
      const now = Date.now();
      if (_dbCache && !_dbDirty && (now - _dbChecked) < DB_REVALIDATE_MS) return _dbCache;
      const raw = cacheGet(KEY);
      _dbDirty = false; _dbChecked = now;
      if (!raw) { _dbCache = null; _dbRaw = null; return defaultDb(); }
      if (_dbCache && raw === _dbRaw) return _dbCache;
      const parsed = JSON.parse(raw);
      if (!parsed.projects) return defaultDb();
      _dbCache = parsed; _dbRaw = raw;
      return parsed;
    } catch (e) {
      console.error('DB read failed', e);
      return defaultDb();
    }
  }

  /* ===== Maintenance mode =====
     A superuser doing a bulk scrub (export → edit in Excel → reimport) needs
     the book to hold still: a teammate saving mid-scrub would either be
     clobbered by the reimport or trip its staleness guard. The flag lives on
     the shared db, so it reaches every browser through the normal Box sync,
     and it blocks WRITES only — everyone can still read, run reports and
     export while it's on. Superusers are exempt (they're the ones fixing it). */
  function getMaintenance() {
    const m = (readDb() || {}).maintenance;
    return (m && m.on) ? m : null;
  }
  function setMaintenance(on, note) {
    if (!isSuperuser()) throw new Error('Only a superuser can change maintenance mode.');
    const db = readDb();
    db.maintenance = on
      ? { on: true, note: note || '', at: new Date().toISOString(),
          by: ((getRealIdentity() || getCurrentUser() || {}).name) || ((getRealIdentity() || getCurrentUser() || {}).username) || 'superuser' }
      : { on: false, endedAt: new Date().toISOString() };
    writeDb(db);
    logSystem('maintenance', { to: on ? 'on' : 'off', note: note || '' });
    return db.maintenance;
  }
  /* EVERY writer a person can trigger calls this first, not only save and
     delete: versions, snapshots, change orders, schedule shifts, slips,
     adjustments, rate reconciliation, report years and every ledger edit
     (Financial Tracking, the revenue book). Until December 2026 only save and
     delete did, so "saving is paused" was true for two actions out of twenty.
     The writers that run on their own (migrations, cleanups, tombstone
     purge, a pull from Box) do NOT call it: a page must still load, and
     they are housekeeping, not edits. A page that does not catch the error
     gets a toast from ui.js. */
  /** Throws unless writing is allowed right now. opts.maintenanceOverride is
      for the bulk importer itself, which runs AS the superuser. */
  function assertWritable(opts) {
    const m = getMaintenance();
    if (!m) return;
    if (isSuperuser() || (opts && opts.maintenanceOverride)) return;
    const err = new Error('The tool is down for maintenance' + (m.note ? ' — ' + m.note : '') + '. Your change was not saved; try again once it reopens.');
    err.code = 'MAINTENANCE';
    throw err;
  }

  /* One local write for every store in this file. localStorage throws when
     the browser's quota is spent; a write that is not wrapped turns a full
     browser into "Could not load from Box" on the next boot with no clue why.
     Everything that used to call setItem bare goes through here, gets the same
     loud sync-bar message writeDb already had, and never throws. */
  function safeSet(key, value, what) {
    try { cacheSet(key, value); return true; }
    catch (e) {
      console.error('Local cache write failed for ' + (what || key) + ' (storage full?)', e);
      try { document.dispatchEvent(new CustomEvent('ufc:sync', { detail: { state: 'error',
        message: 'Browser storage is full — ' + (what || 'data') + ' could not be cached locally. Clear old site data or contact the maintainer.', at: Date.now() } })); } catch (e2) {}
      return false;
    }
  }
  /** Persist locally WITHOUT the remote push: for read-side normalisations
      that must not turn a read-only page into a writer. The next real save
      carries the change to Box. */
  function writeDbLocal(db) {
    db.schemaVersion = SCHEMA;
    const raw = JSON.stringify(db);
    if (safeSet(KEY, raw, 'the project book')) primeDbCache(db, raw);
  }

  function writeDb(db) {
    db.schemaVersion = SCHEMA;
    // Quota-safe local write: if localStorage is full, the local cache write
    // fails but the Box push below STILL runs, so the save is never lost —
    // and the failure is surfaced loudly instead of silently.
    try {
      const raw = JSON.stringify(db);
      cacheSet(KEY, raw);
      // Prime the cache with what we just wrote, so the next read is free
      // instead of re-parsing our own output.
      primeDbCache(db, raw);
    }
    catch (e) {
      _dbCache = null; _dbRaw = null;   // storage rejected it — don't trust the cache
      console.error('Local cache write failed (storage full?) — data will still sync to Box', e);
      try { document.dispatchEvent(new CustomEvent('ufc:sync', { detail: { state: 'error', message: 'Browser storage is full — your save is syncing to Box but cannot be cached locally. Clear old site data or contact the maintainer.', at: Date.now() } })); } catch (e2) {}
    }
    // Sync layer: if a remote backend (Box) is attached, mirror local → remote.
    // No-op when nothing is attached, so the offline/localStorage app is unchanged.
    if (typeof _remotePush === 'function') { try { _remotePush(db); } catch (e) { console.warn('remote push failed', e); } }
  }

  /* ============================================================
     ACTIVITY LOG — the audit trail, in its own store, by month
     ------------------------------------------------------------
     WHY IT MOVED OUT OF projects.json
     The trail used to ride inside projects.json, the one file every
     page in the app pulls on every load. That put an append-only log
     that grows forever on the critical path of twenty pages that never
     read it — so it had to be capped, and a capped audit trail is not
     an audit trail. (It was capped at 500 in the Box merge while the
     writer thought it had 1500, which is how "what changed last week"
     quietly became "what changed since Monday".)

     WHY IT IS SHARDED BY MONTH
     A log is append-only and time-ordered, and those two facts buy
     everything:

       · A WRITER only ever touches the CURRENT month. It never reads,
         uploads or merges a single byte of history, however many years
         have accumulated. The cost of logging does not grow with the
         size of the log.
       · A PAST MONTH is immutable the moment the month ends. It is
         never re-uploaded and never re-merged, so keeping it costs
         nothing at all — which is what makes "keep everything forever"
         an honest promise rather than a bigger number.
       · A READER pulls only the months it is showing. "Last 7 days" is
         one small file no matter how far back the trail runs.

     shape:
       activity.shards = {
         "2026-09": { month, updatedAt, entries: { <id>: entry } },
         ...
       }

     ENTRIES ARE KEYED BY ID, NOT LISTED
     Merging two copies of an append-only log is then a union of two
     maps — associative, commutative, idempotent. Two admins logging at
     the same moment cannot lose each other's entries, a push that is
     retried cannot double-count, and a backfill can be run twice with
     no effect the second time. None of that is true of an array, which
     is why the array version needed a de-duplicating pass every load.

     NOTHING IS EVER DELETED HERE. Every write path in this section is
     additive. An audit trail that a bug can shorten is not one you can
     rely on in the month you actually need it.
     ============================================================ */
  const ACT_KEY = 'savills-ppm-activity-db:v1';
  /* Which shard a timestamp belongs to. UTC deliberately: the shard a
     entry lands in must not depend on the timezone of whoever wrote it,
     or the same moment files under two different months for two people. */
  const activityShardKey = (ts) => String(ts || new Date().toISOString()).slice(0, 7);

  let _actRemote = null;
  function attachActivityRemote(fn) { _actRemote = typeof fn === 'function' ? fn : null; }
  function defaultActivityDb() { return { schemaVersion: 1, shards: {}, dirty: [] }; }

  /* When storage refuses the trail (full), this page keeps the whole trail
     in memory and serves it from there — a pulled month must not vanish
     between the pull and the read that needed it. Memory is trusted only
     while storage still holds what was last written; a reset from outside
     (a test, another tab clearing data) is noticed and read fresh. */
  let _actMem = null, _actMemRaw = null;
  function readActivityDb() {
    if (_actMem) { let raw = null; try { raw = cacheGet(ACT_KEY); } catch (e) {} if (raw === _actMemRaw) return _actMem; _actMem = null; }
    try {
      const raw = cacheGet(ACT_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || typeof parsed !== 'object' || !parsed.shards) return defaultActivityDb();
      if (!Array.isArray(parsed.dirty)) parsed.dirty = [];
      return parsed;
    } catch (e) { return defaultActivityDb(); }
  }
  /* WHICH SHARDS STILL OWE BOX A PUSH — persisted, not held in memory.
     A push is debounced by a second and a half. Close the tab inside that
     window and an in-memory list would be gone on the next load, leaving the
     entry sitting in this browser and nowhere else — the one failure mode an
     audit trail cannot have. On disk, the next page load picks it back up. */
  function markActivityShardDirty(db, month) {
    db.dirty = db.dirty || [];
    if (db.dirty.indexOf(month) < 0) db.dirty.push(month);
  }
  function writeActivityDb(db, opts) {
    db.schemaVersion = 1;
    let stored = false;
    try { cacheSet(ACT_KEY, JSON.stringify(db)); stored = true; }
    catch (e) {
      /* Out of local storage. The trail must not take the app down with it,
         and it must not silently drop the entry either. The STORAGE copy
         keeps only the months this browser still owes Box and the newest
         month; nothing leaves memory. */
      const months = Object.keys(db.shards || {}).sort();
      const slim = Object.assign({}, db, { shards: {} });
      months.forEach(m => { if ((db.dirty || []).indexOf(m) >= 0 || m === months[months.length - 1]) slim.shards[m] = db.shards[m]; });
      try { cacheSet(ACT_KEY, JSON.stringify(slim)); stored = 'partial'; } catch (e2) { stored = false; }
      if (!stored) console.warn('activity trail: local cache write failed (storage full?) — holding the trail in memory for this page');
    }
    if (stored === true) { _actMem = null; _actMemRaw = null; }
    else { _actMem = db; try { _actMemRaw = cacheGet(ACT_KEY); } catch (e) { _actMemRaw = null; } }
    if (!(opts && opts.quiet) && _actRemote) { try { _actRemote(db, (db.dirty || []).slice()); } catch (e) { console.warn('activity push failed', e); } }
    return db;
  }
  const activityShard = (db, month) => (db.shards[month] || (db.shards[month] = { month, updatedAt: null, entries: {} }));
  /** Months this browser is currently holding, oldest first. */
  function activityMonths() { return Object.keys(readActivityDb().shards || {}).sort(); }
  function getActivityShard(month) { return (readActivityDb().shards || {})[String(month)] || null; }
  /** Shards written locally and not yet confirmed pushed. Survives a reload. */
  function dirtyActivityShards() { return (readActivityDb().dirty || []).slice(); }
  function markActivityShardClean(month) {
    const db = readActivityDb();
    const i = (db.dirty || []).indexOf(String(month));
    if (i >= 0) { db.dirty.splice(i, 1); writeActivityDb(db, { quiet: true }); }
  }

  /** Union two copies of one shard. Never subtracts: an entry present on
      either side is present in the result. */
  function mergeActivityShard(remote, local) {
    const month = (remote && remote.month) || (local && local.month) || '';
    const out = { month, updatedAt: null, entries: {} };
    [remote, local].forEach(s => {
      Object.entries((s && s.entries) || {}).forEach(([id, e]) => { if (e) out.entries[id] = e; });
      const u = s && s.updatedAt;
      if (u && (!out.updatedAt || u > out.updatedAt)) out.updatedAt = u;
    });
    return out;
  }
  /** Fold a remote shard into the local copy. Used by the Box pull. */
  function hydrateActivityShard(month, remote) {
    const db = readActivityDb();
    const m = String(month);
    db.shards[m] = mergeActivityShard(remote, db.shards[m]);
    writeActivityDb(db, { quiet: true });      // a pull must never bounce back as a push
    return db.shards[m];
  }

  /** Add entries from anywhere — a migration, a backfill out of the weekly
      backups, a teammate's file. Idempotent by entry id, so running it twice
      changes nothing. Returns how many were genuinely new. */
  function ingestActivityEntries(entries) {
    const list = (entries || []).filter(e => e && e.id && e.ts);
    if (!list.length) return 0;
    const db = readActivityDb();
    let added = 0;
    list.forEach(e => {
      const sh = activityShard(db, activityShardKey(e.ts));
      if (sh.entries[e.id]) return;
      sh.entries[e.id] = e;
      sh.updatedAt = new Date().toISOString();
      markActivityShardDirty(db, sh.month);
      added++;
    });
    if (added) writeActivityDb(db);
    return added;
  }

  /** Take entries that arrived in projects.json's old array, put them in the
      shards, and hand back an EMPTY array to write in their place.

      Ingest first, clear second: the shards are the system of record and the
      ingest is a union by id, so nothing is lost — and unless the array is
      actually cleared, projects.json carries the trail's weight forever. The
      previous version unioned it back on every merge and called that
      "draining", which it was not: remote ∪ local re-populates from whichever
      copy still has the entries, so the array would never have emptied. */
  function drainLegacyActivity(entries) {
    try { ingestActivityEntries(entries || []); } catch (e) {}
    return [];
  }

  /** One-time lift: the trail used to live in projects.json. Move whatever is
      still there into the shards and strip it out, so projects.json goes back
      to holding project records and stops carrying the log's weight on every
      page load. Runs on read; converges even while an older tab is still
      appending to the array, because the lift is a union by id. */
  function migrateActivityOutOfProjects() {
    let moved = 0;
    try {
      const db = readDb();
      if (!Array.isArray(db.activity) || !db.activity.length) return 0;
      moved = ingestActivityEntries(db.activity);
      db.activity = [];
      writeDb(db);
      if (moved) logSystem('activity-migrate', { entries: moved });
    } catch (e) { /* a failed lift must never block reading the trail */ }
    return moved;
  }

  const ACTIVITY_CAP = 0;      // 0 = no cap. Kept as an export so nothing re-invents one.

  /* ---- writing ---- */
  function activityActor() {
    const cu = getCurrentUser() || {};
    const ri = (typeof realIdentityLabel === 'function' ? realIdentityLabel() : null) || {};
    return { actor: ri.username || cu.username || 'unknown', actorName: ri.name || cu.name || '', cu };
  }
  function logActivity(action, projectId, meta) {
    try {
      const { actor, actorName, cu } = activityActor();
      const entry = {
        id: 'act_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        ts: new Date().toISOString(),
        actor, actorName,
        action, projectId: projectId || null, meta: meta || null,
      };
      // Record when an admin acted while previewing someone else's view.
      if (cu.impersonating && cu.username && cu.username !== actor) entry.viewingAs = cu.username;
      const db = readActivityDb();
      const sh = activityShard(db, activityShardKey(entry.ts));
      sh.entries[entry.id] = entry;
      sh.updatedAt = entry.ts;
      markActivityShardDirty(db, sh.month);
      writeActivityDb(db);
      return entry;
    } catch (e) { /* logging must never break a save */ return null; }
  }
  /** An action with no project behind it — a vocabulary edit, maintenance
      mode, an import. Same trail; `projectId` is simply null. */
  const logSystem = (action, meta) => logActivity(action, null, meta);

  /* ---- reading ---- */
  /** Every entry this browser holds, newest first.

      Reads the shards AND anything still sitting in projects.json, because a
      teammate on an older build is still appending there and their work has to
      show up in the same feed rather than vanishing until they upgrade. */
  function listActivity(limit, projectId) {
    const db = readActivityDb();
    let a = [];
    Object.values(db.shards || {}).forEach(sh => { a = a.concat(Object.values(sh.entries || {})); });
    try {
      const legacy = readDb().activity;
      if (Array.isArray(legacy) && legacy.length) {
        const seen = new Set(a.map(e => e.id));
        legacy.forEach(e => { if (e && e.id && !seen.has(e.id)) a.push(e); });
      }
    } catch (e) {}
    if (projectId) a = a.filter(x => x.projectId === projectId);
    a.sort((x, y) => (y.ts || '').localeCompare(x.ts || ''));
    return limit ? a.slice(0, limit) : a;
  }
  /** What the trail actually covers: how many entries, and the span they run
      across. The Change Log says this out loud, because a feed that stops on
      Monday is otherwise indistinguishable from a quiet week. */
  function activityCoverage() {
    const all = listActivity(null);
    if (!all.length) return { entries: 0, months: [], oldest: null, newest: null };
    return {
      entries: all.length,
      months: activityMonths(),
      oldest: all[all.length - 1].ts,
      newest: all[0].ts,
    };
  }

  /* ===== Field-level change description =====
     Compares the previous stored record to the one being saved and returns a
     list of plain-language changes ({field, from, to, detail}). This is what
     turns "someone saved" into "who changed what". Purely descriptive — it
     never blocks or alters a save. */
  const META_FIELDS = [
    ['name', 'Project name'], ['client', 'Client'], ['industry', 'Industry'],
    ['projectType', 'Project type'], ['salesforceId', 'Salesforce ID'],
    ['firstProposalDate', 'Proposal date'], ['proposalDate', 'Proposal date'],
    ['lossReason', 'Loss reason'], ['accessGrant', 'Granted access'],
    ['assumptionsText', 'Assumptions'], ['exclusions', 'Exclusions'], ['notes', 'Notes'],
  ];
  const ASSUMPTION_FIELDS = [
    ['hrsPerMo', 'Hours per month'], ['allocUnit', 'Allocation entry unit'], ['escalation', 'Escalation %'],
    ['industryAdj', 'Industry adjustment %'], ['discount', 'Client discount %'],
    ['rateLock', 'Rate lock'], ['feeBasis', 'Fee basis'], ['billingMode', 'Monthly billing shape'],
    ['catalogBaseYear', 'Rate grid year'], ['nteCeiling', 'NTE ceiling'],
  ];
  function shortVal(v) {
    if (v === true) return 'on'; if (v === false) return 'off';
    if (v == null || v === '') return '—';
    const s = String(v);
    return s.length > 60 ? s.slice(0, 57) + '…' : s;
  }
  function describeChanges(prev, next) {
    const out = [];
    if (!prev || !next) return out;
    const a = prev.project || {}, b = next.project || {};
    META_FIELDS.forEach(([k, label]) => {
      if ((a[k] || '') !== (b[k] || '')) out.push({ field: label, from: shortVal(a[k]), to: shortVal(b[k]) });
    });
    // Revenue leader resolves through the directory, so compare display names.
    const lead = (p) => { const pj = p.project || {}; const raw = pj.leadId || pj.lead; return raw ? (leaderDisplay ? leaderDisplay(raw) : raw) : ''; };
    if (lead(prev) !== lead(next)) out.push({ field: 'Revenue leader', from: shortVal(lead(prev)), to: shortVal(lead(next)) });
    if ((a.rating || '') !== (b.rating || '')) out.push({ field: 'Rating', from: shortVal(a.rating), to: shortVal(b.rating) });
    if (!!a.placeholder !== !!b.placeholder) {
      out.push({ field: 'Placeholder estimate', from: a.placeholder ? 'yes' : 'no', to: b.placeholder ? 'yes' : 'no' });
    }
    // Timeline
    const tl = (p) => { const t = p.timeline || {}; return [t.startYear, t.startMonth, t.endYear, t.endMonth].join('/'); };
    if (tl(prev) !== tl(next)) {
      const f = (p) => { const t = p.timeline || {}; return (t.startMonth || '?') + '/' + (t.startYear || '?') + ' → ' + (t.endMonth || '?') + '/' + (t.endYear || '?'); };
      out.push({ field: 'Timeline', from: f(prev), to: f(next) });
    }
    // Phases
    const ph = (p) => (p.phases || []).map(x => x.length).join(',');
    if (ph(prev) !== ph(next)) {
      const n1 = (prev.phases || []).length, n2 = (next.phases || []).length;
      out.push({ field: 'Phases', from: n1 + ' phase' + (n1 === 1 ? '' : 's'), to: n2 + ' phase' + (n2 === 1 ? '' : 's') + (n1 === n2 ? ' (lengths changed)' : '') });
    }
    // Groups
    const gp = (p) => (p.groups || []).map(g => (g.name || '') + ':' + (g.serviceLine || '')).join('|');
    if (gp(prev) !== gp(next)) {
      const n1 = (prev.groups || []).length, n2 = (next.groups || []).length;
      out.push({ field: 'Groups', from: n1 + '', to: n2 + (n1 === n2 ? ' (renamed / service line changed)' : '') });
    }
    // Assumptions
    const aa = prev.assumptions || {}, bb = next.assumptions || {};
    // A record saved before a field existed reads as its default, so opening
    // and saving an old fixed-fee project does not log "Fee basis — → fixed".
    const ASSUMPTION_DEFAULTS = { feeBasis: 'fixed' };
    ASSUMPTION_FIELDS.forEach(([k, label]) => {
      const av = aa[k] == null ? ASSUMPTION_DEFAULTS[k] : aa[k], bv = bb[k] == null ? ASSUMPTION_DEFAULTS[k] : bb[k];
      if (String(av == null ? '' : av) !== String(bv == null ? '' : bv)) {
        out.push({ field: label, from: shortVal(av), to: shortVal(bv) });
      }
    });
    // Broker fee share
    const fs = (o) => { const f = (o || {}).feeShare || {}; return [!!f.enabled, f.pct || 0, f.mode || '', String(f.broker || '').trim(), !!f.onPassThrough].join('/'); };
    if (fs(aa) !== fs(bb)) {
      const f = (o) => { const x = (o || {}).feeShare || {}; return x.enabled ? (x.pct || 0) + '% ' + (x.mode || '') + (x.onPassThrough ? ' · incl. pass-through' : '') + (String(x.broker || '').trim() ? ' · ' + String(x.broker).trim() : '') : 'off'; };
      out.push({ field: 'Broker fee share', from: f(aa), to: f(bb) });
    }
    // Pass-through
    const ptSum = (p) => {
      const pt = p.passthrough || {}; const lines = Array.isArray(pt.lines) ? pt.lines : [];
      const cost = lines.reduce((s, l) => s + (parseFloat(l.cost) || 0), 0);
      return { on: !!pt.enabled, n: lines.length, cost };
    };
    const p1 = ptSum(prev), p2 = ptSum(next);
    if (p1.on !== p2.on || p1.n !== p2.n || Math.round(p1.cost) !== Math.round(p2.cost)) {
      const f = (x) => x.on ? x.n + ' line' + (x.n === 1 ? '' : 's') + ' · $' + Math.round(x.cost).toLocaleString() : 'off';
      out.push({ field: 'Pass-through', from: f(p1), to: f(p2) });
    }
    // Roles — reuse the roster diff that powers version history
    try {
      const rd = rosterDiff(rosterSnapshot(prev), rosterSnapshot(next));
      const bits = [];
      if (rd.added.length) bits.push(rd.added.length + ' added');
      if (rd.removed.length) bits.push(rd.removed.length + ' removed');
      if (rd.changed.length) bits.push(rd.changed.length + ' changed');
      if (bits.length) {
        out.push({
          field: 'Team', from: (prev.roles || []).length + ' role' + ((prev.roles || []).length === 1 ? '' : 's'),
          to: (next.roles || []).length + ' role' + ((next.roles || []).length === 1 ? '' : 's'),
          detail: bits.join(', ') + ' — ' + [].concat(
            rd.added.map(r => '+' + r.label), rd.removed.map(r => '−' + r.label),
            rd.changed.map(r => '~' + r.label)
          ).slice(0, 8).join(', '),
        });
      }
    } catch (e) {}
    return out;
  }

  /** Net fee before/after, when the rate grid is loaded. Null when it isn't. */
  function feeDelta(prev, next) {
    try {
      const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
      if (!catalog || !catalog.hydrated) return null;
      const f1 = prev ? computeFinancials(prev, catalog) : null;
      const f2 = next ? computeFinancials(next, catalog) : null;
      if (!f1 || !f2) return null;
      const from = Math.round(f1.net), to = Math.round(f2.net);
      return from === to ? null : { from, to, delta: to - from };
    } catch (e) { return null; }
  }

  /* Remote sync hook — set by a backend adapter (e.g. box-adapter.js) via
     Store.attachRemote(). Receives the full db after every local write so it
     can debounce-push to the remote store. */
  let _remotePush = null;
  function attachRemote(pushFn) { _remotePush = typeof pushFn === 'function' ? pushFn : null; }
  /** Replace local cache with a remote snapshot (used by boot/pull). Does NOT
      re-trigger a push. */
  function hydrateFromRemote(db) {
    if (!db || !db.projects) return;
    db.schemaVersion = SCHEMA;
    const raw = JSON.stringify(db);
    if (safeSet(KEY, raw, 'the project book')) primeDbCache(db, raw); else invalidateDbCache();
  }

  /* ===== studio.json store (retired Revenue Studio) — SEPARATE file in Box =====
     Baselines (frozen targets: Budget, RF1, RF2…) and named scenarios (what-if
     overlays). Kept apart from projects.json so manipulations never touch real
     project data and sync as their own file. */
  let _studioPush = null;
  function attachStudioRemote(pushFn) { _studioPush = typeof pushFn === 'function' ? pushFn : null; }
  function defaultStudio() { return { schemaVersion: SCHEMA, baselines: {}, scenarios: {} }; }
  function readStudio() {
    try {
      const raw = cacheGet(STUDIO_KEY);
      if (!raw) return defaultStudio();
      const p = JSON.parse(raw);
      if (!p.baselines) p.baselines = {};
      if (!p.scenarios) p.scenarios = {};
      return p;
    } catch (e) { return defaultStudio(); }
  }
  function writeStudio(s) {
    s.schemaVersion = SCHEMA;
    safeSet(STUDIO_KEY, JSON.stringify(s), 'the studio store');
    if (typeof _studioPush === 'function') { try { _studioPush(s); } catch (e) { console.warn('studio push failed', e); } }
  }
  function hydrateStudioFromRemote(s) {
    if (!s) return;
    if (!s.baselines) s.baselines = {};
    if (!s.scenarios) s.scenarios = {};
    s.schemaVersion = SCHEMA;
    safeSet(STUDIO_KEY, JSON.stringify(s), 'the studio store');
  }

  const MONTHS12 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  function listProjects() {
    const db = readDb();
    return Object.values(db.projects)
      .filter(p => !p._deleted)
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  /** Raw project map incl. tombstones — for migrations/merge only. */
  function allProjectsRaw() { return readDb().projects; }

  /** One-time cleanup: stamp the canonical leadId on records whose lead was
      stored as initials/free-text (e.g. imported "BLJ"). Resolves via the
      leaders directory (incl. the initials aliases) and persists once. */
  function migrateLeadIds() {
    const db = readDb();
    let changed = 0;
    Object.values(db.projects).forEach(p => {
      const pj = p.project || {};
      if (pj.leadId && leaderById(pj.leadId)) return;          // already canonical
      const l = resolveLeader(pj.leadId || pj.lead);
      if (l && pj.leadId !== l.id) { pj.leadId = l.id; pj.lead = l.displayName; changed++; }
    });
    /* Local only. This runs from Projects Index and Data Entry Status on every
       load; pushing from there made two read-only pages into writers that
       bypassed the maintenance flag and the concurrency guard. */
    if (changed) writeDbLocal(db);
    return changed;
  }

  /** A COPY of the record. readDb() caches the parsed book, so handing out
      the live object meant a page that mutated it and saved was also mutating
      the copy the store compares against — and any writeDb before that save
      (a version, a purge, the maintenance flag) pushed the half-edited record
      to Box. One JSON round-trip per call closes the whole class. */
  function getProject(id) {
    const p = readDb().projects[id];
    return (p && !p._deleted) ? JSON.parse(JSON.stringify(p)) : null;
  }

  /** The stored record as it is ON DISK, parsed fresh and shared with nobody.

      readDb() hands out a CACHED object graph, and getProject() returns a live
      reference into it — so a page that does `const p = getProject(id);
      p.project.client = 'New'; saveProject(p)` has, without knowing it, also
      changed the record we would compare against. `prev === record`, the diff
      comes back empty, and the save is recorded as "nothing changed" or not
      recorded at all. That is invisible in the app and fatal in an audit trail:
      the one question it exists to answer is what changed.

      Re-parsing costs one JSON parse per save — saves are a human action, not a
      loop — and it is the only version of `prev` no in-memory alias can reach.
      The concurrency guard and the auto-version below want the same thing. */
  function storedRecord(id) {
    if (!id) return null;
    try {
      /* Through the cache, like readDb: once the book spills out of
         localStorage, reading localStorage here found nothing, so every save
         looked like a brand-new project and the "someone else saved this"
         guard never fired. */
      const raw = cacheGet(KEY);
      const d = raw ? JSON.parse(raw) : null;
      return (d && d.projects && d.projects[id]) || null;
    } catch (e) { return null; }
  }

  /* ===== Validation =====
     saveProject accepted anything, so an importer could write a month 13, an
     end before the start, a stringified Excel Date, "abc" for hours, or a
     rating the forecast reads as zero — and the calculator then could not
     open the record. Every writer comes through here. Numeric strings are
     coerced in place (Excel round-trips produce them); anything else that is
     present and wrong is refused with a coded error the caller can show. */
  const YEAR_MIN = 1990, YEAR_MAX = 2200;
  function validateRecord(record) {
    const problems = [];
    const pj = record.project || {};
    if (!String(pj.name || '').trim()) problems.push('A project needs a name.');
    if (pj.status != null && pj.status !== '' && !STATUSES.includes(pj.status)) problems.push('Status "' + pj.status + '" is not one of ' + STATUSES.join(', ') + '.');
    if (pj.rating != null && pj.rating !== '') {
      /* A rating may arrive as its number, its number as text ("4"), or the
         label the dropdown shows ("50–74%", "Booked"). All three are the same
         rating; resolve rather than refuse. Anything unrecognisable is dropped
         so the status default applies (ratingFor) — a save is never blocked
         over a rating. */
      const r = resolveRating(pj.rating);
      if (r) pj.rating = r; else delete pj.rating;
    }
    const tl = record.timeline;
    if (tl) {
      const num = (k) => { const v = Number(tl[k]); if (Number.isInteger(v)) tl[k] = v; return v; };
      const sm = num('startMonth'), em = num('endMonth'), sy = num('startYear'), ey = num('endYear');
      if (!(sm >= 1 && sm <= 12)) problems.push('Start month ' + tl.startMonth + ' is not 1–12.');
      if (!(em >= 1 && em <= 12)) problems.push('End month ' + tl.endMonth + ' is not 1–12.');
      if (!(sy >= YEAR_MIN && sy <= YEAR_MAX)) problems.push('Start year ' + tl.startYear + ' is not a year.');
      if (!(ey >= YEAR_MIN && ey <= YEAR_MAX)) problems.push('End year ' + tl.endYear + ' is not a year.');
      if (sm >= 1 && em >= 1 && sy >= YEAR_MIN && ey >= YEAR_MIN && (ey * 12 + em) < (sy * 12 + sm)) problems.push('The project ends before it starts.');
    }
    const a = record.assumptions;
    if (a) {
      const ranges = { hrsPerMo: [1, 400], discount: [0, 100], escalation: [-50, 100], industryAdj: [-100, 100], nteCeiling: [0, 1e10], catalogBaseYear: [YEAR_MIN, YEAR_MAX] };
      Object.keys(ranges).forEach(k => {
        if (a[k] == null || a[k] === '') return;
        const v = Number(a[k]);
        if (!isFinite(v)) { problems.push(k + ' "' + a[k] + '" is not a number.'); return; }
        a[k] = v;
        if (v < ranges[k][0] || v > ranges[k][1]) problems.push(k + ' ' + v + ' is outside ' + ranges[k][0] + '–' + ranges[k][1] + '.');
      });
      if (a.allocUnit != null && a.allocUnit !== 'hours' && a.allocUnit !== 'percent') delete a.allocUnit;
      if (a.feeShare && a.feeShare.pct != null && a.feeShare.pct !== '') {
        const v = Number(a.feeShare.pct);
        if (!isFinite(v) || v < 0 || v > 100) problems.push('Fee share % "' + a.feeShare.pct + '" must be 0–100.'); else a.feeShare.pct = v;
      }
    }
    if (record.phases != null && !Array.isArray(record.phases)) problems.push('Phases must be a list.');
    (record.phases || []).forEach((ph, i) => {
      if (!ph) return;
      const v = Number(ph.length);
      if (!Number.isInteger(v) || v < 0) problems.push('Phase ' + (ph.name || i + 1) + ' has a length of "' + ph.length + '".'); else ph.length = v;
    });
    if (record.roles != null && !Array.isArray(record.roles)) problems.push('Roles must be a list.');
    if (problems.length) {
      const err = new Error('This project cannot be saved as it is: ' + problems.join(' '));
      err.code = 'INVALID_RECORD'; err.problems = problems;
      throw err;
    }
    return record;
  }

  function saveProject(record, opts) {
    opts = opts || {};
    assertWritable(opts);
    validateRecord(record);
    const db = readDb();
    const prev = storedRecord(record.id);
    const isNew = !record.id || !prev;
    /* Optimistic concurrency. The editor tells us which version it started from
       (baseUpdatedAt). If the stored record has moved on since, someone else (or
       another tab) saved in the meantime — writing now would silently revert
       their work, which is exactly the "my entries don't stick" symptom. Refuse
       and let the caller decide. opts.force overrides after the user chooses. */
    if (prev && !prev._deleted && opts.baseUpdatedAt && !opts.force
        && (prev.updatedAt || '') > opts.baseUpdatedAt) {
      const err = new Error('This project was saved by someone else while you were editing.');
      err.code = 'STALE_WRITE';
      err.remote = {
        updatedAt: prev.updatedAt,
        by: (prev.lastSavedBy && (prev.lastSavedBy.name || prev.lastSavedBy.username)) || null,
      };
      throw err;
    }
    if (!record.id) record.id = 'proj_' + Math.random().toString(36).slice(2, 11);
    if (!record.createdAt) record.createdAt = new Date().toISOString();
    /* updatedAt must be STRICTLY increasing per record: it's both the Box merge
       tiebreaker and the concurrency token, and two saves inside the same
       millisecond would otherwise be indistinguishable. */
    {
      let ts = new Date().toISOString();
      const prevTs = (prev && prev.updatedAt) || '';
      if (prevTs && ts <= prevTs) ts = new Date(new Date(prevTs).getTime() + 1).toISOString();
      record.updatedAt = ts;
    }
    { const cu = getCurrentUser() || {};
      const ri = (typeof realIdentityLabel === 'function' ? realIdentityLabel() : null) || {};
      record.lastSavedBy = { username: ri.username || cu.username || null, name: ri.name || cu.name || null }; }
    /* RENAME TRAIL. A matrix/Clockify project is joined to its fee record
       either by an explicit pin (stored as an id, rename-proof) or by an
       automatic NAME match. Renaming the fee project used to silently break
       every automatic link pointing at it — the hours stopped landing on the
       project and reappeared as $0-revenue "loose" rows on Profitability,
       with nothing saying why.

       Recording the former name here, in the one function every rename path
       goes through (calculator, Projects Index quick edit, Bulk Editor,
       projections import), lets the matcher keep resolving the old name. The
       alternative — pinning links at rename time — cannot work: none of the
       pages that rename projects load staff.js. */
    {
      const prevName = String(((prev || {}).project || {}).name || '').trim();
      const nextName = String((record.project || {}).name || '').trim();
      if (prev && prevName && nextName && prevName !== nextName) {
        record.source = record.source || {};
        const seen = new Set([nextName.toLowerCase()]);
        const list = (record.source.priorNames || []).concat([prevName])
          .map(x => String(x || '').trim())
          .filter(x => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
        record.source.priorNames = list.slice(-10);   // enough to follow a history, not unbounded
      }
    }
    maybeSnapshotFinancials(record);   // freeze derived figures once booked
    /* Saved versions live on the stored record. The calculator saves from
       its own copy of the project, so after "+ Save current as version" the
       next autosave wrote that copy's older list back, and the version just
       saved was gone. Keep every version either side has. */
    if (prev && Array.isArray(prev.versions) && prev.versions.length) {
      const byId = {};
      [...prev.versions, ...(record.versions || [])].forEach(v => { if (v && v.id) byId[v.id] = v; });
      record.versions = Object.values(byId).sort((a, b) => (a.n || 0) - (b.n || 0)).slice(-VERSIONS_KEEP);
    }
    maybeAutoVersion(record, prev);    // capture a version when status crosses a lifecycle milestone
    db.projects[record.id] = record;
    writeDb(db);
    try { noticeProjectClosed(record, prev); } catch (e) { /* mail is never on the critical path */ }
    // Audit trail (never let logging failure break a save)
    try {
      const newStatus = record.project && record.project.status;
      const oldStatus = prev && prev.project && prev.project.status;
      const name = record.project && record.project.name;
      const client = record.project && record.project.client;
      if (isNew) {
        logActivity('create', record.id, { name, client, status: newStatus });
      } else {
        const changes = describeChanges(prev, record);
        const fee = feeDelta(prev, record);
        if (oldStatus !== newStatus) {
          const booked = ['won', 'active', 'closed'].includes(newStatus);
          logActivity(booked ? 'book' : 'status', record.id, {
            name, client, from: oldStatus, to: newStatus,
            changes: changes.length ? changes : undefined, fee: fee || undefined,
          });
        } else if (changes.length || fee) {
          logActivity('edit', record.id, { name, client, status: newStatus, changes, fee: fee || undefined });
        }
      }
    } catch (e) {}
    return record;
  }

  /* Soft-delete: leave a tombstone (not a hard delete) so the deletion
     propagates through the newest-updatedAt-wins Box merge. A hard delete only
     removes it locally and the record resurrects from another device's copy. */
  function deleteProject(id) {
    assertWritable();
    const db = readDb();
    const p = db.projects[id];
    if (!p || p._deleted) return;          // already a tombstone: re-deleting would bury the kept record
    const now = new Date().toISOString();
    db.projects[id] = {
      id, _deleted: true, deletedAt: now, updatedAt: now,
      deletedBy: (getCurrentUser() && getCurrentUser().username) || null,
      // name and client stay readable for the audit trail and the Change Log
      project: { name: (p.project && p.project.name) || '', client: (p.project && p.project.client) || '' },
      /* The whole record as it was, for the 120 days the tombstone lives, so
         restoreDeleted can actually restore. Without it there was nothing to
         bring back, and the function quietly purged instead. Deletes are rare;
         the weight is one record each, and purgeTombstones sheds it. */
      was: p,
    };
    writeDb(db);
    logActivity('delete', id, { name: db.projects[id].project.name });
  }

  /** Undo a soft-delete within the retention window (tombstone still present).
      Returns the restored record, or null when there is nothing to restore —
      a tombstone made before deletes kept the record carries only name and
      client; that one is left exactly as it is (it is still the deletion's
      proof for the merge) and must be recovered from a Box backup. */
  function restoreDeleted(id) {
    assertWritable();
    const db = readDb();
    const p = db.projects[id];
    if (!p || !p._deleted) return null;
    if (!p.was || typeof p.was !== 'object') {
      console.warn('restoreDeleted: this tombstone predates kept records — restore it from a Box backup of projects.json');
      return null;
    }
    // Strictly newer than the tombstone, so the restore wins the Box merge on every device.
    const now = new Date().toISOString();
    const rec = { ...p.was, id, updatedAt: now > (p.updatedAt || '') ? now : new Date(Date.parse(p.updatedAt) + 1).toISOString() };
    delete rec._deleted; delete rec.deletedAt; delete rec.deletedBy; delete rec.was;
    db.projects[id] = rec;
    writeDb(db);
    logActivity('restore', id, { name: (rec.project && rec.project.name) || '' });
    return rec;
  }

  /** Mark a project Lost — the alternative to deleting a pursuit nobody
      wants to see any more. A lost project bills nothing (isDeadPursuit),
      never shows on Revenue Projections, and sits greyed at the bottom of
      the Projects Index, but it stays in the book so Proposal Analytics
      still counts it in the win rate and in "why do we lose?".
      opts: { reason, baseUpdatedAt }. Logs a 'status' entry via saveProject. */
  function markLost(id, opts) {
    opts = opts || {};
    const p = getProject(id);
    if (!p) return null;
    const pj = { ...(p.project || {}), status: 'lost' };
    if (opts.reason) pj.lostReason = String(opts.reason);
    if (!pj.lostAt) pj.lostAt = new Date().toISOString();
    return saveProject({ ...p, project: pj }, opts.baseUpdatedAt ? { baseUpdatedAt: opts.baseUpdatedAt } : {});
  }
  /** Bring back a deleted pursuit as Lost, so it counts in win/loss again. */
  function restoreAsLost(id, opts) {
    const rec = restoreDeleted(id);
    if (!rec) return null;
    return markLost(id, opts);
  }

  /** Deleted projects that can still be brought back (their tombstone kept
      the record), newest delete first, behind the same access wall as the
      live list: a member sees only deletes of projects they could see.
      Each item: { id, name, client, deletedAt, deletedBy, record }. */
  function listDeleted(user) {
    const raw = readDb().projects || {};
    const items = Object.values(raw).filter(p => p && p._deleted && p.was && typeof p.was === 'object');
    const seen = visibleProjects(items.map(p => ({ ...p.was, id: p.id })), user);
    const ok = new Set(seen.map(p => p.id));
    return items.filter(p => ok.has(p.id)).map(p => ({
      id: p.id,
      name: (p.was.project && p.was.project.name) || (p.project && p.project.name) || '',
      client: (p.was.project && p.was.project.client) || (p.project && p.project.client) || '',
      deletedAt: p.deletedAt || p.updatedAt || '',
      deletedBy: p.deletedBy || null,
      record: p.was,
    })).sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  }

  /** Sweep tombstones older than `days` (default 120) so the file doesn't grow
     unbounded. Runs once on load. */
  function purgeTombstones(days) {
    const db = readDb();
    const purged = sweepTombstones(db, days);
    if (purged) writeDb(db);
    return purged;
  }
  /** The sweep itself, on a db in hand — runDataCleanups folds it into its one write. */
  function sweepTombstones(db, days) {
    const cutoff = Date.now() - (days || 120) * 86400000;
    let purged = 0;
    Object.entries(db.projects || {}).forEach(([id, p]) => {
      if (p && p._deleted && p.deletedAt && new Date(p.deletedAt).getTime() < cutoff) {
        delete db.projects[id]; purged++;
      }
    });
    return purged;
  }

  function exportDb() {
    return JSON.stringify(readDb(), null, 2);
  }

  /* ============================================================
     PROPOSAL VERSION HISTORY — append-only snapshots of a proposal.
     ------------------------------------------------------------
     One project record carries its whole lifecycle: v1, v2, v3 …
     Each version freezes the COMPLETE input state (so it can be
     restored), the headline totals, and a roster snapshot (so any
     two versions diff like a change order). Captured two ways:
       • Manually  — "Save version" with an optional label + note.
       • Automatically — when status crosses a lifecycle milestone
         (Submitted / Awarded / Lost), so a history exists even if
         nobody clicks save.
     Versions never roll into any total — they are an audit trail.
     ============================================================ */
  const VERSION_MILESTONES = { submitted: 'Submitted', won: 'Awarded', lost: 'Lost' };

  function realIdentityLabel() {
    const r = getRealIdentity();
    if (!r) return { username: '', name: '' };
    return { username: r.username || '', name: r.name || '' };
  }

  function versionInputs(record) {
    return JSON.parse(JSON.stringify({
      project: record.project || {}, timeline: record.timeline || {},
      roles: record.roles || [], phases: record.phases || [],
      groups: record.groups || [], assumptions: record.assumptions || {},
      passthrough: record.passthrough || null,
    }));
  }

  const VERSIONS_KEEP = 25;
  function buildVersion(record, opts) {
    opts = opts || {};
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    let gross = null, net = null;
    if (catalog && catalog.hydrated) {
      const fin = computeFinancials(record, catalog);
      if (fin) { gross = fin.gross; net = fin.net; }
    }
    const existing = record.versions || [];
    return {
      id: 'v_' + Math.random().toString(36).slice(2, 10),
      n: existing.length + 1,
      label: (opts.label || '').trim(),
      note: (opts.note || '').trim(),
      auto: !!opts.auto,
      savedAt: new Date().toISOString(),
      savedBy: realIdentityLabel(),
      status: record.project && record.project.status,
      rating: record.project && record.project.rating,
      gross: gross, net: net,
      roster: rosterSnapshot(record),
      inputs: versionInputs(record),
    };
  }

  /** Capture the current state of project `id` as a new version. */
  function saveVersion(id, opts) {
    if (!(opts && opts.auto)) assertWritable();   // an automatic version rides a save that was already checked
    const db = readDb();
    const r = db.projects[id];
    if (!r) return null;
    r.versions = r.versions || [];
    const v = buildVersion(r, opts);
    r.versions.push(v);
    /* Bounded. Each version carries the full inputs and roster, versions ride
       inside projects.json, and projects.json is pulled on every page load —
       so an unbounded list here is weight on every page in the app. Keep the
       newest; the ones that matter are recent. */
    if (r.versions.length > VERSIONS_KEEP) r.versions = r.versions.slice(-VERSIONS_KEEP);
    r.updatedAt = new Date().toISOString();
    writeDb(db);
    return v;
  }

  /** Internal: append a milestone version when status transitions. Runs inside saveProject. */
  function maybeAutoVersion(record, prev) {
    const status = record.project && record.project.status;
    const milestone = VERSION_MILESTONES[status];
    if (!milestone) return;
    const prevStatus = prev && prev.project && prev.project.status;
    if (prevStatus === status) return;                 // no transition this save → don't capture
    record.versions = record.versions || [];
    record.versions.push(buildVersion(record, { label: milestone, auto: true }));
    // Same cap saveVersion applies — milestones were the one way past it.
    if (record.versions.length > VERSIONS_KEEP) record.versions = record.versions.slice(-VERSIONS_KEEP);
  }

  function listVersions(project) {
    return ((project && project.versions) || []).slice().sort((a, b) => a.n - b.n);
  }

  /* ============================================================
     PROPOSAL HEALTH SCORE — a 0–100 composite that turns the
     calculator into a decision-support signal. Weighted blend of
     four robustly-computable signals; band thresholds give the
     🟢 / 🟡 / 🔴 triage. `fee` (net) is passed in so callers can
     reuse the fee they already computed.
     ============================================================ */
  function proposalHealth(p, fee) {
    const pj = p.project || {};
    const a = p.assumptions || {};
    const signals = [];

    // 1 · Win confidence (rating 1–7). weight 0.30
    const rating = ratingFor(p);
    const winMap = { 1: 100, 2: 85, 3: 65, 4: 50, 5: 30, 6: 15, 7: 0 };
    const winScore = winMap[rating] != null ? winMap[rating] : 50;
    signals.push({ key: 'win', label: 'Win confidence', score: winScore, weight: 0.30,
      detail: 'Rating ' + (rating || '—') });

    // 2 · Discount discipline. weight 0.25
    const disc = a.discount || 0;
    const discScore = disc <= 5 ? 100 : disc <= 10 ? 82 : disc <= 15 ? 64 : disc <= 20 ? 45 : disc <= 30 ? 25 : 8;
    signals.push({ key: 'discount', label: 'Discount discipline', score: discScore, weight: 0.25,
      detail: disc ? disc.toFixed(1) + '% discount' : 'no discount' });

    // 3 · Staffing defined — priced roles with allocation (imported / blank = can't validate). weight 0.25
    const roles = p.roles || [];
    const hasAlloc = roles.some(r => {
      const m = r.fteMonthly && Object.values(r.fteMonthly).some(v => v > 0);
      const ph = r.fte && Object.values(r.fte).some(v => v > 0);
      return m || ph;
    });
    const importedBlank = p.source && p.source.importedByMonth && !roles.length;
    const staffScore = hasAlloc ? 100 : importedBlank ? 25 : roles.length ? 55 : 10;
    signals.push({ key: 'staffing', label: 'Staffing defined', score: staffScore, weight: 0.25,
      detail: hasAlloc ? roles.length + ' roles allocated' : importedBlank ? 'imported $ only' : roles.length ? 'roles unallocated' : 'no staffing' });

    // 4 · Completeness — type, assumptions, lead, dates. weight 0.20
    let comp = 0;
    if (pj.projectType) comp += 30;
    if (Array.isArray(pj.assumptionsList) && pj.assumptionsList.length) comp += 25;
    if (pj.leadId || pj.lead) comp += 25;
    if (pj.firstProposalDate || pj.proposalDate) comp += 20;
    signals.push({ key: 'completeness', label: 'Completeness', score: comp, weight: 0.20,
      detail: comp >= 80 ? 'well documented' : comp >= 50 ? 'partly documented' : 'sparse' });

    const score = Math.round(signals.reduce((s, x) => s + x.score * x.weight, 0));
    const band = score >= 70 ? 'green' : score >= 45 ? 'yellow' : 'red';
    const bandLabel = band === 'green' ? 'Healthy' : band === 'yellow' ? 'Needs review' : 'Executive review';
    return { score, band, bandLabel, signals };
  }

  /** Generic role-level diff between two roster snapshots: added / removed / changed. */
  function rosterDiff(baseRoster, nowRoster) {
    const base = baseRoster || {}, now = nowRoster || {};
    const added = [], removed = [], changed = [];
    Object.keys(now).forEach(id => {
      const n = now[id], b = base[id];
      const label = (n.projectRole || '').trim() || n.resource || 'role';
      if (!b) { if (n.fteMonths > 0.001) added.push({ label, fteMonths: n.fteMonths }); return; }
      const rateChanged = b.titleId !== n.titleId || b.tierId !== n.tierId
        || b.rateSource !== n.rateSource || b.contractedRate !== n.contractedRate;
      const fteDelta = Math.round((n.fteMonths - b.fteMonths) * 100) / 100;
      if (rateChanged || Math.abs(fteDelta) > 0.01) changed.push({ label, fteDelta, rateChanged });
    });
    Object.keys(base).forEach(id => {
      if (!now[id] && base[id].fteMonths > 0.001) {
        const b = base[id];
        removed.push({ label: (b.projectRole || '').trim() || b.resource || 'role', fteMonths: b.fteMonths });
      }
    });
    return { added, removed, changed };
  }

  function versionRoster(project, vid) {
    if (vid === 'current') return rosterSnapshot(project);
    const v = (project.versions || []).find(x => x.id === vid);
    return v ? v.roster : {};
  }
  function versionTotals(project, vid) {
    if (vid === 'current') {
      const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
      const fin = (catalog && catalog.hydrated) ? computeFinancials(project, catalog) : null;
      return fin ? { gross: fin.gross, net: fin.net } : { gross: null, net: null };
    }
    const v = (project.versions || []).find(x => x.id === vid);
    return v ? { gross: v.gross, net: v.net } : { gross: null, net: null };
  }
  /** Diff two versions (or a version vs 'current'): role changes + total deltas. */
  function versionDiff(project, vidA, vidB) {
    return {
      roles: rosterDiff(versionRoster(project, vidA), versionRoster(project, vidB)),
      a: versionTotals(project, vidA),
      b: versionTotals(project, vidB),
    };
  }

  /** Reconstruct a full record from a version's frozen inputs (id + history preserved).
      Returns a NEW object — NOT written — for the calculator to load into state. */
  function restoreVersionRecord(project, vid) {
    const v = (project.versions || []).find(x => x.id === vid);
    if (!v) return null;
    const rec = JSON.parse(JSON.stringify(project));          // keep id, versions, financials, createdAt
    Object.assign(rec, JSON.parse(JSON.stringify(v.inputs))); // overwrite inputs from the version
    return rec;
  }

  /* ============================================================
     FLASH SNAPSHOTS — point-in-time captures of monthly projections
     ------------------------------------------------------------
     Each snapshot freezes, for a billing period (YYYY-MM), every
     project's projected revenue for that month, tagged with a label
     (#1 FLASH / #2 FINAL / #3 EOM) and an as-of date. The flash
     export diffs these so you can see how the number moved between
     submissions. Stored in the db under `snapshots`.
       db.snapshots = { "2026-04": { "#1 FLASH": {asOf, rows:{pid:{...}}}, ... } }
     ============================================================ */
  const FLASH_LABELS = ['#1 FLASH', '#2 FINAL', '#3 EOM'];
  function periodKey(year, month) { return year + '-' + String(month).padStart(2, '0'); }

  /** Capture the current projection for a period under a label. `rowsFor` is a
      function(project) → { projId, name, client, rating, amount } for the month. */
  function captureSnapshot(year, month, label, projects, rowsFor) {
    assertWritable();
    const db = readDb();
    db.snapshots = db.snapshots || {};
    const pk = periodKey(year, month);
    db.snapshots[pk] = db.snapshots[pk] || {};
    const rows = {};
    projects.forEach(p => { const r = rowsFor(p); if (r) rows[p.id] = r; });
    db.snapshots[pk][label] = { asOf: new Date().toISOString(), rows };
    writeDb(db);
    return db.snapshots[pk][label];
  }
  function getSnapshots(year, month) {
    const db = readDb();
    return (db.snapshots && db.snapshots[periodKey(year, month)]) || {};
  }

  /* ============================================================
     REVENUE RECONCILIATION — Finance's billing layer (revenue.json)
     ------------------------------------------------------------
     Everything above this line is EARNED: what the fee record says a
     project bills in a month — the leader's number, the month the work
     happened. This section is the layer Finance puts on top, and it
     never rewrites earned. It lives in its own file, revenue.json, so a
     status or a lock never churns projects.json.

       revenue.json = {
         recon: {
           "2026": {
             months: { "8": { lockedAt, lockedBy, lockedByName, snapshot: { "pid|line": amount }, reopenedAt, reopenedBy, locks: [...] } },
             cells:  { "pid|line|2026-08": { status, amount, billsIn, earnedIn, billedIn, billedAmount, note, at, by, byName } }
           }
         }
       }

     LINES — one project-month is up to three lines:
       fee    what the client is billed for the fee, incl. the fee on any pass-through
       pass   the vendor cost billed through Savills and passed straight out — a MINUS
       share  the broker / co-party cut — a MINUS
     Savills revenue = fee + share. The pass-through is a wash (billed, then
     out); only the fee earned on it is ours, and that lives in fee.

     STATUSES — set by an admin, as often as needed until the month locks:
       billed        as planned
       billed-diff   a different amount (amount) → flags the project for its leader
       accrued       earned here, invoiced later (billsIn) — carries into every
                     following month until settled (billedIn / billedAmount)
       slipped       the work did not happen here (earnedIn) → flags the project
       writeoff      not billing

     LOCK — freezes the month: a snapshot of every live line is kept; nothing
     in the month can be set here afterwards; any project edit that moves a
     locked figure is a red flag on the page and on the project until an
     admin reopens the month. Reopening keeps the previous lock in `locks`.
     ============================================================ */
  const RECON_LINES = [
    { id: 'fee',   label: 'Fee' },
    { id: 'pass',  label: 'Pass-through out' },
    { id: 'share', label: 'Fee share out' },
  ];
  const RECON_STATUSES = [
    { id: 'billed',      label: 'Billed as planned' },
    { id: 'billed-diff', label: 'Billed · different amount' },
    { id: 'accrued',     label: 'Accrued · bill in a later month' },
    { id: 'slipped',     label: 'Slipped · earned in a later month' },
    { id: 'writeoff',    label: 'Not billing · written off' },
  ];
  let _revenuePush = null;
  function attachRevenueRemote(pushFn) { _revenuePush = typeof pushFn === 'function' ? pushFn : null; }
  function defaultRevenue() { return { schemaVersion: SCHEMA, recon: {}, fin: { lines: {}, cycles: {}, opening: {} } }; }
  function readRevenue() {
    try {
      /* Through the cache, like every other store. Read from localStorage
         alone, a ledger that had spilled to memory + IndexedDB read as EMPTY,
         and the next status set would have saved (and pushed to Box) an empty
         ledger with one cell in it. */
      const raw = cacheGet(REVENUE_KEY);
      if (!raw) return defaultRevenue();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return defaultRevenue();
      parsed.recon = parsed.recon || {};
      return parsed;
    } catch (e) { return defaultRevenue(); }
  }
  function writeRevenue(r) {
    r.schemaVersion = SCHEMA;
    r.updatedAt = new Date().toISOString();
    safeSet(REVENUE_KEY, JSON.stringify(r), 'the revenue book');
    if (typeof _revenuePush === 'function') { try { _revenuePush(r); } catch (e) { console.warn('revenue push failed', e); } }
    try { document.dispatchEvent(new CustomEvent('ufc:revenue-updated')); } catch (e) {}
  }
  function hydrateRevenueFromRemote(r) {
    if (!r || typeof r !== 'object') return;
    r.schemaVersion = SCHEMA;
    r.recon = r.recon || {};
    r.fin = r.fin || { lines: {}, cycles: {}, opening: {} };
    safeSet(REVENUE_KEY, JSON.stringify(r), 'the revenue book');
    try { document.dispatchEvent(new CustomEvent('ufc:revenue-updated')); } catch (e) {}
  }
  function invalidateRevenueCache() { _dbDirty = true; /* nothing else derived is cached any more */ }

  const reconYmOf = (y, m) => y + '-' + String(m).padStart(2, '0');
  /** A project's lines by month (padded 'YYYY-MM'), from the same series
      Revenue Projections draws:
        fee            invoice less every vendor cost — the fee, the fee on
                       any pass-through, and any fee share billed on top
        share          the % broker share, a minus, named to the broker
        pt:<lineId>    one line per pass-through line on the calculator, a
                       minus, named as the leader typed it; kind 'share' when
                       the leader ticked "fee share", else 'pass'
      Returns { fee: {ym: amt}, out: [line…], all: [feeLine, …out] } where a
      line is { id, kind, label, byMonth }. */
  function reconLinesFor(p, catalog) {
    const cat = catalog || (typeof window !== 'undefined' && window.RATES_CATALOG);
    const out = { fee: {}, out: [], all: [] };
    if (!p || isDeadPursuit(p)) return out;      // nothing to bill, nothing to reconcile
    const r2 = (n) => Math.round(n * 100) / 100;
    let series = [];
    try { series = billingSeries(p, cat) || []; } catch (e) { series = []; }
    let ptm = null; try { ptm = passThroughMonths(p); } catch (e) { ptm = null; }
    // Only VENDOR lines leave the fee. A line ticked "fee share" is billed as
    // fee and then goes out as a share, so the fee keeps it and the share line
    // takes it away — billed to client stays whole, revenue still foots.
    const vendorBy = {};
    ((ptm && ptm.lines) || []).forEach(L => { if (L.feeShare) return; Object.keys(L.costByMonth || {}).forEach(ym => { vendorBy[ym] = (vendorBy[ym] || 0) + L.costByMonth[ym]; }); });
    const shareBy = {};
    series.forEach(s => {
      const k = s.ym || reconYmOf(s.year, s.month);
      const fee = r2((s.invoice || 0) - (vendorBy[k] || 0)), share = r2(-(s.broker || 0));
      if (fee) out.fee[k] = r2((out.fee[k] || 0) + fee);
      if (share) shareBy[k] = r2((shareBy[k] || 0) + share);
    });
    const fs = (p.assumptions && p.assumptions.feeShare) || {};
    if (Object.keys(shareBy).length) {
      const who = String(fs.broker || '').trim();
      out.out.push({ id: 'share', kind: 'share', label: 'Fee share · ' + (who || 'broker') + (fs.pct ? ' · ' + fs.pct + '%' : ''), byMonth: shareBy });
    }
    ((ptm && ptm.lines) || []).forEach((L, i) => {
      const byMonth = {};
      Object.keys(L.costByMonth || {}).forEach(ym => { const c = L.costByMonth[ym]; if (Math.abs(c) > 0.005) byMonth[ym] = r2(-c); });
      if (!Object.keys(byMonth).length) return;
      const kind = L.feeShare ? 'share' : 'pass';
      out.out.push({ id: 'pt:' + L.id, kind, label: (kind === 'share' ? 'Fee share' : 'Pass-through') + ' · ' + (L.label || ('line ' + (i + 1))), byMonth });
    });
    out.all = [{ id: 'fee', kind: 'fee', label: 'Fee', byMonth: out.fee }].concat(out.out);
    return out;
  }
  /** Look one line up by id on a project (label + kind), for flags and old cells. */
  function reconLineInfo(lines, id) {
    const L = (lines && lines.all || []).find(x => x.id === id);
    if (L) return L;
    const kind = id === 'fee' ? 'fee' : id === 'share' ? 'share' : id.indexOf('pt:') === 0 ? 'pass' : 'fee';
    return { id, kind, label: kind === 'fee' ? 'Fee' : kind === 'share' ? 'Fee share' : 'Pass-through', byMonth: {} };
  }
  function reconYears() { return readRevenue().recon || {}; }
  function reconYear(year) { const y = (readRevenue().recon || {})[String(year)]; return y ? { months: y.months || {}, cells: y.cells || {} } : { months: {}, cells: {} }; }
  function reconMonth(year, month) { return (reconYear(year).months || {})[String(month)] || null; }
  function isReconLocked(ym) { const [y, m] = String(ym).split('-').map(Number); const mm = reconMonth(y, m); return !!(mm && mm.lockedAt); }
  const reconCellKey = (pid, line, ym) => pid + '|' + line + '|' + ym;
  function reconCell(year, pid, line, ym) { return (reconYear(year).cells || {})[reconCellKey(pid, line, ym)] || null; }
  function assertReconAdmin() { if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can work the revenue book.'); }
  function reconWho() { const cu = getCurrentUser() || {}; const ri = (typeof realIdentityLabel === 'function' ? realIdentityLabel() : null) || {}; return { by: ri.username || cu.username || '', byName: ri.name || cu.name || '' }; }
  function reconEdit(year, fn) {
    assertWritable();
    const rev = readRevenue(); rev.recon = rev.recon || {};
    const y = rev.recon[String(year)] = rev.recon[String(year)] || { months: {}, cells: {} };
    y.months = y.months || {}; y.cells = y.cells || {};
    const res = fn(y);
    writeRevenue(rev);
    return res;
  }
  /** Set (or clear, status null) the billing status on one line-month. */
  function setReconStatus(year, pid, line, ym, status, extra) {
    assertReconAdmin();
    if (isReconLocked(ym)) throw new Error(ym + ' is locked. Reopen the month to change it.');
    if (status && !RECON_STATUSES.some(s => s.id === status)) throw new Error('Unknown status "' + status + '".');
    const x = extra || {}; const who = reconWho();
    const key = reconCellKey(pid, line, ym);
    return reconEdit(year, y => {
      const prev = y.cells[key] || {};
      if (!status) {
        if (prev.note) y.cells[key] = { note: prev.note, at: new Date().toISOString(), by: who.by, byName: who.byName };
        else delete y.cells[key];
      } else {
        const c = Object.assign({}, prev, { status, at: new Date().toISOString(), by: who.by, byName: who.byName });
        if (status === 'billed-diff') { if (x.amount != null) c.amount = Number(x.amount); } else if (status !== 'accrued') delete c.amount;
        if (status === 'accrued') { if ('billsIn' in x) { if (x.billsIn) c.billsIn = String(x.billsIn); else delete c.billsIn; } if (x.amount != null) c.amount = Number(x.amount); }
        else { delete c.billsIn; delete c.billedIn; delete c.billedAmount; }
        if (status === 'slipped') { if ('earnedIn' in x) { if (x.earnedIn) c.earnedIn = String(x.earnedIn); else delete c.earnedIn; } } else delete c.earnedIn;
        if (x.earned != null) c.earned = Number(x.earned);      // what the fee tool said at the time, for the trail
        y.cells[key] = c;
      }
      const p = getProject(pid);
      logActivity('recon-status', pid, { name: (p && p.project && p.project.name) || '', client: (p && p.project && p.project.client) || '', ym, line,
        from: prev.status || 'no status', to: status || 'cleared', amount: x.amount != null ? Number(x.amount) : undefined, billsIn: x.billsIn || undefined, earnedIn: x.earnedIn || undefined });
      return y.cells[key] || null;
    });
  }
  /** An accrual settles in the month it finally bills: billedIn + the amount
      billed (defaults to the accrued amount). Allowed while the BILLING
      month is open, even if the accrual's own month is locked — the earned
      figure there never moves. */
  function settleReconAccrual(year, pid, line, fromYm, opts) {
    assertReconAdmin();
    const o = opts || {}; const key = reconCellKey(pid, line, fromYm); const who = reconWho();
    return reconEdit(year, y => {
      const c = y.cells[key];
      if (!c || c.status !== 'accrued') throw new Error('That line is not accrued.');
      if (c.billedIn && isReconLocked(c.billedIn) && c.billedIn !== o.billedIn) throw new Error(c.billedIn + ' is locked — the settlement there cannot move.');
      if (o.billedIn && isReconLocked(o.billedIn)) throw new Error(o.billedIn + ' is locked.');
      if (o.billedIn) { c.billedIn = String(o.billedIn); if (o.amount != null) c.billedAmount = Number(o.amount); else if (!('amount' in o)) { /* keep */ } else delete c.billedAmount; }
      else { delete c.billedIn; delete c.billedAmount; }
      c.settledAt = new Date().toISOString(); c.settledBy = who.by; c.settledByName = who.byName;
      const p = getProject(pid);
      logActivity('recon-settle', pid, { name: (p && p.project && p.project.name) || '', ym: fromYm, line, billedIn: o.billedIn || null, amount: o.amount != null ? Number(o.amount) : undefined });
      return c;
    });
  }
  function setReconNote(year, pid, line, ym, text) {
    assertReconAdmin();
    if (isReconLocked(ym)) throw new Error(ym + ' is locked.');
    const key = reconCellKey(pid, line, ym); const who = reconWho();
    return reconEdit(year, y => {
      const c = y.cells[key] || {};
      const t = String(text || '').trim();
      if (t) c.note = t; else delete c.note;
      if (!c.status && !c.note) { delete y.cells[key]; return null; }
      c.at = new Date().toISOString(); c.by = who.by; c.byName = who.byName;
      y.cells[key] = c;
      logActivity('recon-note', pid, { ym, line, note: t.slice(0, 200) });
      return c;
    });
  }
  /* ---------- FINANCIAL TRACKING · the annual view's assignment ----------
     One line-month is given three months — EARNED (the work), ACCRUED (the
     revenue recognised), BILLED (the invoice) — and an amount. It is written
     into the same cell the monthly view reads, as the status those months
     imply, so lanes, carry-ins, the flash and the locks all keep working:
       e = a = b, planned amount      billed as planned
       e = a = b, another amount      billed · different amount
       b or a after e                 accrued; bills in b (settled once b has come)
       e moved later                  slipped to e (a and b follow it)
       written off                    not billing
     Fee shares follow the fee line's months — Finance confirmed they always
     land in the same month — so a share line is assigned alongside, never
     on its own clock. */
  function setReconAssignment(year, pid, line, ym, a) {
    assertReconAdmin();
    if (isReconLocked(ym)) throw new Error(ym + ' is locked. Reopen the month to change it.');
    const x = a || {};
    const e = String(x.earnedIn || ym), acc = String(x.accruedIn || e), b = String(x.billedIn || acc);
    if (acc < e) throw new Error('Accrued before earned: the revenue cannot be recognised before the work.');
    if (b < acc) throw new Error('Billed before accrued: the invoice cannot come before the revenue is recognised.');
    const planned = x.earned != null ? Number(x.earned) : null;
    const amount = (x.amount != null && x.amount !== '') ? Number(x.amount) : null;
    const differs = amount != null && planned != null && Math.abs(amount - planned) > 0.5;
    let status; const extra = {}; if (planned != null) extra.earned = planned;
    if (x.writeoff) status = 'writeoff';
    else if (e !== ym) { status = 'slipped'; extra.earnedIn = e; }
    else if (b !== ym || acc !== ym) { status = 'accrued'; extra.billsIn = b; if (differs) extra.amount = amount; }
    else if (differs) { status = 'billed-diff'; extra.amount = amount; }
    else status = 'billed';
    setReconStatus(year, pid, line, ym, status, extra);
    const d = new Date(); const nowYm = reconYmOf(d.getFullYear(), d.getMonth() + 1);
    const key = reconCellKey(pid, line, ym); const who = reconWho();
    reconEdit(year, y => {
      const c = y.cells[key]; if (!c) return;
      c.assigned = { earnedIn: e, accruedIn: acc, billedIn: b, at: new Date().toISOString(), by: who.by, byName: who.byName };
      if (status === 'accrued') {
        c.accruedIn = acc;
        if (b <= nowYm) { c.billedIn = b; if (differs) c.billedAmount = amount; else delete c.billedAmount; } else { delete c.billedIn; delete c.billedAmount; }
      } else { delete c.accruedIn; }
      if (x.note != null) { const t = String(x.note).trim(); if (t) c.note = t; else delete c.note; }
      // money out (a fee share, a pass-through) carries the month it is PAID; the fee line never does
      if (x.paidIn) c.paidIn = String(x.paidIn); else delete c.paidIn;
    });
    return reconCell(year, pid, line, ym);
  }
  /** The three months (and amount) a line-month carries, for the annual pop-up. */
  function reconAssignment(year, pid, line, ym, earned) {
    const c = reconCell(year, pid, line, ym) || {};
    const st = c.status || '';
    const e = st === 'slipped' ? (c.earnedIn || ym) : ym;
    const acc = st === 'accrued' ? (c.accruedIn || (c.assigned && c.assigned.accruedIn) || e) : e;
    const b = st === 'accrued' ? (c.billedIn || c.billsIn || acc) : e;
    const amount = c.amount != null ? c.amount : (c.billedAmount != null ? c.billedAmount : (earned != null ? earned : null));
    return { status: st, set: !!st, earnedIn: e, accruedIn: acc, billedIn: b, paidIn: c.paidIn || null, amount, planned: earned, writeoff: st === 'writeoff', note: c.note || '',
      settled: st === 'accrued' ? !!c.billedIn : st === 'billed' || st === 'billed-diff' };
  }
  /** Lock a month. `snapshot` = { "pid|line": amount } of every live line in
      that month, taken by the caller (it needs the rate card). */
  function lockReconMonth(year, month, snapshot) {
    assertReconAdmin();
    const who = reconWho();
    return reconEdit(year, y => {
      const k = String(month); const prev = y.months[k] || {};
      if (prev.lockedAt) throw new Error(reconYmOf(year, month) + ' is already locked.');
      const locks = (prev.locks || []).slice(); if (prev.snapshot) locks.push({ lockedAt: prev.lockedAt0 || prev.reopenedAt || null, reopenedAt: prev.reopenedAt || null, snapshot: prev.snapshot });
      y.months[k] = { lockedAt: new Date().toISOString(), lockedBy: who.by, lockedByName: who.byName, snapshot: snapshot || {}, locks: locks.slice(-6), updatedAt: new Date().toISOString() };
      logSystem('recon-lock', { ym: reconYmOf(year, month), lines: Object.keys(snapshot || {}).length, total: Math.round(Object.values(snapshot || {}).reduce((a, b) => a + b, 0)) });
      return y.months[k];
    });
  }
  function reopenReconMonth(year, month) {
    assertReconAdmin();
    const who = reconWho();
    return reconEdit(year, y => {
      const k = String(month); const m = y.months[k];
      if (!m || !m.lockedAt) throw new Error(reconYmOf(year, month) + ' is not locked.');
      m.lockedAt0 = m.lockedAt; m.lockedAt = null; m.reopenedAt = new Date().toISOString(); m.reopenedBy = who.by; m.reopenedByName = who.byName; m.updatedAt = m.reopenedAt;
      logSystem('recon-reopen', { ym: reconYmOf(year, month) });
      return m;
    });
  }
  /** The flags the book puts on ONE project, for its leader: a different
      amount was billed, or the work slipped — still open while the project's
      own figure disagrees. Plus every locked month this project has moved
      since the lock. */
  function reconProjectFlags(p, catalog) {
    if (!p || !p.id) return [];
    const out = []; const live = reconLinesFor(p, catalog);
    const amt = (id, ym) => { const L = (live.all || []).find(x => x.id === id); return L ? ((L.byMonth || {})[ym] || 0) : 0; };
    const recon = reconYears();
    Object.keys(recon).forEach(yk => {
      const y = recon[yk] || {};
      Object.keys(y.cells || {}).forEach(k => {
        const [pid, line, ym] = k.split('|'); if (pid !== p.id) return;
        const c = y.cells[k]; if (!c) return;
        const now = amt(line, ym); const info = reconLineInfo(live, line);
        if (c.status === 'billed-diff' && c.amount != null && Math.abs(now - c.amount) > 0.5) out.push({ kind: 'billed-diff', ym, line, label: info.label, expected: now, billed: c.amount, note: c.note || '', at: c.at, byName: c.byName });
        if (c.status === 'slipped' && Math.abs(now) > 0.5) out.push({ kind: 'slipped', ym, line, label: info.label, expected: now, earnedIn: c.earnedIn || '', note: c.note || '', at: c.at, byName: c.byName });
      });
      Object.keys(y.months || {}).forEach(mk => {
        const m = y.months[mk]; if (!m || !m.lockedAt) return;
        const ym = reconYmOf(+yk, +mk);
        const ids = new Set((live.all || []).map(L => L.id));
        Object.keys(m.snapshot || {}).forEach(sk => { if (sk.indexOf(p.id + '|') === 0) ids.add(sk.slice(p.id.length + 1)); });
        ids.forEach(id => {
          const was = (m.snapshot || {})[p.id + '|' + id] || 0, now = amt(id, ym);
          if (Math.abs(was - now) > 0.5) out.push({ kind: 'locked', ym, line: id, label: reconLineInfo(live, id).label, was, now, lockedAt: m.lockedAt, lockedByName: m.lockedByName });
        });
      });
    });
    return out.sort((a, b) => a.ym.localeCompare(b.ym));
  }

  function importDb(jsonStr, mode = 'merge') {
    // Writes into the shared book for everyone (REPLACE overwrites it), so
    // only the sees-all list may run it — the button being hidden is not the
    // only guard.
    if (!seesAllProjects(getCurrentUser())) throw new Error('Only leadership admins can import a project database.');
    const incoming = JSON.parse(jsonStr);
    if (!incoming || typeof incoming !== 'object' || !incoming.projects || typeof incoming.projects !== 'object') throw new Error('Invalid file — no projects key.');
    const db = readDb();
    const inCount = Object.keys(incoming.projects).length;
    if (mode === 'replace') {
      const localCount = Object.keys(db.projects).length;
      // Never let an empty/near-empty file nuke a populated shared db.
      if (localCount > 0 && inCount === 0) throw new Error('Refusing to replace ' + localCount + ' project(s) with an empty file. Use merge, or delete projects individually.');
      // Preserve the audit trail across a replace.
      /* The trail is its own store now, so a replace of projects.json cannot
         touch it — but an incoming file from an older build may still carry
         one, and those entries are history too. */
      ingestActivityEntries(incoming.activity || []);
      incoming.activity = [];
      writeDb(incoming);
      logSystem('import', { mode: 'replace', projects: inCount, replaced: localCount });
      return inCount;
    }
    // MERGE (default): newest-updatedAt wins per project, so importing an old
    // backup can never clobber newer work (matches the Box merge strategy).
    Object.entries(incoming.projects).forEach(([id, ip]) => {
      const cur = db.projects[id];
      if (!cur || ((ip && ip.updatedAt) || '') >= (cur.updatedAt || '')) db.projects[id] = ip;
    });
    writeDb(db);
    logSystem('import', { mode: 'merge', projects: inCount });
    return inCount;
  }

  function downloadJson(filename, jsonStr) {
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ===== Convenience computed fields =====

  function computeMonthsByPhase(p) {
    const months = enumerateMonths(p.timeline);
    const out = {};
    let i = 0;
    (p.phases || []).forEach(ph => {
      out[ph.id] = months.slice(i, i + (ph.length || 0));
      i += (ph.length || 0);
    });
    return out;
  }

  function enumerateMonths(t) {
    const out = [];
    if (!t) return out;
    let y = t.startYear, m = t.startMonth;
    let safety = 0;
    while (y < t.endYear || (y === t.endYear && m <= t.endMonth)) {
      out.push({ year: y, month: m });
      m++; if (m > 12) { m = 1; y++; }
      if (++safety > 240) break;
    }
    return out;
  }

  /** Snapshot of total fee + net fee + fte-months for a project, using a rates resolver. */
  function projectFinancials(p, getTierRate) {
    if (!p || !p.roles || !p.phases) return { gross: 0, lockCredit: 0, discount: 0, net: 0, fteMonths: 0 };
    const hrs = p.assumptions?.hrsPerMo || PRICING_HOURS_PER_MONTH;
    const esc = (p.assumptions?.escalation || 0) / 100;
    const baseYear = p.assumptions?.catalogBaseYear || 2025;
    const startYear = p.timeline?.startYear || baseYear;
    const lockOn = !!p.assumptions?.rateLock;
    const discPct = (p.assumptions?.discount || 0) / 100;

    const monthsByPhase = computeMonthsByPhase(p);
    const phaseOfMonth = {};
    (p.phases || []).forEach(ph => (monthsByPhase[ph.id] || []).forEach(m => { phaseOfMonth[m.year + '-' + m.month] = ph.id; }));
    const months = enumerateMonths(p.timeline);

    let gross = 0, lockCredit = 0, fteMonths = 0;
    p.roles.forEach(r => {
      const tierRate = getTierRate(r);
      months.forEach(mObj => {                          // MONTH-CANONICAL: iterate months
        const mk = mObj.year + '-' + mObj.month;
        const phId = phaseOfMonth[mk];
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : (r.fte?.[phId] || 0)) / 100;
        if (!fte) return;
        fteMonths += fte;
        const unlocked = tierRate * Math.pow(1 + esc, mObj.year - baseYear);
        const locked   = tierRate * Math.pow(1 + esc, startYear - baseYear);
        gross += fte * unlocked * hrs;
        if (lockOn) lockCredit += Math.max(0, (unlocked - locked) * fte * hrs) * (1 - discPct);
      });
    });
    const discount = (gross) * discPct;
    const net = gross - lockCredit - discount;
    // Pass-through lines carry Savills revenue as the markup (the fee %), walled
    // off from discount / rate-lock. Both modes (billed / managed) earn the markup.
    // Projects with NO priced roles (e.g. Small Works) live entirely here.
    const pt = p.passthrough || {};
    const ptLines = (pt.enabled && Array.isArray(pt.lines)) ? pt.lines : [];
    let ptMarkup = 0;
    ptLines.forEach(l => {
      const c = parseFloat(l.cost) || 0;
      const mk = (parseFloat(l.markupPct) || 0) / 100;
      ptMarkup += c * mk;
    });
    return { gross: gross + ptMarkup, lockCredit, discount, net: net + ptMarkup, fteMonths, passThroughMarkup: ptMarkup };
  }

  /* ============================================================
     FINANCIALS SNAPSHOT — frozen derived figures for reporting.
     ------------------------------------------------------------
     Records store inputs; the pipeline derives dollars live. For
     reporting (Power BI), we FREEZE the derived waterfall onto the
     record when it becomes booked (won/active/closed), so a signed
     fee never silently changes if the rate card, a bug fix, or an
     assumption changes later. Pre-booking records get no snapshot.
     If a booked record's fee-affecting inputs later change, we mark
     the snapshot `stale` (a change-order / re-stamp prompt) rather
     than overwriting the frozen number.
     ============================================================ */
  const ENGINE_VERSION = '2026.06';

  /** Stable signature of every fee-affecting input. Any change flips a booked
      snapshot to `stale`. */
  /* ============================================================
     PASS-THROUGH BY MONTH — the one rule
     ------------------------------------------------------------
     Each line has a COST (the edited truth) and, optionally, a month
     split `line.monthly` ({ 'YYYY-M': amount }). The split says WHERE
     and in WHAT PROPORTION; the cost says HOW MUCH — so a split that
     no longer sums to the cost (the July import seeded every line
     with its original amount) is scaled to the cost, never trusted
     over it. Months of the split outside the project's timeline are
     dropped, and a split left with nothing falls back to an even
     spread over the timeline: the timeline is an edit too, and an
     edit beats what was imported. No split at all = even spread.
     Keys out are ZERO-PADDED 'YYYY-MM'.
     ============================================================ */
  const ptLineActive = (l) => !!l && (parseFloat(l.cost) || 0) > 0;
  function ptActive(p) {
    const pt = p && p.passthrough;
    return !!(pt && pt.enabled && Array.isArray(pt.lines) && pt.lines.some(ptLineActive));
  }
  /** One line's vendor cost by month (padded keys), per the rule above.
      `months` = the project's timeline months [{year, month}]. Also says
      whether the stored split was ignored because it sat outside the timeline. */
  function ptLineDistribution(line, months) {
    const cost = parseFloat(line && line.cost) || 0;
    const ymAll = (months || []).map(m => m.year + '-' + String(m.month).padStart(2, '0'));
    const inWin = new Set(ymAll);
    const out = { byMonth: {}, cost, source: 'even', droppedMonths: [] };
    if (!cost) return out;
    const raw = (line.monthly && typeof line.monthly === 'object') ? line.monthly : null;
    const kept = {};
    let keptTot = 0;
    if (raw) Object.keys(raw).forEach(k => {
      const parts = String(k).split('-'); if (parts.length < 2) return;
      const ym = parts[0] + '-' + String(parseInt(parts[1], 10)).padStart(2, '0');
      const v = parseFloat(raw[k]) || 0;
      if (!v) return;
      if (!inWin.has(ym)) { out.droppedMonths.push(ym); return; }
      kept[ym] = (kept[ym] || 0) + v; keptTot += v;
    });
    out.rawTotal = keptTot;
    if (keptTot > 0) {
      out.source = 'split';
      out.scaled = Math.abs(keptTot - cost) > 0.005;
      Object.keys(kept).forEach(ym => { out.byMonth[ym] = kept[ym] / keptTot * cost; });
      return out;
    }
    if (ymAll.length) { const per = cost / ymAll.length; ymAll.forEach(ym => { out.byMonth[ym] = per; }); }
    return out;
  }
  /** Every active line folded together: client-billed, vendor cost out, and
      markup (Savills revenue) by month, plus the totals. */
  function passThroughMonths(p) {
    // shareBase: the pass-through the broker's % is taken on when the project
    // opts in (feeShare.onPassThrough) — everything billed through Savills,
    // a line ticked "fee share" included. The checkbox decides; nothing else.
    const res = { client: {}, cost: {}, markup: {}, shareBase: {}, clientTotal: 0, costTotal: 0, markupTotal: 0, shareBaseTotal: 0, lines: [] };
    if (!ptActive(p)) return res;
    const months = enumerateMonths(p.timeline);
    (p.passthrough.lines || []).forEach(line => {
      if (!ptLineActive(line)) return;
      const mk = (parseFloat(line.markupPct) || 0) / 100;
      const managed = line.mode === 'managed';   // direct-bill: Savills invoices only the fee
      const d = ptLineDistribution(line, months);
      // Per-line client / cost by month ride along so reports can name the
      // party on each pass-through line (a vendor, a co-PM, a fee share).
      const L = Object.assign({ id: line.id, managed, feeShare: !!line.feeShare, label: String(line.label || '').trim(), mode: line.mode || 'billed', clientByMonth: {}, costByMonth: {} }, d);
      res.lines.push(L);
      Object.keys(d.byMonth).forEach(ym => {
        const c = d.byMonth[ym];
        const markup = c * mk;
        const client = managed ? markup : (c + markup);
        res.client[ym] = (res.client[ym] || 0) + client;
        res.markup[ym] = (res.markup[ym] || 0) + markup;
        if (!managed) res.cost[ym] = (res.cost[ym] || 0) + c;
        res.clientTotal += client; res.markupTotal += markup;
        if (!managed) res.costTotal += c;
        res.shareBase[ym] = (res.shareBase[ym] || 0) + client; res.shareBaseTotal += client;
        L.clientByMonth[ym] = client; L.costByMonth[ym] = managed ? 0 : c;
      });
    });
    return res;
  }

  /** What the CLIENT is billed for a project, live, in one place: the staffed
      fee (or the imported figure while the record still rides its import),
      plus the broker markup when the fee share sits on top of the fee, plus
      every pass-through line billed through Savills. The Projects Index
      headline reads this so it can never disagree with the calculator's. */
  function clientBillOf(p, catalog) {
    const out = { fee: 0, broker: 0, brokerOnTop: false, pass: 0, passCost: 0, total: 0, fteMonths: 0, imported: false };
    if (!p) return out;
    const round2 = (n) => Math.round(n * 100) / 100;
    out.imported = !!(p.source && p.source.importedByMonth && !p.source.reconciled);
    let fee = 0;
    if (out.imported) {
      fee = (monthlySeries(p, catalog) || []).reduce((a, s) => a + (s.amount || 0), 0);
    } else {
      const fin = projectFinancials(p, r => getTierRateFromCatalog(r, catalog, p));
      // projectFinancials folds the pass-through markup into its net; that markup
      // is already inside out.pass below, so take it back out here or the index
      // counts it twice (JPMC 270P 2027: $500,000 billed showed as $707,604).
      fee = (fin.net || 0) - (fin.passThroughMarkup || 0); out.fteMonths = fin.fteMonths || 0;
    }
    const fs = (p.assumptions && p.assumptions.feeShare) || {};
    const pct = fs.enabled ? (parseFloat(fs.pct) || 0) : 0;
    out.brokerOnTop = fs.mode === 'ontop';
    const ptm = passThroughMonths(p);
    out.pass = round2(ptm.clientTotal || 0);
    out.broker = round2((fee + (fs.onPassThrough ? (ptm.shareBaseTotal || 0) : 0)) * pct / 100);   // on pass-through too only when the project opts in
    // A pass-through line the leader ticked "fee share" is a share going out, not a vendor cost.
    let vendor = 0, shareOut = 0;
    (ptm.lines || []).forEach(L => { const c = Object.values(L.costByMonth || {}).reduce((a, b) => a + b, 0); if (L.feeShare) shareOut += c; else vendor += c; });
    out.passCost = round2(vendor);
    out.shareOut = round2(shareOut);
    out.broker = round2(out.broker + shareOut);
    out.fee = round2(fee);
    out.total = round2(fee + (out.brokerOnTop ? out.broker : 0) + out.pass);
    return out;
  }

  /** Reporting view of a project's pass-through lines: one entry per line
      with its label as typed on the calculator (the vendor, the co-PM, the
      party a fixed fee share goes to), client-billed and vendor-cost by
      month on unpadded 'YYYY-M' keys, the way the projections rows key
      their months. Never changes an input — it only names what is there. */
  function passThroughLines(p) {
    const ptm = passThroughMonths(p);
    return (ptm.lines || []).map((L, i) => {
      const client = {}, cost = {};
      const unpad = (ym) => { const [y, m] = ym.split('-').map(Number); return y + '-' + m; };
      Object.keys(L.clientByMonth || {}).forEach(ym => { const k = unpad(ym); client[k] = (client[k] || 0) + L.clientByMonth[ym]; });
      Object.keys(L.costByMonth || {}).forEach(ym => { const k = unpad(ym); cost[k] = (cost[k] || 0) + L.costByMonth[ym]; });
      return { id: L.id, label: L.label || ('line ' + (i + 1)), mode: L.mode, managed: !!L.managed, feeShare: !!L.feeShare, client, cost,
               clientTotal: Object.values(client).reduce((a, b) => a + b, 0), costTotal: Object.values(cost).reduce((a, b) => a + b, 0) };
    });
  }

  function financialsInputsHash(p) {
    const a = p.assumptions || {};
    const sig = JSON.stringify({
      t: p.timeline,
      ph: (p.phases || []).map(x => [x.id, x.length]),
      as: [a.hrsPerMo, a.escalation, a.industryAdj, a.discount, a.rateLock, a.billingMode, a.catalogBaseYear,
           a.feeShare && a.feeShare.enabled, a.feeShare && a.feeShare.pct, a.feeShare && a.feeShare.mode, a.feeShare && !!a.feeShare.onPassThrough],
      r: (p.roles || []).map(r => [r.titleId, r.tierId, r.rateSource, r.contractedRate, r.groupId,
           r.fte, r.fteMonthly]),
      pt: (p.passthrough && p.passthrough.enabled) ? (p.passthrough.lines || []).map(l =>
           [l.label, l.cost, l.markupPct, l.mode, l.monthly]) : 0,
    });
    // djb2 → short hex
    let h = 5381; for (let i = 0; i < sig.length; i++) h = ((h << 5) + h + sig.charCodeAt(i)) | 0;
    return (h >>> 0).toString(16);
  }

  /** Compute the full derived waterfall + by-month + by-group for a project.
      Fully MONTH-CANONICAL: one month-aware loop honors per-month FTE overrides
      (phase FTE is the fallback), so totals, byGroup and byMonth always agree —
      including when a change order staffs specific months. Returns null if it
      can't be priced. */
  function computeFinancials(p, catalog) {
    if (!p || !p.roles || !p.phases || !catalog) return null;
    const hrs = p.assumptions?.hrsPerMo || PRICING_HOURS_PER_MONTH;
    const esc = (p.assumptions?.escalation || 0) / 100;
    const baseYear = p.assumptions?.catalogBaseYear || catalog.baseYear || 2024;
    const startYear = p.timeline?.startYear || baseYear;
    const lockOn = !!p.assumptions?.rateLock;
    const discPct = (p.assumptions?.discount || 0) / 100;
    const round2 = (n) => Math.round(n * 100) / 100;

    const months = enumerateMonths(p.timeline);
    const byPhase = computeMonthsByPhase(p);
    const phaseOfMonth = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOfMonth[m.year + '-' + m.month] = ph.id; }));

    // Per-month effective discount. Normally the single global discount; after a
    // Rate Grid Reconciliation run a project carries a per-month override vector
    // (rateReconcile.byMonth: ym → discount) that holds each month's billing
    // constant when the underlying grid changes. Absent → identical to before.
    const reconMap = (p.rateReconcile && p.rateReconcile.byMonth) || null;
    const dFor = (ymKey) => (reconMap && reconMap[ymKey] != null) ? reconMap[ymKey] : discPct;

    let gross = 0, fteMonths = 0;
    // Accumulate GRID-VALUE (discount-independent) per month so a per-month
    // discount can be applied uniformly afterward: gU = unlocked gross, lRaw =
    // raw (pre-discount) rate-lock credit.
    const groupGU = {}, groupLRaw = {}, monthGU = {}, monthLRaw = {};
    const groupMonthGU = {}, groupMonthLRaw = {};
    p.roles.forEach(r => {
      const { base, anchorYear } = resolveRoleRate(r, catalog, p);
      months.forEach(m => {
        const mk = m.year + '-' + m.month;
        const phId = phaseOfMonth[mk];
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : (r.fte?.[phId] || 0)) / 100;
        if (!fte) return;
        fteMonths += fte;                                  // each month = one FTE-month unit
        if (!base) return;
        const unlocked = base * Math.pow(1 + esc, m.year - anchorYear);
        const locked = base * Math.pow(1 + esc, startYear - anchorYear);
        const g = fte * unlocked * hrs;
        const lRaw = lockOn ? Math.max(0, (unlocked - locked) * fte * hrs) : 0;
        gross += g;
        const grp = r.groupId || 'core';
        const ymKey = m.year + '-' + String(m.month).padStart(2, '0');
        groupGU[grp] = (groupGU[grp] || 0) + g;
        groupLRaw[grp] = (groupLRaw[grp] || 0) + lRaw;
        monthGU[ymKey] = (monthGU[ymKey] || 0) + g;
        monthLRaw[ymKey] = (monthLRaw[ymKey] || 0) + lRaw;
        (groupMonthGU[grp] = groupMonthGU[grp] || {})[ymKey] = (groupMonthGU[grp][ymKey] || 0) + g;
        (groupMonthLRaw[grp] = groupMonthLRaw[grp] || {})[ymKey] = (groupMonthLRaw[grp][ymKey] || 0) + lRaw;
      });
    });
    if (!(gross > 0) && !(p.passthrough && p.passthrough.enabled && (p.passthrough.lines || []).some(l => (parseFloat(l.cost) || 0) > 0))) return null;   // nothing priced & no pass-through — don't freeze $0

    // Apply the (per-month) discount to grid values → net, credit, discount, monthNet.
    const monthNet = {};
    let lock = 0, discount = 0;
    Object.keys(monthGU).forEach(ym => {
      const d = dFor(ym), gU = monthGU[ym], lR = monthLRaw[ym] || 0;
      monthNet[ym] = (gU - lR) * (1 - d);           // held constant by the reconcile vector
      lock += lR * (1 - d);
      discount += gU * d;
    });
    const net = gross - lock - discount;
    const byGroup = Object.keys(groupGU).map(grp => {
      const gm = groupMonthGU[grp] || {}, lm = groupMonthLRaw[grp] || {};
      let gnet = 0;
      Object.keys(gm).forEach(ym => { gnet += (gm[ym] - (lm[ym] || 0)) * (1 - dFor(ym)); });
      return { group: grp, net: round2(gnet) };
    });
    const feeSharePct = (p.assumptions?.feeShare && p.assumptions.feeShare.enabled)
      ? (parseFloat(p.assumptions.feeShare.pct) || 0) : 0;
    const feeShareMode = (p.assumptions?.feeShare && p.assumptions.feeShare.mode === 'ontop') ? 'ontop' : 'offtop';
    const fsFrac = feeSharePct / 100;
    const fsOnPT = !!(p.assumptions?.feeShare && p.assumptions.feeShare.enabled && p.assumptions.feeShare.onPassThrough);

    // ---- Pass-through / principal billing (vendor cost billed THROUGH Savills) ----
    // Not fee: the COST flows straight out to the vendor; only the MARKUP is Savills
    // revenue. Walled off from discount / rate-lock / escalation. One rule for
    // every reader — passThroughMonths() — so the calculator, the projections
    // and this snapshot can never disagree about a pass-through month.
    const ptm = passThroughMonths(p);
    const passClientM = ptm.client, passCostM = ptm.cost, passMarkM = ptm.markup;
    const ptCostTotal = round2(ptm.costTotal);
    const ptMarkupTotal = round2(ptm.markupTotal);
    const ptClientTotal = round2(ptm.clientTotal);   // what the client is billed for pass-through (through Savills)

    // Materialized monthly billing series — read directly by Revenue Projections / Studio
    // (no re-derivation downstream). invoice = TOTAL the CLIENT is billed (fee on-top grossed
    // up + pass-through billed through Savills); broker = referral cut; net = Savills fee before
    // broker; passCost = vendor cost (flows out); passMarkup = Savills margin on pass-through.
    const ymUnion = Array.from(new Set([...Object.keys(monthNet), ...Object.keys(passClientM)])).sort();
    const byMonth = ymUnion.map(ym => {
      const n = round2(monthNet[ym] || 0);
      const passCost = round2(passCostM[ym] || 0);
      const passMarkup = round2(passMarkM[ym] || 0);
      const passClient = round2(passClientM[ym] || 0);
      // The fee share is taken on the fee — and, when the project opts in
      // (feeShare.onPassThrough), on the whole pass-through billed through
      // Savills too — the checkbox decides.
      const brokerFee = round2(n * fsFrac);
      const broker = round2(brokerFee + (fsOnPT ? round2(ptm.shareBase[ym] || 0) * fsFrac : 0));
      const feeInvoice = round2(feeShareMode === 'ontop' ? n + broker : n);
      const invoice = round2(feeInvoice + passClient);
      // Savills revenue this month = fee revenue (mode-aware) + pass-through markup.
      const feeRev = feeShareMode === 'ontop' ? n : round2(n - broker);
      const revenue = round2(feeRev + passMarkup);
      return { ym, net: n, broker, brokerFee, feeInvoice, passCost, passMarkup, passClient, invoice, revenue };
    });

    const feeShare = round2((net + (fsOnPT ? round2(ptm.shareBaseTotal || 0) : 0)) * fsFrac);   // broker $ — same in both modes; on pass-through too only when the project opts in
    // off-top: broker comes OUT of the fee (Savills keeps net−broker; client pays net).
    // on-top:  broker is added ON (Savills keeps net; client is billed net+broker).
    const feeClientBill = round2(feeShareMode === 'ontop' ? net + feeShare : net);
    const feeRevenue = round2(feeShareMode === 'ontop' ? net : net - feeShare);
    const clientBill = round2(feeClientBill + ptClientTotal);          // TOTAL client contract value
    const revenue = round2(feeRevenue + ptMarkupTotal);               // Savills net revenue

    // NTE: pass-through sits INSIDE the ceiling — the client-facing planned total
    // (fee net + pass-through client billing) is what the cap governs.
    const feeBasis = (p.assumptions?.feeBasis === 'nte') ? 'nte' : 'fixed';
    const nteCeiling = round2(parseFloat(p.assumptions?.nteCeiling) || 0);
    const nteBase = round2(net + ptClientTotal);
    const overCeiling = feeBasis === 'nte' && nteCeiling > 0 && nteBase > nteCeiling + 0.005;

    return {
      computedAt: new Date().toISOString(),
      engineVersion: ENGINE_VERSION,
      basis: 'booked',
      feeBasis,
      nteCeiling,
      overCeiling,
      gross: round2(gross),
      rateLockCredit: round2(lock),
      discount: round2(discount),
      net: round2(net),
      feeSharePct,
      feeShareMode,
      feeShare,
      clientBill,
      revenue,
      passThroughCost: ptCostTotal,
      passThroughMarkup: ptMarkupTotal,
      passThroughClient: ptClientTotal,
      feeClientBill,
      feeRevenue,
      fteMonths: Math.round(fteMonths * 100) / 100,
      byGroup,
      byMonth,
    };
  }

  /** On save: snapshot the financials. Fixed-fee booked records freeze (first
      time) and mark stale on later drift. NTE booked records auto-restamp every
      save — the ceiling is the contract, the monthly forecast is meant to flex. */
  function maybeSnapshotFinancials(record) {
    const status = record.project && record.project.status;
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!catalog || !catalog.hydrated) return;          // rates not loaded → can't price
    const hash = financialsInputsHash(record);
    if (!BOOKED_STATUSES.has(status)) {
      // Pursuit: keep a LIVE materialized series so downstream views read (not re-derive).
      // Refreshes every save; never frozen, never stale.
      const fin = computeFinancials(record, catalog);
      if (fin) { fin.inputsHash = hash; fin.stale = false; fin.basis = 'live'; record.financials = fin; }
      else record.financials = null;                    // nothing priced yet → fall back to live compute
      return;
    }
    const isNTE = (record.assumptions && record.assumptions.feeBasis) === 'nte';
    if (isNTE) {
      // Auto-restamp: the forecast tracks the current allocations; never stale.
      const fin = computeFinancials(record, catalog);
      if (fin) { fin.inputsHash = hash; fin.stale = false; record.financials = fin; }
      return;
    }
    if (!record.financials) {
      const fin = computeFinancials(record, catalog);
      if (fin) { fin.inputsHash = hash; fin.stale = false; record.financials = fin; }
    } else if (record.financials.inputsHash !== hash) {
      record.financials.stale = true;                   // diverged — prompt re-stamp / change order
    }
  }

  /** Explicit re-stamp (e.g. an approved change order) — refreshes the frozen
      figures to the current inputs and clears `stale`. */
  function restampFinancials(id) {
    assertWritable();
    const db = readDb();
    const r = db.projects[id];
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!r || !catalog) return null;
    const fin = computeFinancials(r, catalog);
    if (!fin) return null;
    fin.inputsHash = financialsInputsHash(r);
    fin.stale = false;
    r.financials = fin;
    /* A restamp is an edit: move updatedAt on (strictly, like saveProject) so
       the Box merge, which keeps the newer copy per project, carries it over a
       copy that still says stale, and so an open editor can take it as its new
       concurrency base. */
    { let ts = new Date().toISOString();
      const prevTs = r.updatedAt || '';
      if (prevTs && ts <= prevTs) ts = new Date(new Date(prevTs).getTime() + 1).toISOString();
      r.updatedAt = ts; }
    writeDb(db);
    return r;
  }

  /* ============================================================
     CHANGE ORDERS — amendments to a booked contract.
     ------------------------------------------------------------
     Model: original contract + Σ approved change orders = revised
     contract. Each CO is a LINKED record (its own row), forked as a
     full copy of the running revised scope, edited to the new total,
     and frozen on approval. The CO's *value* is the incremental net
     vs. the contract it forked from (can be negative = de-scope).
       • CO amends the PARENT's Salesforce ID (no new SF project).
       • Incremental scope — the baseline curve is never reset; the CO
         delta naturally starts wherever the months differ.
       • Per-month is canonical on a CO (phase FTE expanded to months).
       • Only APPROVED (booked + snapshotted) COs roll into the revised
         contract.
     ============================================================ */
  const MON3 = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  function monYearLabel(d) { return MON3[d.getMonth()] + ' ' + d.getFullYear(); }

  function isChangeOrder(p) { return !!(p && p.changeOrder && p.changeOrder.parentId); }
  /* Walks the book once and sorts only the children it finds. It used to go
     through listProjects(), which copies and date-sorts the WHOLE book, and
     Projects Index calls this once per row, so the page slowed with the
     square of the book. The order is the same as before: CO number, and for
     two with the same number, most recently updated first. */
  function childChangeOrders(parentId) {
    const all = readDb().projects, out = [];
    for (const id in all) {
      const p = all[id];
      if (p && !p._deleted && isChangeOrder(p) && p.changeOrder.parentId === parentId) out.push(p);
    }
    return out.sort((a, b) => ((a.changeOrder.coNumber || 0) - (b.changeOrder.coNumber || 0))
      || (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }
  function approvedChangeOrders(parentId) {
    return childChangeOrders(parentId).filter(co =>
      isApprovedChangeOrder(co));
  }
  function isApprovedChangeOrder(co) {
    return BOOKED_STATUSES.has(co.project && co.project.status) && !!co.financials && !co.financials.stale;
  }
  /** parentId → approved change orders, built in one pass. Pages that walk
      every project use this instead of approvedChangeOrders(id) per row,
      which re-scanned the whole book for each parent. */
  function approvedChangeOrdersIndex() {
    const idx = {};
    listProjects().forEach(p => {
      if (!isChangeOrder(p) || !isApprovedChangeOrder(p)) return;
      (idx[p.changeOrder.parentId] = idx[p.changeOrder.parentId] || []).push(p);
    });
    Object.keys(idx).forEach(k => idx[k].sort((a, b) => (a.changeOrder.coNumber || 0) - (b.changeOrder.coNumber || 0)));
    return idx;
  }

  /** Expand every role's phase FTE into explicit per-month values, so a CO is
      edited and diffed at month granularity (phase becomes a rollup). */
  function expandRolesToMonthly(p) {
    const byPhase = computeMonthsByPhase(p);
    const phaseOfMonth = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOfMonth[m.year + '-' + m.month] = ph.id; }));
    const months = enumerateMonths(p.timeline);
    (p.roles || []).forEach(r => {
      const fm = r.fteMonthly || {};
      months.forEach(m => {
        const mk = m.year + '-' + m.month;
        if (fm[mk] == null) {
          const phId = phaseOfMonth[mk];
          fm[mk] = (r.fte && r.fte[phId]) || 0;
        }
      });
      r.fteMonthly = fm;
    });
  }

  /** A {ym: net} map from a financials byMonth array. */
  function byMonthMap(fin) {
    const out = {};
    (fin && fin.byMonth || []).forEach(x => { out[x.ym] = x.net; });
    return out;
  }

  /** The revised contract = baseline (parent's frozen contract) + Σ approved CO
      deltas. Returns totals + a per-CO ledger + the combined byMonth curve. */
  function revisedContract(parentId) {
    const parent = getProject(parentId);
    const baseFin = parent && parent.financials;
    const baselineNet = (baseFin && baseFin.net) || 0;
    const curve = byMonthMap(baseFin || {});
    const cos = approvedChangeOrders(parentId);
    let coNetSum = 0;
    const ledger = cos.map(co => {
      const d = changeOrderDelta(co);
      coNetSum += d.net;
      d.byMonth.forEach(x => { curve[x.ym] = (curve[x.ym] || 0) + x.net; });
      return { id: co.id, coNumber: co.changeOrder.coNumber, coDate: co.changeOrder.coDate, net: d.net, status: co.project.status };
    });
    const byMonth = Object.keys(curve).sort().map(ym => ({ ym, net: Math.round(curve[ym] * 100) / 100 }));
    return {
      parentId, baselineNet,
      coNetSum: Math.round(coNetSum * 100) / 100,
      revisedNet: Math.round((baselineNet + coNetSum) * 100) / 100,
      coCount: cos.length, ledger, byMonth,
    };
  }

  /** A compact roster snapshot (id → role identity + total FTE-months) for diffing. */
  function rosterSnapshot(p) {
    const months = enumerateMonths(p.timeline);
    const byPhase = computeMonthsByPhase(p);
    const phaseOfMonth = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOfMonth[m.year + '-' + m.month] = ph.id; }));
    const out = {};
    (p.roles || []).forEach(r => {
      let fteMonths = 0;
      months.forEach(m => {
        const mk = m.year + '-' + m.month;
        fteMonths += ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : (r.fte?.[phaseOfMonth[mk]] || 0)) / 100;
      });
      out[r.id] = {
        titleId: r.titleId, tierId: r.tierId, rateSource: r.rateSource,
        contractedRate: r.contractedRate,
        resource: r.resource || '', projectRole: r.projectRole || '',
        fteMonths: Math.round(fteMonths * 100) / 100,
      };
    });
    return out;
  }

  /** Role-level diff of a CO vs. its frozen baseline roster: added / removed /
      changed (rate or FTE-months). Drives the differences-only panel. */
  function changeOrderRoleDiff(co) {
    const base = (co.changeOrder && co.changeOrder.baselineRoster) || {};
    return rosterDiff(base, rosterSnapshot(co));
  }

  /** The incremental value of a CO vs. the contract it forked from. The CO side
      is computed LIVE (so the delta updates as you edit a draft CO); the baseline
      it's compared to was frozen onto the CO at fork time. */
  function changeOrderDelta(co) {
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    const coFin = (co.financials && !co.financials.stale) ? co.financials
      : (catalog ? computeFinancials(co, catalog) : null);
    const baseMap = (co.changeOrder && co.changeOrder.baselineByMonth) || {};
    const coMap = byMonthMap(coFin || {});
    const baselineNet = (co.changeOrder && co.changeOrder.baselineNet) || 0;
    const coNet = (coFin && coFin.net) || 0;
    const yms = new Set([...Object.keys(baseMap), ...Object.keys(coMap)]);
    const byMonth = [...yms].sort().map(ym => ({ ym, net: Math.round(((coMap[ym] || 0) - (baseMap[ym] || 0)) * 100) / 100 }))
      .filter(x => Math.abs(x.net) > 0.005);
    return {
      net: Math.round((coNet - baselineNet) * 100) / 100,
      effectiveYM: byMonth.length ? byMonth[0].ym : null,
      byMonth,
    };
  }

  /** Fork a change order from a booked parent (or its latest approved CO). The
      CO is a full, month-canonical copy of the running revised scope, named
      "{Parent} — CHANGE ORDER n (Mon YYYY)", sharing the parent's Salesforce ID,
      with the prior contract frozen onto it as the diff baseline. */
  function createChangeOrder(parentId) {
    assertWritable();
    const db = readDb();
    const parent = db.projects[parentId];
    if (!parent) return { error: 'Parent project not found.' };
    if (!BOOKED_STATUSES.has(parent.project && parent.project.status) || !parent.financials) {
      return { error: 'A change order can only amend a booked project that has a frozen contract.' };
    }
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (!catalog || !catalog.hydrated) return { error: 'Rate card not loaded — cannot price the change order yet.' };

    const approved = approvedChangeOrders(parentId);
    const forkFrom = approved.length ? approved[approved.length - 1] : parent;
    const prior = revisedContract(parentId);          // contract value BEFORE this CO
    const coNumber = childChangeOrders(parentId).reduce((m, co) => Math.max(m, co.changeOrder.coNumber || 0), 0) + 1;
    const now = new Date();

    const clone = JSON.parse(JSON.stringify(forkFrom));
    delete clone.financials; delete clone.createdAt; delete clone.updatedAt;
    const baseName = (parent.project && parent.project.name || 'Project').replace(/ — CHANGE ORDER.*$/, '');
    clone.id = 'co_' + Math.random().toString(36).slice(2, 11);
    clone.project = Object.assign({}, clone.project, {
      name: `${baseName} — CHANGE ORDER ${coNumber} (${monYearLabel(now)})`,
      status: 'draft',
      salesforceId: (parent.project && parent.project.salesforceId) || '',   // amend the parent's SF ID
      intakeSent: false,
    });
    clone.changeOrder = {
      parentId,
      coNumber,
      coDate: now.toISOString().slice(0, 10),
      baselineNet: prior.revisedNet,
      baselineByMonth: prior.byMonth.reduce((o, x) => { o[x.ym] = x.net; return o; }, {}),
      baselineRoster: rosterSnapshot(forkFrom),       // for the differences-only diff
    };
    expandRolesToMonthly(clone);                       // per-month canonical
    clone.createdAt = clone.updatedAt = now.toISOString();
    db.projects[clone.id] = clone;
    writeDb(db);
    logActivity('co-create', clone.id, {
      name: (clone.project && clone.project.name) || '', client: (clone.project && clone.project.client) || '',
      parentId: (clone.source && clone.source.parentId) || (clone.changeOrder && clone.changeOrder.parentId) || null,
    });
    return { ok: true, co: clone };
  }

  /** Change orders are retired: extra scope is a separate project. This turns
      a linked change-order record into one — the record keeps everything
      (staffing, timeline, frozen figures, history) and only loses the link,
      remembering the parent as `project.amendsId` so the family still reads
      together. The auto name "{Parent} — CHANGE ORDER n (Mon YYYY)" becomes
      the team's own convention, "{Parent} - CO 0n". An APPROVED change order
      is priced as the whole revised scope, so the caller warns that it must
      be re-priced to just the added scope or the parent counts twice. */
  function detachChangeOrder(id) {
    assertWritable();
    const db = readDb();
    const co = db.projects[id];
    if (!co || !isChangeOrder(co)) return { error: 'Not a change order.' };
    const parentId = co.changeOrder.parentId;
    const parent = db.projects[parentId];
    const wasApproved = isApprovedChangeOrder(co);
    const n = co.changeOrder.coNumber;
    co.project = co.project || {};
    const m = /^(.*) — CHANGE ORDER (\d+) \(.*\)$/.exec(co.project.name || '');
    if (m) co.project.name = m[1] + ' - CO ' + String(m[2]).padStart(2, '0');
    co.project.amendsId = parentId;
    delete co.changeOrder;
    co.updatedAt = new Date().toISOString();
    writeDb(db);
    logActivity('co-detach', co.id, {
      name: co.project.name || '', client: co.project.client || '',
      parent: (parent && parent.project && parent.project.name) || parentId, coNumber: n, wasApproved,
    });
    return { ok: true, record: co, parentId, wasApproved };
  }

  /** Roll up projects by client: contract + revised + CO count. Parents only
      (COs fold into their parent's revised total). */
  function clientRollup(projects, feeOf) {
    const list = (projects || listProjects()).filter(p => !isChangeOrder(p));
    const byClient = {};
    list.forEach(p => {
      const c = (p.project && p.project.client) || '—';
      const rc = revisedContract(p.id);
      // Baseline net = frozen snapshot if present, else compute live via the
      // supplied resolver (handles imported-by-month + never-booked projects,
      // which carry no financials snapshot). Revised = baseline + Σ CO deltas.
      let baseline = (p.financials && p.financials.net);
      if (!baseline && typeof feeOf === 'function') { try { baseline = feeOf(p); } catch (e) {} }
      baseline = baseline || 0;
      const b = byClient[c] || (byClient[c] = { client: c, projects: 0, baseline: 0, revised: 0, coCount: 0 });
      b.projects++;
      b.baseline += baseline;
      b.revised += baseline + (rc.coNetSum || 0);
      b.coCount += rc.coCount;
    });
    return Object.values(byClient).map(b => ({
      ...b,
      baseline: Math.round(b.baseline * 100) / 100,
      revised: Math.round(b.revised * 100) / 100,
    })).sort((a, b) => b.revised - a.revised);
  }

  /** Per-calendar-month invoice series for a project — the amount billed each
      month, respecting billing mode (flatline = even net/months; phase = net
      accrued that month). Returns [{ year, month, amount }]. `catalog` is the
      rates catalog (window.RATES_CATALOG). */
  function monthlySeries(p, catalog, opts) {
    if (!p || !p.roles || !p.phases || !p.timeline) return [];
    const months = enumerateMonths(p.timeline);
    if (!months.length) return [];
    const slFilter = opts && opts.serviceLine;
    // Imported projects: the monthly $ from the source sheet is canonical and
    // stays locked (so projections never move as staffing is built) until the
    // project is explicitly reconciled. Not sliced by service line.
    const imp = p.source && p.source.importedByMonth;
    /* The imported monthly $ is a STARTING POINT. Building staffing keeps it
       (that is the bridge-to-the-import workflow, ended by an explicit
       reconcile), but entering a pass-through line is a different edit: the
       line IS the number, and the import steps aside — it used to keep
       winning, and to drop any imported month outside the timeline on the
       floor. Records that still ride the import show every imported month,
       timeline or not: it is the only figure they have. */
    const untouched = !ptActive(p);
    if (imp && untouched && !slFilter && !(p.source && p.source.reconciled)) {
      /* Locked against staffing, not against people. An override is someone
         saying "this month is X"; a slip is Finance saying it moved. Both
         used to be painted on the grid and then silently not applied. */
      const keys = new Set(months.map(m => m.year + '-' + m.month));
      const extra = Object.keys(imp).filter(k => !keys.has(k) && (+imp[k] || 0)).map(k => { const [y, mm] = k.split('-').map(Number); return { year: y, month: mm }; });
      const all = months.concat(extra).sort((a, b) => a.year - b.year || a.month - b.month);
      return applyOverrides(all.map(m => ({ year: m.year, month: m.month, amount: +imp[m.year + '-' + m.month] || 0 })), p, slFilter, opts && opts.raw);
    }
    // Which group ids are in the requested service line (if filtering)
    let allowedGroups = null;
    if (slFilter) {
      allowedGroups = new Set((p.groups || []).filter(g => serviceLinesOfGroup(g).includes(slFilter)).map(g => g.id));
    }
    const roles = slFilter ? (p.roles || []).filter(r => allowedGroups.has(r.groupId)) : (p.roles || []);
    const hrs = p.assumptions?.hrsPerMo || PRICING_HOURS_PER_MONTH;
    const esc = (p.assumptions?.escalation || 0) / 100;
    const startYear = p.timeline?.startYear || (p.assumptions?.catalogBaseYear || 2024);
    const lockOn = !!p.assumptions?.rateLock;
    const discPct = (p.assumptions?.discount || 0) / 100;

    const byPhase = computeMonthsByPhase(p);
    const phaseOfMonth = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOfMonth[m.year + '-' + m.month] = ph.id; }));

    let totalGross = 0, totalLock = 0;
    const rows = months.map(m => {
      const phId = phaseOfMonth[m.year + '-' + m.month];
      let gross = 0, lockC = 0;
      roles.forEach(r => {
        const mk = m.year + '-' + m.month;
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null ? r.fteMonthly[mk] : (r.fte?.[phId] || 0)) || 0) / 100;
        if (!fte) return;
        const { base, anchorYear } = resolveRoleRate(r, catalog, p);
        if (!base) return;
        const unlocked = base * Math.pow(1 + esc, m.year - anchorYear);
        const locked = base * Math.pow(1 + esc, startYear - anchorYear);
        // Published (unlocked) gross; Rate Lock surfaces once as lockC below.
        gross += fte * unlocked * hrs;
        if (lockOn) lockC += Math.max(0, (unlocked - locked) * fte * hrs) * (1 - discPct);
      });
      totalGross += gross; totalLock += lockC;
      return { year: m.year, month: m.month, gross, lockC };
    });
    const net = totalGross - totalLock - totalGross * discPct;

    if ((p.assumptions?.billingMode) === 'flatline') {
      // Flatline distributes the project's net evenly; a service-line slice gets
      // its proportional share of each flat month.
      const flat = months.length ? net / months.length : 0;
      if (!slFilter) return applyOverrides(rows.map(r => ({ year: r.year, month: r.month, amount: flat })), p, slFilter, opts && opts.raw);
      const sliceGross = totalGross || 1;
      return rows.map(r => ({ year: r.year, month: r.month, amount: flat * (r.gross / sliceGross) }));
    }
    let series = rows.map(r => ({ year: r.year, month: r.month, amount: r.gross * (1 - discPct) - r.lockC }));
    return applyOverrides(series, p, slFilter, opts && opts.raw);
  }

  /* ============================================================
     RATE GRID RECONCILIATION
     ------------------------------------------------------------
     One-time batch: ingest a NEW rate grid and, per project, solve a
     per-MONTH reconciling discount so every frozen monthly billing figure
     (financials.byMonth[].net) holds EXACTLY against the new rack rates.
     The project total falls out as the sum of held months. Dry-run first;
     commit snapshots a version, writes the per-month vector, and re-stamps
     (billing unchanged). Floor breaches / uplifts / unsolvable months are
     FLAGGED, never auto-changed. */
  function reconcileTierFloor(newCat, role, p) {
    const title = newCat?.titles?.find(t => t.id === role.titleId);
    if (!title) return null;
    const tier = title.tiers.find(x => x.id === role.tierId)
      || title.tiers.find(x => x.id === 'mid') || title.tiers[0];
    return tier ? (tier.costFloor ?? null) : null;
  }
  /** Dry-run: reconcile ONE project to `newCat`. Returns per-month rows + flags. */
  function reconcileToGrid(p, newCat) {
    const fin = p.financials;
    if (!fin || !Array.isArray(fin.byMonth) || !fin.byMonth.length)
      return { status: 'no-frozen', reason: 'No frozen billing series — book/stamp the project first.' };
    if (p.source && p.source.importedByMonth && !(p.roles || []).length)
      return { status: 'no-grid', reason: 'Imported $ with no staffing — not grid-priced.' };
    const frozen = {}; fin.byMonth.forEach(x => { frozen[x.ym] = x.net; });
    const hrs = p.assumptions?.hrsPerMo || PRICING_HOURS_PER_MONTH;
    const esc = (p.assumptions?.escalation || 0) / 100;
    const startYear = p.timeline?.startYear || (p.assumptions?.catalogBaseYear || 2024);
    const lockOn = !!p.assumptions?.rateLock;
    const months = enumerateMonths(p.timeline);
    const byPhase = computeMonthsByPhase(p);
    const phaseOfMonth = {};
    (p.phases || []).forEach(ph => (byPhase[ph.id] || []).forEach(m => { phaseOfMonth[m.year + '-' + m.month] = ph.id; }));
    // New-grid gross (unlocked) + raw lock per month; plus floor watch per role/month.
    const newGU = {}, newLRaw = {}; const flags = [];
    p.roles.forEach(r => {
      const { base, anchorYear } = resolveRoleRate(r, newCat, p);
      const floor = reconcileTierFloor(newCat, r, p);
      months.forEach(m => {
        const mk = m.year + '-' + m.month;
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : (r.fte?.[phaseOfMonth[mk]] || 0)) / 100;
        if (!fte || !base) return;
        const ym = m.year + '-' + String(m.month).padStart(2, '0');
        const unlocked = base * Math.pow(1 + esc, m.year - anchorYear);
        const locked = base * Math.pow(1 + esc, startYear - anchorYear);
        newGU[ym] = (newGU[ym] || 0) + fte * unlocked * hrs;
        newLRaw[ym] = (newLRaw[ym] || 0) + (lockOn ? Math.max(0, (unlocked - locked) * fte * hrs) : 0);
        r.__floorYm = floor;   // stash for post-discount check below
      });
    });
    const round2 = (n) => Math.round(n * 100) / 100;
    const round4 = (n) => Math.round(n * 10000) / 10000;
    const vector = {}; const rows = []; let heldTot = 0, frozenTot = 0;
    const yms = Array.from(new Set([...Object.keys(frozen), ...Object.keys(newGU)])).sort();
    yms.forEach(ym => {
      const fN = round2(frozen[ym] || 0);
      const base = (newGU[ym] || 0) - (newLRaw[ym] || 0);   // new-grid net base at 0% discount
      frozenTot += fN;
      let d = null, held = fN, note = '';
      if (base <= 0.005) {
        if (Math.abs(fN) > 0.005) { note = 'unsolvable'; flags.push({ ym, type: 'unsolvable', detail: `frozen $${fN.toFixed(0)} but new grid prices $0 this month` }); held = 0; }
      } else {
        const dRaw = 1 - fN / base;            // FULL precision — penny-exact on recompute
        d = dRaw;
        vector[ym] = dRaw;
        if (dRaw < 0) flags.push({ ym, type: 'uplift', detail: `new grid lower — needs ${(dRaw * 100).toFixed(1)}% uplift to hold` });
      }
      heldTot += held;
      rows.push({ ym, frozenNet: fN, newBase: round2(base), discount: d == null ? null : round4(d), held: round2(held), delta: round2(held - fN) });
    });
    // Floor watch: with the solved per-month discount, is any role below the new floor?
    p.roles.forEach(r => {
      const { base, anchorYear } = resolveRoleRate(r, newCat, p);
      const floor = reconcileTierFloor(newCat, r, p);
      if (!base || floor == null) return;
      months.forEach(m => {
        const mk = m.year + '-' + m.month;
        const fte = ((r.fteMonthly && r.fteMonthly[mk] != null) ? r.fteMonthly[mk] : (r.fte?.[phaseOfMonth[mk]] || 0)) / 100;
        if (!fte) return;
        const ym = m.year + '-' + String(m.month).padStart(2, '0');
        const d = vector[ym]; if (d == null) return;
        const yr = lockOn ? startYear : m.year;
        const effRate = base * Math.pow(1 + esc, yr - anchorYear) * (1 - d);
        if (effRate < floor - 0.005) flags.push({ ym, type: 'floor', detail: `${r.role || r.titleId}: billed $${effRate.toFixed(0)}/hr < floor $${floor.toFixed(0)}` });
      });
    });
    return {
      status: 'ok',
      grid: newCat.source || 'new grid',
      rows, vector, flags,
      frozenTotal: round2(frozenTot), heldTotal: round2(heldTot),
      totalDelta: round2(heldTot - frozenTot),
      exceptions: flags.length,
    };
  }
  /** Commit a reconciliation: snapshot a version, store the per-month vector +
      grid tag, and re-stamp financials (billing held by the vector). */
  function commitReconcile(id, newCat, report) {
    assertWritable();
    const db = readDb();
    const r = db.projects[id];
    if (!r || !report || report.status !== 'ok') return null;
    writeDb(db);
    saveVersion(id, { note: `Pre-reconciliation snapshot (→ ${newCat.source || 'new grid'})`, auto: true });
    const r2 = readDb().projects[id];
    r2.rateReconcile = {
      grid: newCat.source || 'new grid',
      committedAt: new Date().toISOString(),
      byMonth: report.vector,
      exceptions: report.flags,
    };
    if (r2.assumptions) r2.assumptions.catalogSource = newCat.source || 'new grid';
    const fin = computeFinancials(r2, newCat);   // honors rateReconcile → billing holds
    if (fin) { fin.inputsHash = financialsInputsHash(r2); fin.stale = false; fin.basis = r2.financials?.basis || 'booked'; r2.financials = fin; }
    // Through saveProject, so it honours maintenance mode, stamps who saved,
    // validates, and records the field-level diff like every other write.
    saveProject(r2, { force: true });
    logActivity('reconcile-commit', id, {
      name: (r2.project && r2.project.name) || '', client: (r2.project && r2.project.client) || '',
    });
    return r2;
  }

  /** Reconciliation: imported $ vs. calculated $ (from current staffing) per
      month, with variance. Drives the calculator's side-by-side panel so
      allocations can be tuned to match the imported total without disturbing
      the (locked) projection numbers. */
  function reconcileImport(p, catalog) {
    const imp = p.source && p.source.importedByMonth;
    if (!imp) return null;
    const months = enumerateMonths(p.timeline);
    // Calculated series = what the staffing currently produces (ignores the
    // imported lock, so we can compare against it).
    const clone = JSON.parse(JSON.stringify(p));
    if (clone.source) delete clone.source.importedByMonth;   // force a real compute
    const calc = monthlySeries(clone, catalog) || [];
    const calcMap = {};
    calc.forEach(s => { calcMap[s.year + '-' + s.month] = s.amount; });
    let impTot = 0, calcTot = 0;
    const byMonth = months.map(m => {
      const k = m.year + '-' + m.month;
      const i = +imp[k] || 0, c = calcMap[k] || 0;
      impTot += i; calcTot += c;
      return { ym: k, year: m.year, month: m.month, imported: i, calculated: c, variance: c - i };
    });
    return { byMonth, importedTotal: impTot, calculatedTotal: calcTot, variance: calcTot - impTot, reconciled: !!(p.source && p.source.reconciled) };
  }

  /** Manual monthly overrides (set in Revenue Projections) replace the computed
      amount for that month. Stored as p.monthlyOverrides = { "YYYY-M": number }. */
  function applyOverrides(series, p, slFilter, raw) {
    if (slFilter || raw) return series;             // a slice, or a deliberately raw read
    const ov = p.monthlyOverrides;
    const withOv = !ov ? series : series.map(s => {
      const k = s.year + '-' + s.month;
      return (ov[k] != null && !isNaN(ov[k])) ? { ...s, amount: Number(ov[k]), overridden: true } : s;
    });
    return applySlips(withOv, p);
  }

  /* ============================================================
     REVENUE SLIPS — Finance moving money between months
     ------------------------------------------------------------
     When a close shows a month that was planned to bill and didn't —
     neither invoiced nor accrued — the fee is not lost, it is late.
     Reconciliation records that as a SLIP against the project: an
     amount, the month it should have billed, and the month it is now
     expected in.

     A slip MOVES money, it never creates or destroys it: the same
     figure comes off the from-month and lands on the to-month, so a
     project's total is identical before and after. That invariant is
     what makes this safe to let Finance write into a revenue leader's
     forecast at all, and it is asserted in the test suite.

     Slips stay OPEN until someone reconciles them, and every page
     that reads monthlySeries gets `slipOut` / `slipIn` flags on the
     affected months so an open slip shows in red wherever the
     forecast is read. Reconciling does not undo the move — the money
     really did shift — it just stops the shouting.
     ============================================================ */
  const slipYm = (y, m) => y + '-' + String(m).padStart(2, '0');
  function projectSlips(p) { return (p && p.revenueSlips) || []; }
  function openSlips(p) { return projectSlips(p).filter(s => !s.reconciled); }
  const changeKind = (s) => s.kind || 'slip';       // records written before adjustments existed

  /** Fold open AND reconciled slips into a monthly series. Both move money —
      reconciling is an acknowledgement, not a reversal — but only open ones
      raise a flag for the UI to paint. */
  function applySlips(series, p) {
    const changes = projectSlips(p);
    if (!changes.length) return series;
    const byKey = {};
    series.forEach(s => { byKey[slipYm(s.year, s.month)] = { ...s }; });
    changes.forEach(sl => {
      if (changeKind(sl) === 'adjust') {
        // A plan correction: Finance found the month should have been a
        // different figure. Changes the year's total — that is the point.
        const d = Number(sl.delta) || 0;
        const cell = byKey[sl.ym];
        if (!d || !cell) return;
        cell.amount += d;
        if (!sl.reconciled) cell.adjusted = (cell.adjusted || 0) + d;
        return;
      }
      const amt = Number(sl.amount) || 0;
      if (!amt) return;
      const from = byKey[sl.fromYm], to = byKey[sl.toYm];
      if (from) { from.amount -= amt; if (!sl.reconciled) { from.slipOut = (from.slipOut || 0) + amt; } }
      if (to) { to.amount += amt; if (!sl.reconciled) { to.slipIn = (to.slipIn || 0) + amt; } }
    });
    return series.map(s => byKey[slipYm(s.year, s.month)] || s);
  }

  /** Record a plan ADJUSTMENT: this month should have been a different number.
      Unlike a slip it changes the year — money is added or removed, not moved —
      and like a slip it stays open (red everywhere) until someone reconciles it. */
  function recordAdjustment(projectId, adj) {
    assertWritable();
    if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can adjust a project plan.');
    const db = readDb();
    const p = db.projects[projectId];
    if (!p) return null;
    p.revenueSlips = p.revenueSlips || [];
    const cu = getCurrentUser() || {};
    const idx = p.revenueSlips.findIndex(s => changeKind(s) === 'adjust' && s.ledgerKey === adj.ledgerKey && s.ym === adj.ym);
    const rec = {
      kind: 'adjust', ledgerKey: adj.ledgerKey || '', ym: adj.ym,
      delta: Number(adj.delta) || 0, was: Number(adj.was) || 0, now: Number(adj.now) || 0,
      note: adj.note || '', source: 'reconciliation', reconciled: false,
      at: new Date().toISOString(), by: cu.name || cu.username || 'admin',
    };
    if (idx >= 0) rec.id = p.revenueSlips[idx].id;
    else rec.id = 'adj_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (idx >= 0) p.revenueSlips[idx] = rec; else p.revenueSlips.push(rec);
    p.updatedAt = new Date().toISOString();
    writeDb(db);
    logActivity('plan-adjust', projectId, { ym: adj.ym, delta: rec.delta });
    return p;
  }

  /* ============================================================
     SCHEDULE SHIFT — moving the work, not just the money
     ------------------------------------------------------------
     A slip says the fee arrives later. Usually that is because the
     WORK is later, and until the schedule moves with it the roster
     still shows people booked in a month that earns nothing. This
     shifts a project's timeline by N months and carries the per-month
     staffing with it, so effort and revenue stay in step.

     Phase lengths are untouched — the shape of the job does not
     change, it just starts later, which is what "push it out two
     months" actually means.
     ============================================================ */
  function shiftSchedule(projectId, months) {
    assertWritable();
    if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can move a project schedule.');
    const n = parseInt(months, 10);
    if (!n) return null;
    const db = readDb();
    const p = db.projects[projectId];
    if (!p || !p.timeline) return null;
    const bump = (y, m) => { const d = new Date(y, (m - 1) + n, 1); return { year: d.getFullYear(), month: d.getMonth() + 1 }; };
    const st = bump(p.timeline.startYear, p.timeline.startMonth);
    const en = bump(p.timeline.endYear || p.timeline.startYear, p.timeline.endMonth || p.timeline.startMonth);
    p.timeline = { ...p.timeline, startYear: st.year, startMonth: st.month, endYear: en.year, endMonth: en.month };
    // Carry the month-level staffing with the dates, or a shifted schedule
    // would keep pointing its FTE at the months it just left.
    (p.roles || []).forEach(r => {
      if (!r.fteMonthly) return;
      const moved = {};
      Object.entries(r.fteMonthly).forEach(([k, v]) => {
        const [y, m] = k.split('-').map(Number);
        const t = bump(y, m);
        moved[t.year + '-' + t.month] = v;
      });
      r.fteMonthly = moved;
    });
    // Monthly billing overrides are keyed by month too.
    if (p.monthlyOverrides) {
      const mo = {};
      Object.entries(p.monthlyOverrides).forEach(([k, v]) => {
        const [y, m] = k.split('-').map(Number);
        const t = bump(y, m);
        mo[t.year + '-' + t.month] = v;
      });
      p.monthlyOverrides = mo;
    }
    p.scheduleShiftedAt = new Date().toISOString();
    p.updatedAt = p.scheduleShiftedAt;
    // The named-people allocation matrix (staff.json) lives in its own store
    // and does NOT move with the contract. Flag the project so the Staffing
    // page offers a one-click "shift the allocations too" until a human
    // applies or dismisses it. Repeated shifts accumulate.
    const shiftBy = (getRealIdentity() || getCurrentUser() || {}).username || '';
    const prevShift = p.staffingShiftPending;
    p.staffingShiftPending = { months: (prevShift ? +prevShift.months || 0 : 0) + n, at: p.scheduleShiftedAt, by: shiftBy };
    // The frozen snapshot is now describing the wrong months — restamp it.
    const catalog = (typeof window !== 'undefined') && window.RATES_CATALOG;
    if (catalog && catalog.hydrated) {
      const fin = computeFinancials(p, catalog);
      if (fin) { fin.inputsHash = financialsInputsHash(p); fin.stale = false; p.financials = fin; }
    } else if (p.financials) { p.financials.stale = true; }
    writeDb(db);
    logActivity('schedule-shift', projectId, { months: n, start: st.year + '-' + st.month });
    return p;
  }

  /** Clear the "shift the staffing allocations too" flag — called by the
      Staffing page after the allocations were moved, or dismissed. */
  function clearStaffingShift(projectId) {
    assertWritable();
    if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can clear a staffing-shift flag.');
    const db = readDb();
    const p = db.projects[projectId];
    if (!p || !p.staffingShiftPending) return false;
    delete p.staffingShiftPending;
    p.updatedAt = new Date().toISOString();
    writeDb(db);
    return true;
  }

  /** THE canonical monthly billing series — what every page should read.
      ------------------------------------------------------------------
      Freezing protects the PRICE, not the CALENDAR. A booked record's
      frozen snapshot is the authority on what the work is worth (immune to
      later rate-grid changes), but the month-by-month distribution stays
      live, because overrides, slips and adjustments are exactly the things
      that must show up after a record is booked. Reading the frozen
      byMonth raw — which Revenue Projections and the staffing dollars view
      both did — meant a monthly edit was recorded, flagged in red, and
      then displayed at its old value. */
  /** Canonical month key: ZERO-PADDED 'YYYY-MM'. This is the format used by
      financials.byMonth[].ym, changeOrderDelta().byMonth[].ym, the Clockify
      actuals keys in staff.json, and every ym helper in staff.js. The internal
      maps here are keyed on the unpadded 'YYYY-M' the live compute produces,
      so anything LEAVING this function gets normalized through here.
      (Profitability matched billingSeries' ym against a padded window set:
      months 1–9 never matched, so base contract revenue silently vanished
      while change-order dollars — already padded — landed. Don't emit raw.) */
  function padYM(k) {
    const i = String(k).indexOf('-');
    return String(k).slice(0, i) + '-' + String(parseInt(String(k).slice(i + 1), 10)).padStart(2, '0');
  }
  /** Does this record's frozen price still stand? Booked, stamped, and nobody
      has changed its inputs since the stamp. A record that still rides its
      imported monthly figures is not priced off the grid at all, so its
      import stays the authority (same rule as monthlySeries). */
  function freezeHolds(p) {
    const fin = p && p.financials;
    if (!fin || !Array.isArray(fin.byMonth) || !fin.byMonth.length) return false;
    if (!BOOKED_STATUSES.has(p.project && p.project.status)) return false;
    if (fin.stale || fin.basis === 'live') return false;
    if (fin.inputsHash && fin.inputsHash !== financialsInputsHash(p)) return false;   // edited since the stamp, not yet saved as stale
    if (p.source && p.source.importedByMonth && !ptActive(p) && !(p.source && p.source.reconciled)) return false;
    return true;
  }
  /** The fee each month AT THE FROZEN PRICE, before overrides and slips, or
      null when the freeze does not hold. Until December 2026 billingSeries
      took every month's fee from the live compute, so republishing the rate
      grid, or committing a Rate Grid Reconciliation, moved the monthly
      figures of every booked project on Revenue Projections, the confirmed
      book and Executive Reporting, while the contract total (read from the
      freeze) stayed put. The price now comes from the freeze; the calendar
      still follows the record: phase billing uses the frozen month figures,
      flat billing spreads the frozen total evenly, exactly as the live
      compute spreads its own. */
  function frozenFeeSeries(p) {
    if (!freezeHolds(p)) return null;
    const fin = p.financials;
    const months = enumerateMonths(p.timeline);
    if (!months.length) return null;
    if ((p.assumptions && p.assumptions.billingMode) === 'flatline') {
      const flat = (fin.net || 0) / months.length;
      return months.map(m => ({ year: m.year, month: m.month, amount: flat }));
    }
    const net = {};
    fin.byMonth.forEach(x => { const [y, m] = String(x.ym).split('-').map(Number); net[y + '-' + m] = x.net || 0; });
    return months.map(m => ({ year: m.year, month: m.month, amount: net[m.year + '-' + m.month] || 0 }));
  }
  function billingSeries(p, catalog) {
    const fs = (p.assumptions && p.assumptions.feeShare) || {};
    const pct = fs.enabled ? (parseFloat(fs.pct) || 0) / 100 : 0;
    const onTop = fs.mode === 'ontop';
    const onPT = !!fs.onPassThrough;                 // the share is taken on pass-through billing too
    const fin = p.financials;
    const base = {};
    if (fin && Array.isArray(fin.byMonth) && fin.byMonth.length) {
      fin.byMonth.forEach(s => {
        const [y, m] = s.ym.split('-').map(Number);
        base[y + '-' + m] = { year: y, month: m, net: s.net || 0,
          // older snapshots carry only `broker`, which was the fee part alone
          brokerFee: s.brokerFee != null ? s.brokerFee : (s.broker || 0), passCost: s.passCost || 0, passClient: s.passClient || 0 };
      });
    } else {
      (monthlySeries(p, catalog, { raw: true }) || []).forEach(s => {
        base[s.year + '-' + s.month] = { year: s.year, month: s.month, net: s.amount,
          brokerFee: s.amount * pct, passCost: 0, passClient: 0 };
      });
    }
    /* Pass-through is never frozen. It is not priced off the rate grid, so
       there is nothing to protect — and the frozen copy went stale the moment
       a line, a cost or the timeline was edited (a booked record only marks
       drift, it does not re-price). Read it live from the lines, through the
       same rule the calculator uses, so the two can never disagree. */
    const ptm = passThroughMonths(p);
    const ptFor = (k) => { const ym = padYM(k); return { passClient: ptm.client[ym] || 0, passCost: ptm.cost[ym] || 0, shareBase: (ptm.shareBase || {})[ym] || 0 }; };
    Object.keys(base).forEach(k => { const x = ptFor(k); base[k].passClient = x.passClient; base[k].passCost = x.passCost; base[k].shareBase = x.shareBase; });
    // The series that carries each month's `net` and its flags, with overrides,
    // slips and adjustments folded in. For a record whose freeze holds it is
    // built from the frozen price; for everything else it is the live compute.
    const held = frozenFeeSeries(p);
    const live = held ? applyOverrides(held, p) : (monthlySeries(p, catalog) || []);
    const out = [];
    const seen = {};
    live.forEach(s => {
      const k = s.year + '-' + s.month;
      const x = ptFor(k);
      const b = base[k] || { net: s.amount, brokerFee: 0, passCost: x.passCost, passClient: x.passClient, shareBase: x.shareBase };
      const net = s.amount;
      // The fee part of the broker rides the ORIGINAL proportions — a monthly
      // edit changes what we bill, not the deal behind it. The pass-through
      // part (only when the project opts in) is live, like pass-through itself.
      const ratio = b.net ? net / b.net : 1;
      const broker = (b.brokerFee || 0) * ratio + (onPT && pct ? (b.shareBase != null ? b.shareBase : x.shareBase) * pct : 0);
      out.push({
        ym: padYM(k), year: s.year, month: s.month, net,
        invoice: (onTop ? net + broker : net) + (b.passClient || 0),
        broker, passCost: b.passCost || 0, passClient: b.passClient || 0,
        overridden: !!s.overridden, slipOut: s.slipOut || 0, slipIn: s.slipIn || 0, adjusted: s.adjusted || 0,
      });
      seen[k] = true;
    });
    // Months the snapshot knows about that the live compute doesn't reach.
    Object.entries(base).forEach(([k, b]) => {
      if (seen[k]) return;
      seen[k] = true;
      const broker = (b.brokerFee || 0) + (onPT && pct ? (b.shareBase || 0) * pct : 0);
      out.push({ ym: padYM(k), year: b.year, month: b.month, net: b.net, invoice: (onTop ? b.net + broker : b.net) + (b.passClient || 0),
                 broker, passCost: b.passCost, passClient: b.passClient, overridden: false, slipOut: 0, slipIn: 0, adjusted: 0 });
    });
    // Pass-through months neither reaches (a split placed where no fee bills).
    Object.keys(ptm.client).forEach(ym => {
      const [y, m] = ym.split('-').map(Number); const k = y + '-' + m;
      if (seen[k] || !(ptm.client[ym] || ptm.cost[ym])) return;
      const broker = (pct && onPT) ? ((ptm.shareBase || {})[ym] || 0) * pct : 0;
      out.push({ ym, year: y, month: m, net: 0, invoice: (onTop ? broker : 0) + (ptm.client[ym] || 0), broker, passCost: ptm.cost[ym] || 0, passClient: ptm.client[ym] || 0,
                 overridden: false, slipOut: 0, slipIn: 0, adjusted: 0 });
    });
    return out.sort((a, b) => a.year - b.year || a.month - b.month);
  }

  /* ============================================================
     REVENUE DIFF · BOOK SNAPSHOTS
     ------------------------------------------------------------
     The flash snapshots above capture ONE MONTH mid-close, to see a
     figure move between the flash and the final. This is the other
     axis: the WHOLE forward book as it stood on a date, so you can
     ask "what did we think 2026 looked like in June, versus now?"
     and see which ratings moved.

     PURE ON PURPOSE. It takes an array of records, not the live
     store, because its main job is reading OLD BOOKS — the dated
     projects-backup-*.json copies in Box are the only record of what
     the forecast used to say. Anything reaching into readDb() here
     would silently measure today's book while claiming to measure
     June's, which is the one mistake this feature cannot survive.

     Same reason it goes through billingSeries() and changeOrderDelta()
     rather than reimplementing the month math: a snapshot that
     disagreed with Revenue Projections would be worse than no
     snapshot, because the disagreement would look like a real change.

     WHAT IT STORES. Revenue by rating by month, plus one total per
     project — NOT the full per-project-per-month grid. That grid is
     ~8,500 numbers a snapshot; weekly forever it would outgrow the
     book it describes. By-rating answers the question actually being
     asked, and the per-project totals say which projects moved.

     ONE HONEST LIMITATION, worth knowing before you trust a number:
     historical books are re-priced through TODAY'S rate grid, because
     rates.json is not versioned alongside them. Records booked with
     frozen financials (most of the book) are unaffected — billingSeries
     reads their stored snapshot. Unbooked pursuits that recompute live
     will reflect current rates. So rating-1 comparisons are exact;
     movement in ratings 2–4 mixes real change with rate drift.
     ============================================================ */

  /** Revenue by rating × month for an arbitrary book. `records` is a plain
      array of project records — from readDb().projects, or straight out of a
      dated backup file. */
  function snapshotBook(records, catalog) {
    const all = Array.isArray(records) ? records : Object.values(records || {});
    // Tombstones carry `_deleted` at the top level (and a name-only stub as
    // `project`), so `project.deletedAt` let every one through as a rating-5 row.
    const live = all.filter(p => p && p.project && !p._deleted && !p.project.deletedAt);
    /* Change orders fold into their parent's revised curve, exactly as
       Revenue Projections does — never as rows of their own. The index is
       built from THIS book so a CO approved after the backup was taken
       cannot leak into it. */
    const cosByParent = {};
    live.filter(isChangeOrder).forEach(co => {
      (cosByParent[co.changeOrder.parentId] = cosByParent[co.changeOrder.parentId] || []).push(co);
    });
    const byRating = {}, totals = {}, rows = [];
    let skipped = 0;
    live.filter(p => !isChangeOrder(p)).forEach(p => {
      const rating = ratingFor(p);
      const bucket = byRating[rating] = byRating[rating] || {};
      let total = 0;
      const add = (ym, amt) => {
        if (!amt) return;
        bucket[ym] = (bucket[ym] || 0) + amt;
        totals[ym] = (totals[ym] || 0) + amt;
        total += amt;
      };
      try {
        (revenueSeries(p, catalog) || []).forEach(s => add(s.ym, s.invoice));
        (isDeadPursuit(p) ? [] : (cosByParent[p.id] || [])).filter(co =>
          BOOKED_STATUSES.has(co.project && co.project.status) && co.financials && !co.financials.stale
        ).forEach(co => {
          (changeOrderDelta(co).byMonth || []).forEach(x => add(padYM(x.ym), x.net));
        });
      } catch (e) {
        /* A single malformed record in an old backup must not cost us the
           whole snapshot — the rest of that book is still the only copy of
           that day. Count it, report it, move on. */
        skipped++;
        return;
      }
      const pj = p.project || {};
      rows.push({ id: p.id, name: pj.name || 'Untitled', client: pj.client || '',
                  rating, placeholder: isPlaceholder(p) || undefined, total: Math.round(total) });
    });
    // Round once, at the end — accumulating rounded cents drifts.
    Object.keys(byRating).forEach(r => Object.keys(byRating[r]).forEach(ym => { byRating[r][ym] = Math.round(byRating[r][ym]); }));
    Object.keys(totals).forEach(ym => { totals[ym] = Math.round(totals[ym]); });
    return { projects: rows.length, skipped, byRating, totals,
             rows: rows.sort((a, b) => a.rating - b.rating || b.total - a.total) };
  }

  /* ---- The stored series of those snapshots ----
     Its OWN store, and deliberately not part of projects.json. This grows
     forever by design, it is read by exactly one page, and nothing on the
     boot path needs it — so it must never be parsed on the way to drawing
     a page. See box-adapter's history.json, which is pulled on demand. */
  const HIST_KEY = 'savills-ppm-history-db:v1';
  function readHistory() {
    try {
      const raw = cacheGet(HIST_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || !parsed.snapshots) return { schemaVersion: 1, snapshots: {} };
      return parsed;
    } catch (e) { console.error('History read failed', e); return { schemaVersion: 1, snapshots: {} }; }
  }
  let _histRemote = null;
  function attachHistoryRemote(fn) { _histRemote = fn; }
  function writeHistory(db) {
    try { cacheSet(HIST_KEY, JSON.stringify(db)); }
    catch (e) { console.error('History write failed', e); }
    if (_histRemote) { try { _histRemote(db); } catch (e) { console.warn('history push failed', e); } }
    return db;
  }
  function hydrateHistoryFromRemote(db) {
    if (!db || !db.snapshots) return;
    try { cacheSet(HIST_KEY, JSON.stringify(db)); } catch (e) {}
  }

  /** Snapshots newest first. Each is {id, asOf, source, label, cycle, ...}. */
  function listBookSnapshots() {
    const s = readHistory().snapshots || {};
    return Object.keys(s).map(k => s[k]).sort((a, b) => String(b.asOf).localeCompare(String(a.asOf)));
  }
  function getBookSnapshot(id) { return (readHistory().snapshots || {})[id] || null; }
  /** Store one. `id` is the as-of date (YYYY-MM-DD) plus, for a milestone,
      its label — so a backfill re-run overwrites rather than duplicates. */
  const SNAPSHOTS_KEEP = 120;
  function putBookSnapshot(snap) {
    if (!snap || !snap.id) throw new Error('a snapshot needs an id');
    const db = readHistory();
    db.snapshots = db.snapshots || {};
    db.snapshots[snap.id] = snap;
    // Bounded: the newest by takenAt. A book snapshot is the whole forecast;
    // ten years of monthly ones is plenty and keeps history.json finite.
    const ids = Object.keys(db.snapshots).sort((a, b) => String(db.snapshots[b].takenAt || '').localeCompare(String(db.snapshots[a].takenAt || '')));
    ids.slice(SNAPSHOTS_KEEP).forEach(k => { delete db.snapshots[k]; });
    writeHistory(db);
    return snap;
  }
  function deleteBookSnapshot(id) {
    const db = readHistory();
    if (db.snapshots && db.snapshots[id]) { delete db.snapshots[id]; writeHistory(db); return true; }
    return false;
  }
  /** Union by ID, newest write wins. Snapshots are immutable once taken, so a
      teammate's backfill and yours merge cleanly without a conflict rule. */
  function mergeHistory(remote, local) {
    const out = { schemaVersion: 1, snapshots: {} };
    const rs = (remote && remote.snapshots) || {}, ls = (local && local.snapshots) || {};
    Object.keys(rs).forEach(k => { out.snapshots[k] = rs[k]; });
    Object.keys(ls).forEach(k => {
      const r = out.snapshots[k];
      if (!r || String(ls[k].takenAt || '') > String(r.takenAt || '')) out.snapshots[k] = ls[k];
    });
    return out;
  }

  /** Capture the CURRENT book as a snapshot under a cycle milestone. */
  function captureBookSnapshot(label, catalog, opts) {
    const o = opts || {};
    const asOf = o.asOf || new Date().toISOString().slice(0, 10);
    const body = snapshotBook(allProjectsRaw ? allProjectsRaw() : listProjects(), catalog);
    const cu = getCurrentUser() || {};
    return putBookSnapshot(Object.assign({
      id: o.id || (asOf + (label ? ' · ' + label : '')),
      asOf, label: label || '', cycle: asOf.slice(0, 7),
      source: o.source || 'milestone',
      takenAt: new Date().toISOString(),
      takenBy: cu.name || cu.username || '',
    }, body));
  }

  /** Compare two snapshots over a month window. Returns per-rating and
      per-project movement, so "the forecast dropped $2M" can be answered with
      "because these four projects moved". */
  function diffBookSnapshots(a, b, months) {
    if (!a || !b) return null;
    const win = (months && months.length) ? months
      : [...new Set([...Object.keys(a.totals || {}), ...Object.keys(b.totals || {})])].sort();
    const sum = (snap, r) => win.reduce((t, ym) => t + (((r == null ? snap.totals : (snap.byRating || {})[r]) || {})[ym] || 0), 0);
    const ratings = RATINGS.map(rt => {
      const from = sum(a, rt.n), to = sum(b, rt.n);
      return { rating: rt.n, label: rt.label, from, to, delta: to - from };
    });
    const idx = (snap) => { const m = {}; (snap.rows || []).forEach(r => { m[r.id] = r; }); return m; };
    const ia = idx(a), ib = idx(b);
    const ids = [...new Set([...Object.keys(ia), ...Object.keys(ib)])];
    const projects = ids.map(id => {
      const ra = ia[id], rb = ib[id];
      return {
        id, name: (rb || ra).name, client: (rb || ra).client,
        fromRating: ra ? ra.rating : null, toRating: rb ? rb.rating : null,
        from: ra ? ra.total : 0, to: rb ? rb.total : 0,
        delta: (rb ? rb.total : 0) - (ra ? ra.total : 0),
        added: !ra && !!rb, removed: !!ra && !rb,
        rerated: !!(ra && rb && ra.rating !== rb.rating),
      };
    }).filter(x => x.delta || x.rerated || x.added || x.removed)
      .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
    return { window: win, from: sum(a, null), to: sum(b, null),
             delta: sum(b, null) - sum(a, null), ratings, projects };
  }

  /** Record (or update) a slip on a project. Keyed by the ledger cell it came
      from, so re-picking the carry month moves the existing slip instead of
      stacking a second one on top. */
  function recordSlip(projectId, slip) {
    assertWritable();
    if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can move revenue between months.');
    const db = readDb();
    const p = db.projects[projectId];
    if (!p) return null;
    p.revenueSlips = p.revenueSlips || [];
    const cu = getCurrentUser() || {};
    const idx = p.revenueSlips.findIndex(s => s.ledgerKey === slip.ledgerKey && s.fromYm === slip.fromYm);
    if (idx >= 0) {
      // Keep the amount settled at creation: the plan has already moved to
      // reflect this slip, so recomputing it here would shrink it each time.
      p.revenueSlips[idx] = { ...p.revenueSlips[idx], toYm: slip.toYm, note: slip.note || p.revenueSlips[idx].note, at: new Date().toISOString(), by: cu.name || cu.username || 'admin' };
    } else {
      p.revenueSlips.push({
        id: 'slip_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        ledgerKey: slip.ledgerKey || '', fromYm: slip.fromYm, toYm: slip.toYm,
        amount: Number(slip.amount) || 0, note: slip.note || '',
        source: 'reconciliation', reconciled: false,
        at: new Date().toISOString(), by: cu.name || cu.username || 'admin',
      });
    }
    p.updatedAt = new Date().toISOString();
    writeDb(db);
    logActivity('slip', projectId, { from: slip.fromYm, to: slip.toYm, amount: Number(slip.amount) || 0 });
    return p;
  }

  /** Drop a slip — used when a cell's status stops being 'slipped'. */
  function removeSlip(projectId, match) {
    assertWritable();
    if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can move revenue between months.');
    const db = readDb();
    const p = db.projects[projectId];
    if (!p || !p.revenueSlips) return null;
    const before = p.revenueSlips.length;
    p.revenueSlips = p.revenueSlips.filter(s => match.id ? s.id !== match.id
      : !(s.ledgerKey === match.ledgerKey && s.fromYm === match.fromYm));
    if (p.revenueSlips.length !== before) {
      p.updatedAt = new Date().toISOString();
      writeDb(db);
      logActivity('slip-remove', projectId, { from: match.fromYm || null });
    }
    return p;
  }

  /** Mark a slip settled. The money stays where the slip put it; this only
      clears the red. */
  function reconcileSlip(projectId, slipId, on) {
    assertWritable();
    if (!isAdmin(getCurrentUser())) throw new Error('Only an admin can reconcile a slip.');
    const db = readDb();
    const p = db.projects[projectId];
    if (!p || !p.revenueSlips) return null;
    const sl = p.revenueSlips.find(s => s.id === slipId);
    if (!sl) return null;
    const cu = getCurrentUser() || {};
    sl.reconciled = on !== false;
    sl.reconciledAt = sl.reconciled ? new Date().toISOString() : null;
    sl.reconciledBy = sl.reconciled ? (cu.name || cu.username || 'admin') : null;
    p.updatedAt = new Date().toISOString();
    writeDb(db);
    logActivity(sl.reconciled ? 'slip-reconciled' : 'slip-reopened', projectId, { from: sl.fromYm, to: sl.toYm, amount: sl.amount });
    return p;
  }

  /** Every unreconciled slip in the book — drives the red banner on
      Revenue Projections. */
  function allOpenSlips() {
    const out = [];
    listProjects().forEach(p => openSlips(p).forEach(s => out.push({
      projectId: p.id,
      name: (p.project && p.project.name) || 'Untitled',
      client: (p.project && p.project.client) || '',
      ...s,
    })));
    return out.sort((a, b) => (a.fromYm || '').localeCompare(b.fromYm || ''));
  }


  /** Resolve a role's base rate AND its escalation anchor year, matching the
      calculator's roleBaseInfo():
        • Contracted roles → the entered rate, anchored at the project start year
          (industry adjustment bypassed).
        • Grid roles       → rack rate × (1 − industry adj), anchored at catalog base year.
      Pass the full project `p` so assumptions (industryAdj, base year, start year)
      are honored. Falls back gracefully when `p` is omitted. */
  function resolveRoleRate(role, catalog, p) {
    const a = p?.assumptions || {};
    const baseYear = a.catalogBaseYear || catalog?.baseYear || 2024;
    if (role && role.rateSource === 'contracted') {
      const cr = parseFloat(role.contractedRate);
      return { base: isNaN(cr) ? 0 : cr, anchorYear: p?.timeline?.startYear || baseYear };
    }
    const title = catalog?.titles?.find(t => t.id === role.titleId)
      || (catalog?.legacyAlias?.[role.titleId] && catalog.titles.find(t => t.id === catalog.legacyAlias[role.titleId].titleId));
    if (!title) return { base: 0, anchorYear: baseYear };
    // Unknown/legacy tier id → fall back to MID (matches the calculator's getTier;
    // it must NOT silently fall to tiers[0] = High, which would over-price here).
    const tier = title.tiers.find(x => x.id === role.tierId)
      || title.tiers.find(x => x.id === 'mid')
      || title.tiers[0];
    if (!tier || tier.isNoCharge) return { base: 0, anchorYear: baseYear };
    const adj = (a.industryAdj || 0) / 100;
    return { base: tier.rate * (1 - adj), anchorYear: baseYear };
  }

  /** Base-year-equivalent rate so projectFinancials' baseYear-anchored escalation
      reproduces the calculator's per-role anchoring (contracted → start year). */
  function getTierRateFromCatalog(role, catalog, p) {
    const { base, anchorYear } = resolveRoleRate(role, catalog, p);
    if (!base) return 0;
    const baseYear = p?.assumptions?.catalogBaseYear || catalog?.baseYear || 2024;
    const esc = (p?.assumptions?.escalation || 0) / 100;
    // Re-anchor: projectFinancials applies (1+esc)^(year-baseYear), but the
    // calculator anchors contracted roles at startYear. Cancel the baseYear
    // exponent so composition reproduces (1+esc)^(year-anchorYear).
    return base * Math.pow(1 + esc, baseYear - anchorYear);
  }

  /* ============================================================
     SESSION / ACCESS WALL
     ------------------------------------------------------------
     Today this is a SIMULATED identity stored in localStorage so the
     access wall can be demoed. In production, replace getCurrentUser()
     with the real signed-in identity from Box / SharePoint / Entra:
     map the login (email / SID) → { name, role }. NOTHING else needs
     to change — every page reads access through this one function.

       role 'admin'  → leadership/ops: sees ALL projects.
       role 'member' → sees ONLY projects they lead or own.

     "Owns" = the person's name matches the project lead, the client
     relationship owner, or appears on the project's team list.
     ============================================================ */
  const SESSION_KEY = 'ufc_session_v1';
  const REAL_KEY = 'ufc_real_identity_v1';     // the TRUE Box SSO identity this session
  const IMP_KEY  = 'ufc_impersonate_v1';       // (superuser-only) identity being previewed

  /* ============================================================
     ADMIN ALLOWLIST  (fail-CLOSED)
     ------------------------------------------------------------
     These logins see ALL projects. Everyone else is a MEMBER who
     sees only the projects they lead/own. An unrecognized login is
     a member who owns nothing → sees nothing (no accidental admin).
     Match is on the Box SSO login (email), case-insensitive.
     Edit this list to grant/revoke all-access.                  */
  const ADMINS = new Set([
    'sabdin@savills.us',      // Sarah Abdin — owner
    'kyerou@savills.us',      // Kyri Yerou — developer (on the Savills system now)
    'esobel@savills.us',     // Emily Sobel
    'jsantoro@savills.us',   // Jeff Santoro
    'mglatt@savills.us',     // Michael Glatt
    'mhadim@savills.us',     // Maria Hadim
    'eglatt@savills.us',     // Emily Glatt
    'cglatt@savills.us',     // Cara Glatt
    'bwiniarz@savills.us',   // Brayan Winiarz — admin, not a revenue leader
  ].map(s => s.toLowerCase()));

  /* ------------------------------------------------------------
     TOOL ADMINS — admin TOOLS, member PROJECT ACCESS.
     These logins get the admin-only tools (Staffing & Bandwidth,
     Revenue Reconciliation, Profitability, Ingestion, Data Repair, …) but
     their project visibility is unchanged: they still see only the
     projects they lead / own / are granted, exactly like a member.
     Use this for people who run an operational function without
     needing the whole firm's fee book.
     ------------------------------------------------------------ */
  const TOOL_ADMINS = new Set([
    'bjosselson@savills.us', // Benay Josselson — admin tools; project list stays her own
  ].map(s => s.toLowerCase()));

  /* Per-user EXTRA visibility: a member ALSO sees any project carrying a group
     whose name matches one of their patterns — on top of lead/team/grant access.
     Benay: every project with a "Change Management" group (plus her own and
     Tonya's projects via the normal team/lead path). */
  const GROUP_ACCESS = {
    'bjosselson@savills.us': [/change\s*(management|mgmt)/i],
  };
  function groupAccessRules(login) { return GROUP_ACCESS[String(login || '').trim().toLowerCase()] || null; }

  /* Per-user DELEGATE visibility: a member ALSO sees every project led by one
     of these revenue leaders (by leader id from the directory) — current and
     future, without a grant on each record. Ashley Conroy: all of Tonya
     Williams's projects (November 2026). */
  const LEADER_ACCESS = {
    'aconroy@savills.us': ['tmwilliams'],
  };
  function leaderAccessRules(login) { return LEADER_ACCESS[String(login || '').trim().toLowerCase()] || null; }

  /* Per-TOOL grants: a member who may open one admin page without being an
     admin anywhere else. Keyed by the page's file name, as the menu links it.
     Brianna King runs the JPMC small-works reconciliation (November 2026). */
  const TOOL_GRANTS = {
    'Import Small Works.html': ['bsheppardking@savills.us'],
  };
  /** May this person open the page? Admins always; otherwise the grant list. */
  function canUseTool(page, user) {
    const u = user || getCurrentUser();
    if (isAdmin(u)) return true;
    const list = TOOL_GRANTS[String(page || '').replace(/^.*\//, '').split('?')[0]] || [];
    const login = String((u && u.username) || '').trim().toLowerCase();
    return !!login && list.map(x => String(x).toLowerCase()).includes(login);
  }

  /* These logins may use the "Viewing as" impersonation switch to preview
     other people's restricted views. Everyone else never sees the control. */
  const SUPERUSERS = new Set([
    'sabdin@savills.us',
    'kyerou@savills.us',
  ]);

  /* Admins added through the synced vocabulary (Bulk Editor → Lists sheet, or
     addVocab from the console) — so granting admin is a data change that syncs
     to everyone, not a code deploy. The hardcoded sets above stay as the
     bootstrap floor; these extend them. */
  function vocabAdmins()     { try { return new Set(readVocab().admins.map(s => String(s).trim().toLowerCase())); } catch (e) { return new Set(); } }
  function vocabToolAdmins() { try { return new Set(readVocab().toolAdmins.map(s => String(s).trim().toLowerCase())); } catch (e) { return new Set(); } }

  function roleFor(login) {
    const k = String(login || '').trim().toLowerCase();
    return (ADMINS.has(k) || TOOL_ADMINS.has(k) || vocabAdmins().has(k) || vocabToolAdmins().has(k)) ? 'admin' : 'member';
  }
  /** TRUE only for people who may see EVERY project. Tool admins are role
      'admin' (so the admin tools open for them) but are NOT here — their
      project list stays member-scoped. Every data-visibility decision must
      use this, never isAdmin(). */
  function seesAllProjects(user) {
    const u = user || getCurrentUser();
    const k = String(u.username || '').trim().toLowerCase();
    return ADMINS.has(k) || vocabAdmins().has(k);   // tool admins stay member-scoped
  }

  /* ============================================================
     REVENUE LEADERS DIRECTORY
     ------------------------------------------------------------
     The single controlled list of people who can be a project's
     lead / relationship owner. Using a directory (not free text)
     stops the same person fragmenting into "K. Spiegel", "Kathy
     Spiegel", "Spiegel" across records — projects always store the
     stable `username` (→ later the Box/Entra SID), and the UI shows
     the friendly `displayName`.

     In production: populate this from your directory / an admin
     screen, and set `username` to the real login/SID so the access
     wall matches on identity, not on a typed name.

     id        → stable key stored on the project (project.leadId)
     displayName → shown in dropdowns & tables
     username  → login / email / SID the access wall matches against
     aliases   → older free-text spellings, so existing records migrate
     ============================================================ */
  const BASE_REVENUE_LEADERS = [
    { id: 'acpeters',  displayName: 'Andrew Peters',    username: 'acpeters@savills.us',   aliases: ['Andrew Peters', 'A. Peters', 'Peters', 'AP'] },
    { id: 'bjosselson',displayName: 'Benay Josselson',  username: 'bjosselson@savills.us',  aliases: ['Benay Josselson', 'B. Josselson', 'Josselson', 'BLJ'] },
    { id: 'brubin',    displayName: 'Ben Rubin',        username: 'brubin@savills.us',      aliases: ['Ben Rubin', 'B. Rubin', 'Rubin', 'Benjamin Rubin', 'BR'] },
    // NOTE: confirm Brianna's actual SSO login. Both spellings resolve to her
    // (resolveLeader matches aliases too), so neither can lock her out.
    { id: 'bking',     displayName: 'Brianna King',     username: 'bsheppardking@savills.us', aliases: ['Brianna King', 'B. King', 'King', 'Brianna Sheppard King', 'BSK', 'bshepparding@savills.us'] },   // bshepparding@ was a typo that lived in this file for a while — kept as an alias so anything stamped with it still resolves
    { id: 'emerkelson',displayName: 'Eric Merkelson',   username: 'emerkelson@savills.us',  aliases: ['Eric Merkelson', 'E. Merkelson', 'Merkelson', 'EM'] },
    { id: 'esobel',    displayName: 'Emily Sobel',      username: 'esobel@savills.us',      aliases: ['Emily Sobel', 'E. Sobel', 'Sobel', 'ES'] },
    { id: 'fbuscaglia',displayName: 'Fred Buscaglia',   username: 'fbuscaglia@savills.us',  aliases: ['Fred Buscaglia', 'F. Buscaglia', 'Buscaglia', 'FB'] },
    { id: 'jbergen',   displayName: 'Jason Bergen',     username: 'jbergen@savills.us',     aliases: ['Jason Bergen', 'J. Bergen', 'Bergen', 'JB'] },
    { id: 'jsantoro',  displayName: 'Jeff Santoro',     username: 'jsantoro@savills.us',    aliases: ['Jeff Santoro', 'J. Santoro', 'Santoro', 'Jeffrey Santoro', 'JS'] },
    { id: 'jjeffrey',  displayName: 'Jessica Jeffrey',  username: 'jjeffrey@savills.us',    aliases: ['Jessica Jeffrey', 'J. Jeffrey', 'Jeffrey', 'JJ'] },
    { id: 'kmartinez', displayName: 'Kathryn Martinez', username: 'kmartinez@savills.us',   aliases: ['Kathryn Martinez', 'K. Martinez', 'Martinez', 'KM'] },
    { id: 'kspiegel',  displayName: 'Kathy Spiegel',    username: 'kspiegel@savills.us',    aliases: ['Kathy Spiegel', 'K. Spiegel', 'Spiegel', 'Katherine Spiegel', 'Kathleen Spiegel', 'KS'] },
    { id: 'kraymond',  displayName: 'Kristen Raymond',  username: 'kraymond@savills.us',    aliases: ['Kristen Raymond', 'K. Raymond', 'Raymond', 'KR'] },
    { id: 'msmessina', displayName: 'Marc Messina',     username: 'msmessina@savills.us',   aliases: ['Marc Messina', 'M. Messina', 'Messina', 'MSM'] },
    { id: 'mmclane',   displayName: 'Michael McLane',   username: 'mmclane@savills.us',     aliases: ['Michael McLane', 'M. McLane', 'McLane', 'Mike McLane', 'MHM'] },
    { id: 'tmwilliams',displayName: 'Tonya Williams',   username: 'tmwilliams@savills.us',  aliases: ['Tonya Williams', 'T. Williams', 'Williams', 'TW'] },
    { id: 'zsargent',  displayName: 'Zac Sargent',      username: 'zsargent@savills.us',    aliases: ['Zac Sargent', 'Z. Sargent', 'Sargent', 'Zachary Sargent', 'ZS'] },
  ];
  /** Base directory plus any leader added later (Bulk Editor Lists sheet).
      Custom entries carry the same shape, so ownership, impersonation and
      every dropdown treat them identically. */
  function allRevenueLeaders() {
    const extra = (readVocab().leaders || []).filter(l => l && l.id && !BASE_REVENUE_LEADERS.some(b => b.id === l.id));
    return BASE_REVENUE_LEADERS.concat(extra);
  }
  function leaderById(id) { return allRevenueLeaders().find(l => l.id === id) || null; }
  /** Resolve any stored value (id, displayName, alias, or username) to a leader. */
  /** Split a "Display Name <email@savills.us>" (or parenthesised) string into
      its parts. This is the form the Bulk Editor asks people to type on the
      Lists sheet, so it turns up pasted into Lead PE / relationship-owner
      cells too — and it must resolve there, not just where it was authored. */
  function splitLeaderText(value) {
    const m = /^(.*?)[<(]\s*([^\s<>()]+@[^\s<>()]+?)\s*[>)]?\s*$/.exec(String(value || '').trim());
    return m ? { name: String(m[1] || '').trim(), email: String(m[2] || '').trim().toLowerCase() } : null;
  }
  function resolveLeader(value) {
    if (!value) return null;
    const v = String(value).trim();
    const vk = v.toLowerCase();
    const hit = allRevenueLeaders().find(l =>
      l.id === v ||
      String(l.username || '').toLowerCase() === vk ||
      l.displayName.toLowerCase() === vk ||
      (l.aliases || []).some(a => a.toLowerCase() === vk)
    );
    if (hit) return hit;
    /* "Naida Serak <nserak@savills.us>" is the exact format the Bulk Editor's
       own error message tells people to use, so rejecting it when it appears
       in a Lead PE cell was a trap: the instruction produced the failure. Try
       the email, then the bare name, before giving up. */
    const parts = splitLeaderText(v);
    if (parts) return (parts.email && resolveLeader(parts.email)) || (parts.name && resolveLeader(parts.name)) || null;
    return null;
  }
  function leaderDisplay(value) { const l = resolveLeader(value); return l ? l.displayName : (value || ''); }

  /* The TRUE signed-in identity for this session (set once at boot from Box SSO).
     Kept in-memory + a localStorage mirror so page navigations preserve it. */
  let _realIdentity = null;
  function setRealIdentity(u) {
    _realIdentity = (u && u.username) ? { username: String(u.username).trim(), name: u.name || '' } : null;
    try {
      if (_realIdentity) localStorage.setItem(REAL_KEY, JSON.stringify(_realIdentity));
      else localStorage.removeItem(REAL_KEY);
    } catch (e) {}
    return getCurrentUser();
  }
  function getRealIdentity() {
    if (_realIdentity) return _realIdentity;
    try { const r = JSON.parse(localStorage.getItem(REAL_KEY)); if (r && r.username) { _realIdentity = r; return r; } } catch (e) {}
    return null;
  }

  /* Impersonation — ONLY the SUPERUSER may preview another person's view. */
  function isSuperuser() {
    const r = getRealIdentity();
    return !!r && SUPERUSERS.has(String(r.username || '').toLowerCase());
  }
  function canImpersonate() { return isSuperuser(); }
  function getImpersonation() {
    if (!canImpersonate()) return null;          // hard gate: ignored for everyone else
    try { return sessionStorage.getItem(IMP_KEY) || null; } catch (e) { return null; }
  }
  function setImpersonation(login) {
    if (!canImpersonate()) return;
    try { if (login) sessionStorage.setItem(IMP_KEY, login); else sessionStorage.removeItem(IMP_KEY); } catch (e) {}
  }
  function clearImpersonation() { try { sessionStorage.removeItem(IMP_KEY); } catch (e) {} }

  /* Build a user object for a login: display name from the leaders directory
     (else the login), role from the admin allowlist. */
  function identityFor(login, fallbackName) {
    const leader = resolveLeader(login);
    return {
      username: login,
      name: leader ? leader.displayName : (fallbackName || displayNameForLogin(login) || login),
      role: roleFor(login),
    };
  }

  function getCurrentUser() {
    // Superuser impersonation wins (for testing restricted views).
    const imp = getImpersonation();
    if (imp) return { ...identityFor(imp), impersonating: true };
    const real = getRealIdentity();
    if (real) return identityFor(real.username, real.name);
    // FAIL-CLOSED: an unidentified session is a member that owns nothing → sees nothing.
    return { username: '', name: '', role: 'member' };
  }
  function isAdmin(user) { return (user || getCurrentUser()).role === 'admin'; }
  /** Every leadership admin's login — access, impersonation, the fallback
      recipient when a notice has nobody else. Not the book's audience. */
  function adminEmails() { return [...new Set([...ADMINS, ...vocabAdmins()])].map(e => String(e || '').toLowerCase()).filter(e => /@/.test(e)).sort(); }
  /* Who hears about confirmed-book activity — a leader confirmed, confirmed
     late, acknowledged a miss, the book was locked, plus the copy on the
     opened and locked-missed notices to leaders. Being an admin does not
     put someone here; the owner is on every message through the always-cc
     in box-adapter.js. Edit this list to change the audience. */
  const BOOK_WATCHERS = [
    'eglatt@savills.us',     // Emily Glatt
    'jsantoro@savills.us',   // Jeff Santoro
    'esobel@savills.us',     // Emily Sobel
  ].map(s => s.toLowerCase());
  function bookWatcherEmails() { const list = BOOK_WATCHERS.filter(e => /@/.test(e)).sort(); return list.length ? list : adminEmails(); }

  /* ------------------------------------------------------------
     NOTICES OUT OF THE PROJECT BOOK
     The confirmed book sends its own (confirmed-book.js); this is the one
     notice the project book itself sends: a project that moves from ACTIVE
     to CLOSED is a case-study candidate, and marketing hears about it the
     moment it happens. Recipients: MARKETING_TEAM below plus anything added
     to vocab.notifyMarketing; until either has an address the leadership
     admins get it, so nothing is lost while the list is being set up.
     ------------------------------------------------------------ */
  const MARKETING_TEAM = [
    'ppmmarketing@savills.us',   // PPM marketing — case-study candidates when a project moves active → closed
  ].map(s => s.toLowerCase());
  function marketingEmails() {
    let extra = []; try { extra = readVocab().notifyMarketing || []; } catch (e) {}
    const list = [...new Set([...MARKETING_TEAM, ...extra.map(e => String(e || '').toLowerCase())])].filter(e => /@/.test(e)).sort();
    return list.length ? list : adminEmails();
  }
  const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  /** The house email shell every notice uses: eyebrow, title, paragraphs, one button. */
  /* Outlook renders email with Word's engine, which does not carry a
     font-family from a wrapping div into table cells — every <td>/<th>
     without its own font falls back to whatever Word picks (often a
     monospace or East Asian face). So every cell and table gets the font
     stated on it explicitly. Idempotent: cells that already name a font
     are left alone. */
  const MAIL_FONT = 'Segoe UI,Arial,sans-serif';
  function emailFonts(html) {
    return String(html || '')
      .replace(/<(td|th|table)(\s[^>]*?)?\sstyle="(?![^"]*font-family)/gi, (m, tag, attrs) => '<' + tag + (attrs || '') + ' style="font-family:' + MAIL_FONT + ';')
      .replace(/<(td|th|table)(?=[\s>])(?![^>]*\sstyle=)([^>]*)>/gi, (m, tag, attrs) => '<' + tag + attrs + ' style="font-family:' + MAIL_FONT + '">');
  }
  /* The one email shell. Savills navy band with the yellow rule and the
     wordmark, a white card, a yellow call-to-action, a grey footer — built
     as nested tables with every style inline so Outlook renders it the
     same as Gmail. Web fonts do not reach mail clients, so the type is
     Segoe / Arial standing in for Gotham. opts.wide for the status grid. */
  /** The logo in an email has to be a hosted image: mail clients will not
      take a data URI reliably. From the deployed app it is the app's own
      asset; from anywhere else (a local file, a dev server) it is the
      production copy, so a recipient never sees a broken square. */
  function emailLogoUrl() {
    try { if (location.protocol === 'https:') return location.origin + location.pathname.replace(/[^/]*$/, '') + 'design-system/assets/savills_logo.png'; } catch (e) {}
    return 'https://savills-ppm-fee-proposal-tool.vercel.app/design-system/assets/savills_logo.png';
  }
  function noticeHtml(title, paras, cta, footer, opts) {
    const o = opts || {};
    paras = (paras || []).map(emailFonts);
    const F = MAIL_FONT;
    /* The call to action: one yellow button with a navy edge, the padding on
       the link itself so Outlook and Gmail draw the same box. */
    const btn = cta ? '<table role="presentation" style="border-collapse:separate;margin:26px 0 8px;font-family:' + F + '"><tr><td style="background:#FFDF00;border:2px solid #25273A;text-align:center;font-family:' + F + '"><a href="' + escHtml(cta.href) + '" style="display:block;padding:15px 34px;color:#25273A;text-decoration:none;font-weight:800;font-size:15px;line-height:1.2;letter-spacing:.04em;font-family:' + F + ';white-space:nowrap">' + escHtml(cta.label) + ' &rarr;</a></td></tr></table>' : '';
    const width = o.wide ? 1040 : 640;
    return '<table role="presentation" width="100%" style="border-collapse:collapse;background:#F3F3F0;font-family:' + F + '"><tr><td style="padding:24px 12px;font-family:' + F + '">' +
      '<table role="presentation" style="border-collapse:collapse;width:100%;max-width:' + width + 'px;margin:0 auto;background:#ffffff;border:1px solid #E3E0D8;font-family:' + F + '">' +
      '<tr><td style="background:#ffffff;padding:18px 28px 16px;border-bottom:4px solid #FFDF00;font-family:' + F + '">' +
        '<table role="presentation" width="100%" style="border-collapse:collapse;font-family:' + F + '"><tr>' +
          '<td style="font-family:' + F + ';width:56px;padding-right:16px;vertical-align:middle"><img src="' + escHtml(emailLogoUrl()) + '" width="56" height="56" alt="Savills" style="display:block;width:56px;height:56px;border:0"></td>' +
          '<td style="font-family:' + F + ';vertical-align:middle;font-weight:800;font-size:15px;letter-spacing:.01em;color:#25273A;line-height:1.3">Program &amp; Project Management<br><span style="font-weight:400;font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#79828C">Fee &amp; Revenue System</span></td>' +
        '</tr></table></td></tr>' +
      '<tr><td style="padding:28px 28px 10px;font-family:' + F + ';font-size:14px;line-height:1.55;color:#25273A">' +
        '<h2 style="margin:0 0 16px;font-family:' + F + ';font-size:21px;line-height:1.25;letter-spacing:-.01em;color:#25273A">' + escHtml(title) + '</h2>' +
        paras.map(p => '<p style="margin:0 0 12px;font-family:' + F + '">' + p + '</p>').join('') + btn +
      '</td></tr>' +
      '<tr><td style="padding:14px 28px 22px;border-top:1px solid #EFEDE7;font-family:' + F + ';font-size:11.5px;line-height:1.5;color:#79828C">' + escHtml(footer || 'Sent automatically by the fee tool.') + '</td></tr>' +
      '</table></td></tr></table>';
  }
  function appPageUrl(page) { try { return location.origin + location.pathname.replace(/[^/]*$/, '') + encodeURIComponent(page); } catch (e) { return page; } }
  /* ------------------------------------------------------------
     DATA COMPLETENESS — one rule for the Data Entry Status page and the
     weekly digest email, so what the page shows as missing is exactly
     what the email asks for.
     ------------------------------------------------------------ */
  const COMPLETENESS_FIELDS = ['Leader', 'Client', 'Location', 'Industry', 'Type', 'Rating', 'Staffing', 'Fee $', 'Date'];
  /** FINISHED WORK. Closed out, lost, or a timeline whose last month has
      already passed: the work is done, so nothing about it is chased any
      more. Whatever is still blank on such a record is grandfathered — the
      weekly digest never lists it and Data Entry Status shows it as done,
      with Staffing not required (there is nothing left to staff). */
  function isFinished(p, now) {
    const pj = (p && p.project) || {};
    if (ENDED_STATUSES.has(String(pj.status || ''))) return true;
    const t = (p && p.timeline) || {};
    if (!(t.endYear && t.endMonth)) return false;
    const d = now ? new Date(now) : new Date();
    return (t.endYear * 100 + t.endMonth) < (d.getFullYear() * 100 + (d.getMonth() + 1));
  }
  /** SMALL WORKS. The JPMC Small Works programme bills as pass-through only
      (contractor work orders and managed vendors, cost plus a markup) — there
      is never a staffing plan to enter, whether or not the pass-through line
      has been filled in yet. Known by the import marker, or by the name the
      programme uses. */
  function isSmallWorks(p) {
    const src = (p && p.source) || {}; const pj = (p && p.project) || {};
    return src.origin === 'smallworks' || pj.smallWorks === true || /small\s*works/i.test(String(pj.name || ''));
  }
  function completenessOf(p, catalog) {
    const cat = catalog || window.RATES_CATALOG;
    const pj = p.project || {}; const roles = p.roles || []; const pt = p.passthrough || {};
    const finished = isFinished(p);
    const smallWorks = isSmallWorks(p);
    const hasAlloc = roles.some(r => (r.fteMonthly && Object.values(r.fteMonthly).some(v => v > 0)) || (r.fte && Object.values(r.fte).some(v => v > 0)));
    const ptLines = pt.enabled && Array.isArray(pt.lines) ? pt.lines.filter(l => (parseFloat(l.cost) || 0) > 0) : [];
    const ptBilled = ptLines.reduce((a, l) => { const c = parseFloat(l.cost) || 0; return a + c + c * ((parseFloat(l.markupPct) || 0) / 100); }, 0);
    let fee = 0;
    try {
      if (p.source && p.source.importedByMonth && !p.source.reconciled) fee = (monthlySeries(p, cat) || []).reduce((a, s) => a + (s.amount || 0), 0);
      else { const f = projectFinancials(p, r => getTierRateFromCatalog(r, cat, p)); fee = f ? f.net : 0; }
    } catch (e) { fee = 0; }
    const staffingViaPt = !hasAlloc && ptLines.length > 0;
    const fields = {
      Leader: !!(pj.leadId || pj.lead), Client: !!(pj.client && String(pj.client).trim()), Location: !!(pj.location && String(pj.location).trim()),
      Industry: !!pj.industry, Type: !!pj.projectType, Rating: !!(typeof ratingFor === 'function' ? ratingFor(p) : pj.rating),
      Staffing: hasAlloc || staffingViaPt || smallWorks || finished, 'Fee $': fee > 0 || ptBilled > 0, Date: !!(pj.firstProposalDate || pj.proposalDate),
    };
    const missing = COMPLETENESS_FIELDS.filter(k => !fields[k]);
    // `missing` is what is blank; `chase` is what anyone is asked to fill — empty once the work is finished.
    return { fields, missing, chase: finished ? [] : missing, finished, smallWorks, fee, info: { passthrough: ptLines.length > 0, staffingViaPt,
      staffingSmallWorks: smallWorks && !hasAlloc && !staffingViaPt, staffingNotNeeded: finished && !hasAlloc && !staffingViaPt && !smallWorks, ptBilled } };
  }
  /* ------------------------------------------------------------
     PROJECT INTAKE — what Salesforce needs once a project is booked.
     The intake form (DOC A · Project Intake Process & Form) has 27
     rows. The fee record pre-fills about half; the rest is typed into
     the calculator's Intake section, which appears once the status is
     Won or Active. These are the typed fields — one spec for the
     calculator (which inputs to show, which are required), the intake
     email (which rows they fill) and the tests.
       when(ctx)  → required only in that situation (ctx below)
       optional   → shown, never required
     ctx: { priorsKnown  the system found earlier booked work for the client
            firstAuth    'yes' | 'no' | ''   (forced 'no' when priorsKnown)
            standalone   'standalone' | 'additive' | ''
            feeShare     the proposal carries a broker fee share }
     ------------------------------------------------------------ */
  const INTAKE_TO = 'ppmprojectintake@savills.us';
  const INTAKE_FIELDS = [
    { key: 'firstAuth', label: 'First authorization for this client?', kind: 'select', row: 1,
      options: [['', '— confirm —'], ['yes', 'Yes — first authorization / contract'], ['no', 'No — the client has prior authorizations']], when: c => !c.priorsKnown,
      hint: 'The system found no earlier booked work for this client. Confirm, or say No if the work predates the fee tool.' },
    { key: 'standalone', label: 'Standalone or additive?', kind: 'select', row: 2,
      options: [['', '— select —'], ['standalone', 'Standalone — tracked and invoiced separately'], ['additive', 'Additive — part of a prior authorization']], when: c => c.firstAuth !== 'yes',
      hint: 'Does the client expect this authorization invoiced on its own, or as part of an earlier WA?' },
    { key: 'additiveWith', label: 'Which authorizations go together', kind: 'text', row: 3, when: c => c.standalone === 'additive', placeholder: 'Contract / WA names or numbers this one joins' },
    { key: 'rsf', label: 'RSF', kind: 'text', row: 8, placeholder: 'e.g. 45,000 RSF' },
    { key: 'budget', label: 'Project budget', kind: 'text', row: 9, placeholder: 'e.g. $12.5M construction budget' },
    { key: 'payerEntity', label: 'Payer entity · if different from the client', kind: 'text', row: 10, optional: true, placeholder: 'Leave blank when the contracting entity pays' },
    { key: 'payerAddress', label: 'Payer’s physical address', kind: 'text', row: 12, placeholder: 'Street, city, state, ZIP' },
    { key: 'payerEmail', label: 'Payer email', kind: 'email', row: 14, placeholder: 'ap@client.com' },
    { key: 'payerTerms', label: 'Payer terms', kind: 'text', row: 15, placeholder: 'Net 30, Net 45, Net 60…', list: ['Net 30', 'Net 45', 'Net 60', 'Net 90', 'Due on receipt'] },
    { key: 'invoiceCc', label: 'Copied on invoices · names and emails', kind: 'text', row: 16, placeholder: 'Jane Doe jdoe@client.com; …' },
    { key: 'paymentSchedule', label: 'Payment schedule', kind: 'text', row: 17, placeholder: 'Monthly in arrears, milestone, 50/50…' },
    { key: 'vendorForms', label: 'Vendor onboarding · forms, W9, banking letter', kind: 'text', row: 18, placeholder: 'None, or what the client needs' },
    { key: 'nteExpenses', label: 'Total NTE reimbursable expenses', kind: 'text', row: 20, placeholder: '$0 if none' },
    { key: 'feeBasisNote', label: 'Fee note · fixed fee or timecard', kind: 'text', row: 19, optional: true, placeholder: 'Only if the basis needs explaining' },
    { key: 'dateNote', label: 'Dates note · contract vs work', kind: 'text', row: 21, optional: true, placeholder: 'Only if the contract dates differ from the work' },
    { key: 'feeSplit', label: 'Fee split · % split, broker, office, team', kind: 'text', row: 25, when: c => c.feeShare, placeholder: 'e.g. 20% to J. Smith, Savills NYC, Tenant Rep' },
    { key: 'intlSplit', label: 'International fee split', kind: 'text', row: 26, optional: true, placeholder: 'Leave blank if none' },
    { key: 'thirdParty', label: 'Third-party commission / fees', kind: 'text', row: 27, optional: true, placeholder: 'Leave blank if none' },
  ];
  /** Earlier BOOKED projects for the same client (won, active or closed;
      change orders excluded — they are not separate authorizations), scoped
      to what this user may see. null when the question cannot be asked
      (no client yet). An empty list is "none in the system", which is not
      proof the client is new — the form asks for a confirmation then. */
  function priorBookedForClient(record) {
    const client = String(((record || {}).project || {}).client || '').trim().toLowerCase();
    if (!client) return null;
    const BOOKED = { won: 1, active: 1, closed: 1 };
    let list = listProjects().filter(p => p && p.id !== record.id && !p._deleted && !(isChangeOrder && isChangeOrder(p))
      && String((p.project || {}).client || '').trim().toLowerCase() === client && BOOKED[(p.project || {}).status]);
    list = visibleProjects(list);
    return list.sort((a, b) => ((a.project || {}).name || '').localeCompare((b.project || {}).name || ''));
  }
  const EMAIL_RE = /^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/;
  /** Where the intake stands on one record.
        eligible   the status is Won or Active — the intake applies
        required   the typed fields this record needs (spec entries)
        missing    everything still blank that the email needs: typed fields
                   ({key,label}) and pre-filled ones that happen to be empty
                   ({key,label,auto:true} — fixed in the project section)
        complete   eligible and nothing missing
      opts: { priors (skip the lookup), netFee, scope } */
  function intakeStatus(p, opts) {
    const o = opts || {}; const pj = (p && p.project) || {}; const it = pj.intake || {}; const t = (p && p.timeline) || {};
    const eligible = CO_ELIGIBLE_STATUSES.has(String(pj.status || ''));
    const priors = o.priors !== undefined ? o.priors : priorBookedForClient(p);
    const priorsKnown = Array.isArray(priors) && priors.length > 0;
    const fs = (p && p.assumptions && p.assumptions.feeShare) || {};
    const ctx = { priorsKnown, firstAuth: priorsKnown ? 'no' : String(it.firstAuth || ''), standalone: String(it.standalone || ''), feeShare: !!fs.enabled, priors: priors || [] };
    const val = (k) => String(it[k] == null ? '' : it[k]).trim();
    const required = INTAKE_FIELDS.filter(f => !f.optional && (!f.when || f.when(ctx)));
    const missing = [];
    required.forEach(f => {
      const v = val(f.key);
      if (!v) missing.push({ key: f.key, label: f.label });
      else if (f.kind === 'email' && !EMAIL_RE.test(v)) missing.push({ key: f.key, label: f.label + ' · not a valid address' });
    });
    // priced in the calculator, or imported by month (netTotal is 0 there) — the completeness rule knows both
    let fee = o.netFee > 0 ? o.netFee : 0;
    if (!fee) { try { fee = completenessOf(p, o.catalog).fee || 0; } catch (e) { fee = 0; } }
    const scope = o.scope != null ? o.scope : (pj.projectType || (projectServiceLines ? projectServiceLines(p).join(', ') : ''));
    [['name', 'Project name', pj.name], ['client', 'Client', pj.client], ['industry', 'Industry', pj.industry], ['scope', 'Project type', scope],
     ['location', 'Location · the project’s address', pj.location], ['clientContact', 'Client contact · payer POC', pj.clientContact],
     ['fee', 'Fee · price the project', fee > 0 ? 'x' : ''], ['timeline', 'Timeline', (t.startMonth && t.startYear && t.endMonth && t.endYear) ? 'x' : '']]
      .forEach(([key, label, v]) => { if (!String(v == null ? '' : v).trim()) missing.push({ key, label, auto: true }); });
    return { eligible, required, missing, complete: eligible && !missing.length, values: it, ctx };
  }
  /* ------------------------------------------------------------
     READY TO BILL — the project side telling Finance a month's fee can
     be invoiced. Kept on the project record (the leader's file, which
     they can write), read by Financial Tracking, which shows it on the
     cell and in the pop-up. One entry per month: { at, by, byName }.
     ------------------------------------------------------------ */
  function setReadyToBill(pid, ym, ready) {
    const rec = getProject(pid); if (!rec) throw new Error('Project not found.');
    const pj = rec.project = rec.project || {}; const rb = Object.assign({}, pj.readyToBill || {});
    const k = String(ym); const who = reconWho();
    if (ready) rb[k] = { at: new Date().toISOString(), by: who.by, byName: who.byName }; else delete rb[k];
    if (Object.keys(rb).length) pj.readyToBill = rb; else delete pj.readyToBill;
    const saved = saveProject(rec);
    logActivity('ready-to-bill', pid, { name: pj.name || '', client: pj.client || '', ym: k, ready: !!ready });
    return saved;
  }
  const readyToBillOf = (p, ym) => ((((p || {}).project || {}).readyToBill) || {})[String(ym)] || null;
  /* ------------------------------------------------------------
     INVOICE REQUEST — the close step after the ticks. Every fee
     line-month ticked ready to bill and not yet billed goes into one
     request file for the month: who to invoice (the intake's payer
     details), how much, from which project. Financial Tracking writes
     it to the invoice-requests folder in Box (Box.writeInvoiceRequest)
     for the flow that will one day raise it in Dynamics 365, and stamps
     each tick submitted so the next submit carries only what is new.
     The payer fields may be blank until the intake backfill lands —
     `missing` on each line says what still has to be filled in.
     ------------------------------------------------------------ */
  const PAYER_FIELDS = ['payerEntity', 'payerAddress', 'payerEmail', 'payerTerms', 'invoiceCc', 'paymentSchedule', 'vendorForms', 'nteExpenses'];
  const BILLED_STATUSES = { billed: 1, 'billed-diff': 1, writeoff: 1 };
  /** Ticked fee lines of one month, with everything an invoice needs.
      opts: { catalog, onlyNew (default false: every tick), projects } */
  function buildInvoiceRequest(year, month, opts) {
    const o = opts || {}; const cat = o.catalog || (typeof window !== 'undefined' && window.RATES_CATALOG);
    const key = reconYmOf(year, month); const u = getCurrentUser() || {};
    const list = (o.projects || listProjects()).filter(p => p && !p._deleted && !(isChangeOrder && isChangeOrder(p)));
    const lines = [];
    list.forEach(p => {
      const mark = readyToBillOf(p, key); if (!mark) return;
      if (o.onlyNew && mark.submittedAt) return;
      const cell = reconCell(year, p.id, 'fee', key) || {};
      if (BILLED_STATUSES[cell.status] || (cell.status === 'accrued' && cell.billedIn)) return;   // already billed, the tick is spent
      let planned = 0; try { planned = (reconLinesFor(p, cat).fee || {})[key] || 0; } catch (e) { planned = 0; }
      const amount = cell.amount != null ? Number(cell.amount) : planned;
      if (!(Math.abs(amount) > 0.5)) return;
      const pj = p.project || {}; const it = pj.intake || {}; const lead = resolveLeader(pj.leadId || pj.lead);
      const payer = {}; PAYER_FIELDS.forEach(k => { payer[k] = String(it[k] == null ? '' : it[k]).trim(); });
      if (!payer.payerEntity) payer.payerEntity = pj.client || '';
      const missing = INTAKE_FIELDS.filter(f => !f.optional && PAYER_FIELDS.indexOf(f.key) >= 0 && !payer[f.key]).map(f => f.label.split(' · ')[0]);
      if (!pj.salesforceId) missing.push('Salesforce ID');
      lines.push({
        projectId: p.id, client: pj.client || '', project: pj.name || '', salesforceId: pj.salesforceId || '', projectNumber: pj.projectNumber || '',
        leader: lead ? lead.displayName : (pj.lead || ''), leaderEmail: lead ? (lead.username || '') : '',
        earnedMonth: key, amount: Math.round(amount * 100) / 100, planned: Math.round(planned * 100) / 100, status: cell.status || '',
        payer, feeBasis: (p.assumptions || {}).feeBasis === 'nte' ? 'nte' : 'fixed', note: cell.note || '',
        readyAt: mark.at || '', readyBy: mark.byName || mark.by || '', submittedAt: mark.submittedAt || '', submissionId: mark.submissionId || '',
        missing,
      });
    });
    lines.sort((a, b) => a.client.localeCompare(b.client) || a.project.localeCompare(b.project));
    const at = new Date().toISOString();
    return { schemaVersion: 1, kind: 'invoice-request', id: 'invoice-request-' + key + '-' + at.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-'),
      month: key, at, by: { login: u.username || '', name: u.name || u.username || '' }, app: (typeof location !== 'undefined' ? location.origin : ''),
      counts: { lines: lines.length, amount: Math.round(lines.reduce((a, l) => a + l.amount, 0) * 100) / 100, resubmitted: lines.filter(l => l.submittedAt).length, incomplete: lines.filter(l => l.missing.length).length },
      lines };
  }
  /** After the file is safely written: stamp every tick in the request as
      submitted (date + request id) so "new since last submit" means something. */
  function markReadyToBillSubmitted(req) {
    assertReconAdmin();
    const r = req || {}; const key = String(r.month || ''); const at = r.at || new Date().toISOString();
    let n = 0;
    (r.lines || []).forEach(l => {
      const rec = getProject(l.projectId); if (!rec) return;
      const pj = rec.project = rec.project || {}; const rb = Object.assign({}, pj.readyToBill || {});
      if (!rb[key]) return;
      rb[key] = Object.assign({}, rb[key], { submittedAt: at, submissionId: r.id || '' });
      pj.readyToBill = rb; saveProject(rec); n++;
      logActivity('invoice-request', rec.id, { name: pj.name || '', client: pj.client || '', ym: key, amount: l.amount, requestId: r.id || '' });
    });
    return n;
  }
  /* ------------------------------------------------------------
     FINANCIAL TRACKING (TEST) — Finance's working sheet, one month of
     work performed at a time, modelled on Emily's accrual/billing book.
     Lives beside the original revenue book (rev.recon) in its own
     namespace so neither page can disturb the other:

       rev.fin.lines['pid|line|ym']  what Finance decided about one
         line-month: accruedIn/accruedAmt, billedIn/billedAmt/invoice/
         billedDate, hold (accrued · bill TBD), flag (approval | cr), note.
         EARNED is never stored here — it is the revenue leader's number,
         read live from the record, and locked on this page.
       rev.fin.cycles['YYYY-MM']     the three snapshots of a cycle (the
         work-performed month): flash, final, eom — each { at, by, values }
         where values = the working amount of every line for the cycle
         month and the two after it. The cycle's PRIOR EOM column is the
         previous cycle's eom snapshot read for this month.
       rev.fin.opening[pid]          the unbilled schedule's opening balance.
     ------------------------------------------------------------ */
  const FIN_FLAGS = { '': 'auto', approval: 'Awaiting invoice approval', cr: 'Discuss with CR' };
  const FIN_STATUS = {
    billed: 'Billed', confirm: 'Not yet billed · requires confirmation', approval: 'Awaiting invoice approval', cr: 'Discuss with CR', hold: 'Accrued · bill TBD', planned: 'Planned', none: 'Nothing this month',
  };
  const finKey = (pid, line, ym) => pid + '|' + line + '|' + ym;
  const finYmPlus = (k, n) => { const [y, m] = String(k).split('-').map(Number); const d = new Date(y, m - 1 + n, 1); return reconYmOf(d.getFullYear(), d.getMonth() + 1); };
  const finNowYm = () => { const d = new Date(); return reconYmOf(d.getFullYear(), d.getMonth() + 1); };
  function finDb() { const r = readRevenue(); const f = r.fin || {}; return { lines: f.lines || {}, cycles: f.cycles || {}, opening: f.opening || {}, asked: f.asked || {} }; }
  function finEdit(fn) {
    assertWritable();
    const rev = readRevenue(); rev.fin = rev.fin || {}; rev.fin.lines = rev.fin.lines || {}; rev.fin.cycles = rev.fin.cycles || {}; rev.fin.opening = rev.fin.opening || {}; rev.fin.asked = rev.fin.asked || {};
    const res = fn(rev.fin); writeRevenue(rev); return res;
  }
  function finLine(pid, line, ym) { return finDb().lines[finKey(pid, line, ym)] || null; }
  const finYmOk = (v) => v == null || v === '' || /^\d{4}-\d{2}$/.test(String(v));
  /** Finance's decision on one line-month. Any field left out is kept; null
      clears it. Clearing everything removes the record. */
  function setFinLine(pid, line, ym, patch) {
    assertReconAdmin();
    const x = patch || {}; const key = finKey(pid, line, ym); const who = reconWho();
    ['accruedIn', 'billedIn'].forEach(k => { if (k in x && !finYmOk(x[k])) throw new Error(k + ' must be a month (YYYY-MM).'); });
    return finEdit(f => {
      const c = Object.assign({}, f.lines[key] || {});
      const num = (v) => (v == null || v === '') ? null : Number(v);
      if ('accruedIn' in x) { if (x.accruedIn) c.accruedIn = String(x.accruedIn); else delete c.accruedIn; }
      if ('accruedAmt' in x) { const n = num(x.accruedAmt); if (n == null) delete c.accruedAmt; else c.accruedAmt = n; }
      if ('billedIn' in x) { if (x.billedIn) c.billedIn = String(x.billedIn); else delete c.billedIn; }
      if ('billedAmt' in x) { const n = num(x.billedAmt); if (n == null) delete c.billedAmt; else c.billedAmt = n; }
      if ('invoice' in x) { const t = String(x.invoice || '').trim(); if (t) c.invoice = t; else delete c.invoice; }
      if ('billedDate' in x) { const t = String(x.billedDate || '').trim(); if (t) c.billedDate = t; else delete c.billedDate; }
      if ('hold' in x) { if (x.hold) c.hold = true; else delete c.hold; }
      if ('flag' in x) { if (x.flag && FIN_FLAGS[x.flag]) c.flag = x.flag; else delete c.flag; }
      if ('note' in x) { const t = String(x.note || '').trim(); if (t) c.note = t; else delete c.note; }
      const empty = !Object.keys(c).some(k => !['at', 'by', 'byName'].includes(k));
      if (empty) delete f.lines[key];
      else { c.at = new Date().toISOString(); c.by = who.by; c.byName = who.byName; f.lines[key] = c; }
      const p = getProject(pid);
      logActivity('fin-line', pid, { name: (p && p.project && p.project.name) || '', client: (p && p.project && p.project.client) || '', ym, line,
        accruedIn: c.accruedIn, accruedAmt: c.accruedAmt, billedIn: c.billedIn, billedAmt: c.billedAmt, invoice: c.invoice, hold: !!c.hold, flag: c.flag || '', cleared: empty });
      return empty ? null : c;
    });
  }
  /** One line-month as the sheet reads it: the leader's earned number, what
      Finance accrued and billed, and the status those imply. `opts.timecard`
      makes the accrual follow the billed amount, as a time-card line does. */
  function finWorking(pid, line, ym, earned, opts) {
    const o = opts || {}; const c = finLine(pid, line, ym) || {};
    const e = earned == null ? 0 : Number(earned);
    const billed = c.billedIn ? (c.billedAmt != null ? c.billedAmt : null) : null;
    const accruedAmt = c.accruedAmt != null ? c.accruedAmt : ((o.timecard && billed != null) ? billed : e);
    const accruedIn = c.accruedIn || ym;
    const now = o.now || finNowYm();
    let status;
    if (c.billedIn && billed != null) status = 'billed';
    else if (c.hold) status = 'hold';
    else if (c.flag === 'approval') status = 'approval';
    else if (c.flag === 'cr') status = 'cr';
    else if (Math.abs(accruedAmt) < 0.005 && Math.abs(e) < 0.005) status = 'none';
    else status = ym <= now ? 'confirm' : 'planned';
    const accruedNotBilled = (status === 'billed') ? Math.round((accruedAmt - billed) * 100) / 100 : accruedAmt;
    return { earned: e, accruedIn, accruedAmt, billedIn: c.billedIn || null, billedAmt: billed, invoice: c.invoice || '', billedDate: c.billedDate || '',
      hold: !!c.hold, flag: c.flag || '', note: c.note || '', status, statusLabel: FIN_STATUS[status], accruedNotBilled, set: !!finLine(pid, line, ym), at: c.at || null, byName: c.byName || '' };
  }
  function finCycle(ym) { return finDb().cycles[String(ym)] || null; }
  function finSnapshot(ym, kind) { const c = finCycle(ym); return (c && c[kind]) || null; }
  /** Freeze the working amounts as flash / final / eom for a cycle. `values`
      is { 'pid|line|ym': amount } — finSnapshotValues builds it. */
  function takeFinSnapshot(ym, kind, values, opts) {
    assertReconAdmin();
    if (!/^(flash|final|eom)$/.test(kind)) throw new Error('Unknown snapshot "' + kind + '".');
    const who = reconWho(); const o = opts || {};
    return finEdit(f => {
      const c = f.cycles[String(ym)] = f.cycles[String(ym)] || {};
      if (c[kind] && !o.replace) throw new Error('The ' + kind + ' snapshot for ' + ym + ' was already taken on ' + c[kind].at + '.');
      c[kind] = { at: new Date().toISOString(), by: who.by, byName: who.byName, values: Object.assign({}, values || {}), lines: Object.keys(values || {}).length };
      logActivity('fin-snapshot', null, { ym, kind, lines: c[kind].lines, replaced: !!(o.replace) });
      return c[kind];
    });
  }
  /** The projects the sheet covers: every live record that bills (change
      orders roll into their parent; dead pursuits bill nothing). */
  function finProjects() { return listProjects().filter(p => p && !p._deleted && !(isChangeOrder && isChangeOrder(p)) && !isDeadPursuit(p)); }
  const finTimecard = (p) => ((p.assumptions || {}).feeBasis === 'nte');
  /** Every line of every project with something in `ym` (an earned figure
      or a decision), as the sheet's rows, with the cycle's snapshots and
      deltas. `cycle` = the work-performed month the sheet is open on. */
  function finRows(cycle, catalog, opts) {
    const o = opts || {}; const cat = catalog || (typeof window !== 'undefined' && window.RATES_CATALOG);
    const ym = String(cycle); const prior = finSnapshot(finYmPlus(ym, -1), 'eom'); const flash = finSnapshot(ym, 'flash'), fin = finSnapshot(ym, 'final'), eom = finSnapshot(ym, 'eom');
    const out = []; const lines = finDb().lines;
    (o.projects || finProjects()).forEach(p => {
      const pj = p.project || {}; const L = reconLinesFor(p, cat); const tc = finTimecard(p);
      const lead = resolveLeader(pj.leadId || pj.lead);
      (L.all || []).forEach(Lx => {
        const earned = (Lx.byMonth || {})[ym] || 0; const key = finKey(p.id, Lx.id, ym);
        if (Math.abs(earned) < 0.005 && !lines[key]) return;
        const w = finWorking(p.id, Lx.id, ym, earned, { timecard: tc, now: o.now });
        const snap = (s) => (s && s.values && s.values[key] != null) ? s.values[key] : null;
        const r = { p, pj, pid: p.id, line: Lx.id, kind: Lx.kind, label: Lx.label, key, timecard: tc,
          leader: lead ? lead.displayName : (pj.lead || ''), projectId: pj.salesforceId || pj.projectNumber || '',
          broker: Lx.kind === 'share' ? String(((p.assumptions || {}).feeShare || {}).broker || Lx.label.replace(/^Fee share · /, '')) : '',
          earned, work: w, priorEom: snap(prior), flash: snap(flash), final: snap(fin), eomSnap: snap(eom), eom: w.accruedAmt };
        const d = (a, b) => (a == null || b == null) ? null : Math.round((a - b) * 100) / 100;
        r.dPriorFlash = d(r.flash, r.priorEom); r.dFinalFlash = d(r.final, r.flash); r.dEomFinal = d(r.eom, r.final); r.dBilledEom = w.billedAmt != null ? d(w.billedAmt, r.eom) : null;
        out.push(r);
      });
    });
    const kindRank = { fee: 0, pass: 1, share: 2 };
    return out.sort((a, b) => (a.pj.client || '').localeCompare(b.pj.client || '') || (a.pj.name || '').localeCompare(b.pj.name || '') || (kindRank[a.kind] - kindRank[b.kind]) || a.line.localeCompare(b.line));
  }
  /** The working amounts to freeze for a cycle: this month and the two after. */
  function finSnapshotValues(cycle, catalog) {
    const vals = {}; const ym = String(cycle);
    [0, 1, 2].forEach(n => finRows(finYmPlus(ym, n), catalog).forEach(r => { vals[r.key] = r.eom; }));
    return vals;
  }
  /** The unbilled schedule's own line: the opening balance Finance types
      from history (what was accrued and not yet billed at the prior year
      end) and the comment they keep on the line. */
  function finOpening(pid, line) { return finDb().opening[pid + '|' + line] || null; }
  function setFinOpening(pid, line, patch) {
    assertReconAdmin();
    const key = pid + '|' + line; const x = patch || {}; const who = reconWho();
    return finEdit(f => {
      const c = Object.assign({}, f.opening[key] || {});
      if ('amount' in x) { const n = (x.amount == null || x.amount === '') ? null : Number(x.amount); if (n == null || !isFinite(n)) delete c.amount; else c.amount = n; }
      if ('comment' in x) { const t = String(x.comment || '').trim(); if (t) c.comment = t; else delete c.comment; }
      const empty = c.amount == null && !c.comment;
      if (empty) delete f.opening[key];
      else { c.at = new Date().toISOString(); c.by = who.by; c.byName = who.byName; f.opening[key] = c; }
      const p = getProject(pid);
      logActivity('fin-opening', pid, { name: (p && p.project && p.project.name) || '', client: (p && p.project && p.project.client) || '', line, amount: c.amount, comment: c.comment, cleared: empty });
      return empty ? null : c;
    });
  }
  /** The schedule of unbilled fees through `asOf` (YYYY-MM): per line, the
      opening balance, each month of the year's accruals less billings, the
      running balance, and a comment. Derived from the same line-months the
      sheet shows — an accrual lands in its accrued month, a billing in its
      billed month; months before the year are history (the opening
      balance), months after the cutoff are not reached. */
  function finUnbilled(asOf, catalog, opts) {
    const o = opts || {}; const cat = catalog || (typeof window !== 'undefined' && window.RATES_CATALOG);
    const end = String(asOf); const start = end.slice(0, 4) + '-01';
    const months = []; for (let k = start; k <= end; k = finYmPlus(k, 1)) months.push(k);
    const db = finDb(); const out = [];
    (o.projects || finProjects()).forEach(p => {
      const pj = p.project || {}; const L = reconLinesFor(p, cat); const tc = finTimecard(p);
      const lead = resolveLeader(pj.leadId || pj.lead);
      (L.all || []).forEach(Lx => {
        const lk = p.id + '|' + Lx.id; const op = db.opening[lk] || {};
        const yms = new Set(Object.keys(Lx.byMonth || {}).filter(k => Math.abs(Lx.byMonth[k]) >= 0.005));
        Object.keys(db.lines).forEach(k => { const i = k.lastIndexOf('|'); if (k.slice(0, i) === lk) yms.add(k.slice(i + 1)); });
        const acc = {}, bill = {}; const notes = []; let lastBill = null; let lastOpen = null;
        [...yms].sort().forEach(ym => {
          const w = finWorking(p.id, Lx.id, ym, (Lx.byMonth || {})[ym] || 0, { timecard: tc, now: o.now });
          if (w.accruedIn >= start && w.accruedIn <= end && Math.abs(w.accruedAmt) >= 0.005) acc[w.accruedIn] = (acc[w.accruedIn] || 0) + w.accruedAmt;
          if (w.billedIn && w.billedAmt != null && w.billedIn >= start && w.billedIn <= end) { bill[w.billedIn] = (bill[w.billedIn] || 0) + w.billedAmt; if (!lastBill || w.billedIn >= lastBill.ym) lastBill = { ym: w.billedIn, date: w.billedDate, invoice: w.invoice }; }
          if (ym <= end) { if (w.note) notes.push({ ym, note: w.note }); if (w.status !== 'billed' && w.status !== 'none' && w.status !== 'planned' && w.accruedIn <= end) lastOpen = w; }
        });
        const opening = op.amount != null ? op.amount : 0;
        if (Math.abs(opening) < 0.005 && !Object.keys(acc).length && !Object.keys(bill).length && !op.comment) return;
        let run = opening; const byMonth = {};
        months.forEach(m => { const a = acc[m] || 0, b = bill[m] || 0; run = Math.round((run + a - b) * 100) / 100; byMonth[m] = { acc: a, bill: b, net: Math.round((a - b) * 100) / 100, ytd: run }; });
        let auto = '';
        if (Math.abs(run) < 0.5 && lastBill) auto = 'Billed ' + (lastBill.date || lastBill.ym) + (lastBill.invoice ? ' · ' + lastBill.invoice : '');
        else if (notes.length) auto = notes[notes.length - 1].note;
        else if (lastOpen) auto = lastOpen.statusLabel;
        else if (Math.abs(run) >= 0.5 && Math.abs(opening) >= 0.5 && !Object.keys(acc).length && !Object.keys(bill).length) auto = 'Carried from ' + (Number(end.slice(0, 4)) - 1);
        out.push({ p, pj, pid: p.id, line: Lx.id, kind: Lx.kind, label: Lx.label, key: lk, timecard: tc, leader: lead ? lead.displayName : (pj.lead || ''), projectId: pj.salesforceId || pj.projectNumber || '',
          broker: Lx.kind === 'share' ? String(((p.assumptions || {}).feeShare || {}).broker || Lx.label.replace(/^Fee share · /, '')) : '',
          opening, openingSet: op.amount != null, byMonth, closing: run, comment: op.comment || '', autoComment: auto, at: op.at || null, byName: op.byName || '' });
      });
    });
    const kindRank = { fee: 0, pass: 1, share: 2 };
    out.sort((a, b) => (a.pj.client || '').localeCompare(b.pj.client || '') || (a.pj.name || '').localeCompare(b.pj.name || '') || (kindRank[a.kind] - kindRank[b.kind]) || a.line.localeCompare(b.line));
    const totals = { opening: out.reduce((t, r) => t + r.opening, 0), closing: out.reduce((t, r) => t + r.closing, 0), byMonth: {} };
    months.forEach(m => { totals.byMonth[m] = { net: out.reduce((t, r) => t + r.byMonth[m].net, 0), ytd: out.reduce((t, r) => t + r.byMonth[m].ytd, 0) }; });
    return { asOf: end, start, months, rows: out, totals };
  }
  /* ---------- follow-ups: the rules Finance runs over the sheet ---------- */
  const FIN_RULES = {
    'earned-idle': { label: 'Earned, nothing accrued or billed', hint: 'a past month, 30+ days, no record and no EOM taken', audience: 'leader' },
    'accrued-unbilled': { label: 'Accrued, not billed', hint: '60+ days, no "bill TBD" hold', audience: 'leader' },
    'eom-moved': { label: 'EOM moved from Final', hint: 'with no note on the line', audience: 'finance' },
    'share-no-broker': { label: 'Fee share with no broker named', hint: 'this year', audience: 'leader' },
  };
  const finMonthName = (ym) => { const [y, m] = String(ym).split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }); };
  /** Everything that trips a rule, one item per line-month, with who to ask
      and what to ask. `opts.today` fixes the clock for tests. Looks back
      twelve months; finished rules (billed, held, nothing earned) are quiet. */
  function finFollowUps(catalog, opts) {
    const o = opts || {}; const cat = catalog || (typeof window !== 'undefined' && window.RATES_CATALOG);
    const today = o.today ? new Date(o.today) : new Date(); today.setHours(0, 0, 0, 0);
    const nowYm = reconYmOf(today.getFullYear(), today.getMonth() + 1); const floor = finYmPlus(nowYm, -12);
    const daysSinceEnd = (ym) => { const [y, m] = String(ym).split('-').map(Number); return Math.floor((today - new Date(y, m, 0)) / 86400000); };
    const asked = finDb().asked; const items = [];
    const push = (rule, p, line, kind, label, ym, amount, since, ask) => {
      const pj = p.project || {}; const lead = resolveLeader(pj.leadId || pj.lead); const id = rule + '|' + p.id + '|' + line + '|' + ym;
      items.push({ id, rule, ruleLabel: FIN_RULES[rule].label, audience: FIN_RULES[rule].audience, pid: p.id, p, pj, line, kind, label, ym, amount: Math.round(amount * 100) / 100, since, ask,
        leader: lead ? lead.displayName : (pj.lead || ''), leaderId: lead ? lead.id : '', email: lead ? (lead.username || '') : '', projectId: pj.salesforceId || pj.projectNumber || '', asked: asked[id] || null });
    };
    (o.projects || finProjects()).forEach(p => {
      const L = reconLinesFor(p, cat); const tc = finTimecard(p);
      (L.all || []).forEach(Lx => {
        if (Lx.kind === 'share' && Lx.id === 'share' && !String(((p.assumptions || {}).feeShare || {}).broker || '').trim()) {
          const yr = nowYm.slice(0, 4); const total = Object.keys(Lx.byMonth || {}).filter(k => k.slice(0, 4) === yr).reduce((t, k) => t + Lx.byMonth[k], 0);
          if (Math.abs(total) >= 0.5) push('share-no-broker', p, Lx.id, Lx.kind, Lx.label, yr, total, null, 'The fee share has no broker named. Add the broker on the calculator so the sheet and the unbilled schedule carry the name.');
        }
        if (Lx.kind !== 'fee') return;   // the fee line carries the accrual and billing; its shares and pass-throughs follow it
        Object.keys(Lx.byMonth || {}).sort().forEach(ym => {
          const earned = Lx.byMonth[ym]; if (Math.abs(earned) < 0.5 || ym >= nowYm || ym < floor) return;
          const w = finWorking(p.id, Lx.id, ym, earned, { timecard: tc, now: nowYm });
          if (w.status === 'billed' || w.status === 'hold' || w.status === 'none') return;
          // Finance has looked at a month once it has a record, or once the cycle's EOM snapshot is taken (that is the accrual going into the books).
          const seen = w.set || !!finSnapshot(ym, 'eom');
          if (!seen) { const d = daysSinceEnd(ym); if (d >= 30) push('earned-idle', p, Lx.id, Lx.kind, Lx.label, ym, earned, d, d >= 60 ? 'Two months with nothing accrued or billed against this. Confirm the schedule, or move it in Revenue Projections.' : 'Did the work happen in ' + finMonthName(ym) + '? If it did, Finance will accrue it; if it has moved, update Revenue Projections.'); }
          else if (w.billedAmt == null) { const d = daysSinceEnd(w.accruedIn); if (d >= 60) push('accrued-unbilled', p, Lx.id, Lx.kind, Lx.label, ym, w.accruedAmt, d, 'Accrued since ' + finMonthName(w.accruedIn) + ' and not billed. Is there a reason not to bill, or should it be held as bill TBD?'); }
        });
      });
    });
    Object.keys(finDb().cycles).sort().forEach(cycle => {
      const fin = finSnapshot(cycle, 'final'); if (!fin) return;
      finRows(cycle, cat, { now: nowYm, projects: o.projects }).forEach(r => {
        if (r.dEomFinal == null || Math.abs(r.dEomFinal) < 0.5 || r.work.note) return;
        push('eom-moved', r.p, r.line, r.kind, r.label, cycle, r.dEomFinal, Math.floor((today - new Date(fin.at)) / 86400000), 'EOM is ' + (r.dEomFinal < 0 ? 'down' : 'up') + ' $' + Math.round(Math.abs(r.dEomFinal)).toLocaleString() + ' from the Final number with no note. Say why on the line.');
      });
    });
    const rank = { 'earned-idle': 0, 'accrued-unbilled': 1, 'eom-moved': 2, 'share-no-broker': 3 };
    items.sort((a, b) => (a.leader || 'zzz').localeCompare(b.leader || 'zzz') || rank[a.rule] - rank[b.rule] || (b.since || 0) - (a.since || 0) || (a.pj.client || '').localeCompare(b.pj.client || ''));
    const counts = {}; Object.keys(FIN_RULES).forEach(k => { counts[k] = items.filter(i => i.rule === k).length; });
    return { items, counts, today: today.toISOString().slice(0, 10) };
  }
  /** One follow-up email per revenue leader, in the house shell. */
  function finFollowUpEmail(leader, items, opts) {
    const o = opts || {}; const first = String(leader || '').split(' ')[0] || 'there';
    const dl = o.deadline ? new Date(o.deadline) : null;
    const when = dl && !isNaN(dl) ? new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(dl) : '';
    const short = dl && !isNaN(dl) ? new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(dl) : '';
    const n = items.length; const F = MAIL_FONT;
    const money = (v) => fmtMoney(v || 0);
    const rows = items.map(i => '<tr><td style="padding:7px 10px;border-bottom:1px solid #EFEDE7;font-family:' + F + ';font-size:13px"><b>' + escHtml((i.pj.client ? i.pj.client + ' — ' : '') + (i.pj.name || 'Untitled')) + '</b>' + (i.projectId ? '<br><span style="color:#79828C;font-size:11.5px">' + escHtml(i.projectId) + '</span>' : '') + '</td>' +
      '<td style="padding:7px 10px;border-bottom:1px solid #EFEDE7;font-family:' + F + ';font-size:13px;white-space:nowrap">' + escHtml(/^\d{4}-\d{2}$/.test(i.ym) ? finMonthName(i.ym) : i.ym) + '</td>' +
      '<td style="padding:7px 10px;border-bottom:1px solid #EFEDE7;font-family:' + F + ';font-size:13px;text-align:right;white-space:nowrap">' + money(i.amount) + '</td>' +
      '<td style="padding:7px 10px;border-bottom:1px solid #EFEDE7;font-family:' + F + ';font-size:13px">' + escHtml(i.ruleLabel) + (i.since != null ? ' · ' + i.since + ' days' : '') + '<br><span style="color:#4f5668">' + escHtml(i.ask) + '</span></td></tr>').join('');
    const table = '<table role="presentation" width="100%" style="border-collapse:collapse;margin:6px 0 4px;font-family:' + F + '"><tr>' + ['Project', 'Month', 'Amount', 'What we need'].map((h, k) => '<th style="text-align:' + (k === 2 ? 'right' : 'left') + ';padding:6px 10px;border-bottom:2px solid #25273A;font-family:' + F + ';font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#79828C">' + h + '</th>').join('') + '</tr>' + rows + '</table>';
    const paras = ['Hi ' + escHtml(first) + ',',
      'Finance is closing the month and ' + (n === 1 ? 'one line on your projects needs' : n + ' lines on your projects need') + ' an answer' + (when ? ' by <b>' + escHtml(when) + '</b>' : '') + ':',
      table,
      'Reply to this email with the answer, or update Revenue Projections and Finance will pick it up at the next flash.'];
    const html = noticeHtml('Revenue follow-up · ' + n + ' item' + (n === 1 ? '' : 's'), paras, { href: o.link || appPageUrl('Revenue Projections.html'), label: 'Open Revenue Projections' }, (o.by ? 'Sent by ' + o.by + ' from Financial Tracking. ' : '') + 'Each item is one line on the monthly sheet; the leader owns the answer, Finance owns the books.', { wide: true });
    const text = 'Hi ' + first + ',\n\nFinance is closing the month and ' + n + ' line' + (n === 1 ? '' : 's') + ' on your projects need' + (n === 1 ? 's' : '') + ' an answer' + (when ? ' by ' + when : '') + ':\n\n' +
      items.map(i => '- ' + (i.pj.client ? i.pj.client + ' — ' : '') + (i.pj.name || 'Untitled') + ' · ' + (/^\d{4}-\d{2}$/.test(i.ym) ? finMonthName(i.ym) : i.ym) + ' · ' + money(i.amount) + ' · ' + i.ruleLabel + (i.since != null ? ' · ' + i.since + ' days' : '') + '\n  ' + i.ask).join('\n') +
      '\n\nReply with the answer, or update Revenue Projections and Finance will pick it up at the next flash.\n' + (o.link || appPageUrl('Revenue Projections.html'));
    return { subject: 'PPM revenue follow-up · ' + n + ' item' + (n === 1 ? '' : 's') + (short ? ' · due ' + short : ''), html, text, count: n };
  }
  /** Remember that these items were asked, so the list can say so and the
      next round does not re-tick them straight away. */
  function markFinAsked(items, opts) {
    assertReconAdmin(); const o = opts || {}; const who = reconWho(); const at = new Date().toISOString();
    return finEdit(f => {
      (items || []).forEach(i => { f.asked[i.id] = { at, by: who.by, byName: who.byName, to: o.to || '', deadline: o.deadline || '' }; });
      logActivity('fin-followup', null, { leader: o.leader || '', to: o.to || '', items: (items || []).length, names: [...new Set((items || []).map(i => (i.pj || {}).name || ''))].filter(Boolean).join(', '), deadline: o.deadline || '', edited: !!o.edited });
      return (items || []).length;
    });
  }
  /** The year, every line, in the shape of Revenue Projections: per line
      the earned figure in its work month, and the same money placed on the
      accrued basis (in its accrued month, at the accrued amount) and the
      billed basis (in its billed month, at the billed amount). Fee shares
      and pass-throughs are their own rows. Nothing here edits earned. */
  function finAnnual(year, catalog, opts) {
    const o = opts || {}; const cat = catalog || (typeof window !== 'undefined' && window.RATES_CATALOG);
    const y = String(year); const months = []; for (let m = 1; m <= 12; m++) months.push(reconYmOf(Number(y), m));
    const db = finDb(); const out = [];
    (o.projects || finProjects()).forEach(p => {
      const pj = p.project || {}; const L = reconLinesFor(p, cat); const tc = finTimecard(p); const lead = resolveLeader(pj.leadId || pj.lead);
      (L.all || []).forEach(Lx => {
        const lk = p.id + '|' + Lx.id;
        const yms = new Set(Object.keys(Lx.byMonth || {}).filter(k => Math.abs(Lx.byMonth[k]) >= 0.005));
        Object.keys(db.lines).forEach(k => { const i = k.lastIndexOf('|'); if (k.slice(0, i) === lk) yms.add(k.slice(i + 1)); });
        const cells = {}; const basis = { earned: {}, accrued: {}, billed: {} }; let any = false;
        [...yms].sort().forEach(ym => {
          const earned = (Lx.byMonth || {})[ym] || 0; const w = finWorking(p.id, Lx.id, ym, earned, { timecard: tc, now: o.now });
          if (ym.slice(0, 4) === y) { cells[ym] = { earned, work: w }; if (Math.abs(earned) >= 0.005 || w.set) any = true; basis.earned[ym] = (basis.earned[ym] || 0) + earned; }
          if (w.accruedIn.slice(0, 4) === y && Math.abs(w.accruedAmt) >= 0.005) { basis.accrued[w.accruedIn] = (basis.accrued[w.accruedIn] || 0) + w.accruedAmt; any = true; }
          if (w.billedIn && w.billedAmt != null && w.billedIn.slice(0, 4) === y) { basis.billed[w.billedIn] = (basis.billed[w.billedIn] || 0) + w.billedAmt; any = true; }
        });
        if (!any) return;
        const tot = (b) => Object.keys(b).reduce((t, k) => t + b[k], 0);
        out.push({ p, pj, pid: p.id, line: Lx.id, kind: Lx.kind, label: Lx.label, key: lk, timecard: tc, leader: lead ? lead.displayName : (pj.lead || ''), projectId: pj.salesforceId || pj.projectNumber || '',
          broker: Lx.kind === 'share' ? String(((p.assumptions || {}).feeShare || {}).broker || Lx.label.replace(/^Fee share · /, '')) : '',
          cells, basis, total: { earned: tot(basis.earned), accrued: tot(basis.accrued), billed: tot(basis.billed) } });
      });
    });
    const kindRank = { fee: 0, pass: 1, share: 2 };
    out.sort((a, b) => (a.pj.client || '').localeCompare(b.pj.client || '') || (a.pj.name || '').localeCompare(b.pj.name || '') || (kindRank[a.kind] - kindRank[b.kind]) || a.line.localeCompare(b.line));
    const totals = {};
    ['earned', 'accrued', 'billed'].forEach(b => {
      const t = { byMonth: {}, gross: 0, share: 0, net: 0 };
      months.forEach(m => { const g = out.filter(r => r.kind !== 'share').reduce((x, r) => x + (r.basis[b][m] || 0), 0); const sh = out.filter(r => r.kind === 'share').reduce((x, r) => x + (r.basis[b][m] || 0), 0); t.byMonth[m] = { gross: g, share: sh, net: g + sh }; t.gross += g; t.share += sh; });
      t.net = t.gross + t.share; totals[b] = t;
    });
    return { year: y, months, rows: out, totals };
  }
  /** The cycle's state for the stepper. */
  function finCycleState(cycle) {
    const c = finCycle(cycle) || {};
    return { flash: c.flash || null, final: c.final || null, eom: c.eom || null, lockedAt: c.lockedAt || null, priorEom: finSnapshot(finYmPlus(String(cycle), -1), 'eom') };
  }
  /** The weekly digest, pre-rendered per leader so the sending flow only
      loops and mails: who, how many, and an email with one deep link per
      project. Finished work (closed, lost, or a timeline already past) is
      history and is not nagged — see isFinished. */
  function buildCompletenessDigest(opts) {
    const o = opts || {}; const cat = o.catalog || window.RATES_CATALOG;
    const live = listProjects().filter(p => !(isChangeOrder && isChangeOrder(p)) && !isFinished(p));
    const groups = {};   // leaderId|'unassigned' -> rows
    const ledCount = {}; // leaderId|'unassigned' -> every live project they lead, complete or not
    live.forEach(p => {
      const pj = p.project || {}; const l = resolveLeader(pj.leadId || pj.lead);
      const key = l ? l.id : 'unassigned';
      ledCount[key] = (ledCount[key] || 0) + 1;
      const c = completenessOf(p, cat); if (!c.missing.length) return;
      (groups[key] = groups[key] || []).push({ id: p.id, name: pj.name || 'Untitled', client: pj.client || '', status: pj.status || '', missing: c.missing, updatedAt: p.updatedAt || '' });
    });
    const CAP = 20;   // the most incomplete first; the rest wait on Data Entry Status
    const statusPage = appPageUrl('Data Entry Status.html');
    const link = (id) => appPageUrl('Universal Fee Calculator.html') + '?id=' + encodeURIComponent(id);
    const leaders = Object.keys(groups).map(key => {
      const l = key === 'unassigned' ? null : leaderById(key);
      const rows = groups[key].sort((a, b) => b.missing.length - a.missing.length || a.client.localeCompare(b.client) || a.name.localeCompare(b.name));
      const name = l ? l.displayName : 'Unassigned projects';
      const email = l ? String(l.username || '').toLowerCase() : adminEmails().join(';');
      const byField = {}; rows.forEach(r => r.missing.forEach(f => { byField[f] = (byField[f] || 0) + 1; }));
      const n = rows.length, led = ledCount[key] || n, blanks = rows.reduce((a, r) => a + r.missing.length, 0);
      const topField = Object.entries(byField).sort((a, b) => b[1] - a[1])[0];
      const shown = rows.slice(0, CAP), more = rows.length - shown.length;
      const stat = (v, lab) => '<td style="padding:10px 14px;background:#F6F5F1;border-right:4px solid #fff;vertical-align:top"><div style="font-size:22px;font-weight:800;color:#25273A;line-height:1.1">' + v + '</div><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#79828C;margin-top:3px">' + lab + '</div></td>';
      const summary = '<table style="border-collapse:collapse;width:100%;margin:4px 0 14px"><tr>' +
        stat(led, (l ? 'projects you lead' : 'projects with no leader')) + stat(n, 'need a detail') + stat(blanks, 'blank field' + (blanks === 1 ? '' : 's')) +
        stat(topField ? escHtml(topField[0]) : '—', 'missing most often' + (topField ? ' · ' + topField[1] : '')) + '</tr></table>';
      const table = '<table style="border-collapse:collapse;font-size:13px;width:100%">' +
        '<tr><th style="text-align:left;padding:6px 10px 6px 0;border-bottom:1px solid #D9D6CE;color:#79828C;font-weight:600">Project</th><th style="text-align:left;padding:6px 10px 6px 0;border-bottom:1px solid #D9D6CE;color:#79828C;font-weight:600">Client</th><th style="text-align:left;padding:6px 0;border-bottom:1px solid #D9D6CE;color:#79828C;font-weight:600">Still missing</th></tr>' +
        shown.map(r => '<tr><td style="padding:7px 10px 7px 0;border-bottom:1px solid #EFEDE7;vertical-align:top"><a href="' + escHtml(link(r.id)) + '" style="color:#25273A;font-weight:700;text-decoration:underline">' + escHtml(r.name) + '</a><div style="font-size:11px;color:#79828C">' + escHtml(r.status) + '</div></td>' +
          '<td style="padding:7px 10px 7px 0;border-bottom:1px solid #EFEDE7;vertical-align:top">' + escHtml(r.client) + '</td>' +
          '<td style="padding:7px 0;border-bottom:1px solid #EFEDE7;vertical-align:top">' + r.missing.map(f => '<span style="display:inline-block;background:#FBE9EA;color:#A6131A;font-size:11px;font-weight:700;padding:2px 7px;margin:0 4px 4px 0">' + escHtml(f) + '</span>').join('') + '</td></tr>').join('') + '</table>';
      const subject = (l ? 'Your fee tool data: ' : 'Unassigned projects: ') + n + ' project' + (n === 1 ? '' : 's') + ' need' + (n === 1 ? 's' : '') + ' a detail filled in';
      const html = noticeHtml(n + ' project' + (n === 1 ? '' : 's') + ' need' + (n === 1 ? 's' : '') + ' a detail filled in', [
        summary,
        (l ? 'Hi ' + escHtml(l.displayName.split(' ')[0]) + ', these are the projects you lead' : 'These projects have no revenue leader and') + ' with something still blank' + (more > 0 ? ', the ' + CAP + ' most incomplete first' : '') + '. Click a project to open it in the calculator, fill the red fields in the setup panel, and save. That is all.',
        table,
        (more > 0 ? '<b>And ' + more + ' more</b> on Data Entry Status. ' : '') + 'Missing most often: ' + Object.entries(byField).sort((a, b) => b[1] - a[1]).map(([f, c]) => escHtml(f) + ' (' + c + ')').join(', ') + '.',
        '<div style="margin-top:14px;padding:10px 14px;background:#FFF6CC;border-left:4px solid #D9A400"><b>Reminder:</b> every proposal and every revenue projection must be entered in the fee tool before the next month-end close. Anything not in the system by then is not in the book.</div>'],
        { href: statusPage, label: 'See your whole list on Data Entry Status' },
        'Sent weekly by the fee tool while something is missing. The list empties as the fields are filled in.');
      const text = subject + '. ' + rows.map(r => r.name + ' (' + r.missing.join(', ') + '): ' + link(r.id)).join(' | ') + ' Full list: ' + statusPage;
      const B = window.UFC_Box; const cc = (B && B.notifyAlwaysCc ? B.notifyAlwaysCc() : []).filter(e => e !== email).join(';');
      return { id: key, name, email, cc, count: n, totalProjects: led, blankFields: blanks, shown: shown.length, more, byField, subject, html, text, projects: rows.map(r => ({ id: r.id, name: r.name, client: r.client, status: r.status, missing: r.missing, link: link(r.id) })) };
    }).filter(e => e.email).sort((a, b) => b.count - a.count);
    return { updatedAt: new Date().toISOString(), app: (typeof location !== 'undefined' ? location.origin : ''), page: statusPage, fields: COMPLETENESS_FIELDS.slice(),
      totals: { projects: live.length, incomplete: leaders.reduce((a, e) => a + e.count, 0), leaders: leaders.length }, leaders };
  }
  /** Hand the digest to the Box outbox (notify-digest.json). Returns it, or null when Box is off. */
  function publishCompletenessDigest() {
    const B = window.UFC_Box; if (!(B && B.enabled && B.writeNotifyDigest)) return null;
    const d = buildCompletenessDigest(); B.writeNotifyDigest(d); return d;
  }

  /** Active → closed: tell marketing there may be a case study in it. */
  function noticeProjectClosed(record, prev) {
    const B = window.UFC_Box; if (!(B && B.enabled && B.notify)) return null;
    const was = String(((prev || {}).project || {}).status || ''), now = String(((record || {}).project || {}).status || '');
    if (!(was === 'active' && now === 'closed')) return null;
    if (isChangeOrder && isChangeOrder(record)) return null;            // the parent project is the story
    const pj = record.project || {};
    const lead = resolveLeader(pj.leadId || pj.lead); const leadName = lead ? lead.displayName : (pj.lead || pj.leadId || '');
    // No money in this email: marketing gets the story (who, what, where,
    // when), not the contract value. The figures live on the record it links to.
    const tl = record.timeline || {}; const MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const mon = (m, y) => (m && y) ? MN[m - 1] + ' ' + y : '';
    const when = [mon(tl.startMonth, tl.startYear), mon(tl.endMonth, tl.endYear)].filter(Boolean).join(' – ');
    const u = getCurrentUser() || {}; const by = u.name || u.username || 'someone';
    const facts = [
      ['Client', pj.client], ['Project', pj.name], ['Revenue leader', leadName], ['Industry', pj.industry], ['Project type', [pj.projectType, pj.projectSubtype || pj.subType].filter(Boolean).join(' · ')],
      ['Location', pj.location], ['Timeline', when], ['Salesforce ID', pj.salesforceId], ['Project number', pj.projectNumber],
    ].filter(f => f[1]);
    const table = '<table style="border-collapse:collapse;font-size:13px">' + facts.map(f => '<tr><td style="padding:3px 14px 3px 0;color:#79828C;white-space:nowrap">' + escHtml(f[0]) + '</td><td style="padding:3px 0"><b>' + escHtml(f[1]) + '</b></td></tr>').join('') + '</table>';
    const title = (pj.client ? pj.client + ' · ' : '') + (pj.name || 'Untitled');
    const link = appPageUrl('Universal Fee Calculator.html') + '?id=' + encodeURIComponent(record.id);
    return B.notify({
      event: 'project-closed', to: marketingEmails(), cc: lead && lead.username ? [lead.username] : [],
      data: { projectId: record.id, client: pj.client || '', name: pj.name || '', leadId: lead ? lead.id : '', salesforceId: pj.salesforceId || '', closedBy: u.username || '' },
      subject: 'Case study candidate: ' + title + ' just closed',
      text: by + ' moved “' + title + '” from active to closed. Consider it for a case study. ' + link,
      html: noticeHtml('Case study candidate: ' + title, [
        '<b>' + escHtml(by) + '</b> moved this project from <b>active</b> to <b>closed</b> on ' + escHtml(new Date().toLocaleString()) + '. Please consider it for a case study — the revenue leader is in copy.',
        table],
        { href: link, label: 'Open the project record' },
        'Sent automatically by the fee tool when a project closes. Reply to the revenue leader in copy with any questions.'),
    });
  }

  /* People the SUPERUSER can impersonate: every leader + every admin (deduped). */
  /* Display names for logins that are not in the leader directory. */
  const LOGIN_NAMES = {
    'sabdin@savills.us': 'Sarah Abdin', 'kyerou@savills.us': 'Kyri Yerou',
    'esobel@savills.us': 'Emily Sobel', 'jsantoro@savills.us': 'Jeff Santoro', 'mglatt@savills.us': 'Michael Glatt',
    'mhadim@savills.us': 'Maria Hadim', 'eglatt@savills.us': 'Emily Glatt', 'cglatt@savills.us': 'Cara Glatt', 'bwiniarz@savills.us': 'Brayan Winiarz',
    'bjosselson@savills.us': 'Benay Josselson',
  };
  /** A person's display name for any login: the leader directory first, then
      the login's local part as a leader id, then the known-login table, then a
      readable form of the address. Never the raw email when a name exists. */
  function displayNameForLogin(login) {
    const k = String(login || '').trim().toLowerCase();
    if (!k) return '';
    const l = resolveLeader(k) || leaderById(k.split('@')[0]);
    if (l) return l.displayName;
    if (LOGIN_NAMES[k]) return LOGIN_NAMES[k];
    const local = k.split('@')[0].replace(/[._-]+/g, ' ').trim();
    return local ? local.replace(/\b\w/g, c => c.toUpperCase()) : k;
  }
  /** One row per PERSON for the "Viewing as" switcher: the leader directory
      plus every admin and tool admin, named, with a login that is a duplicate
      of a person already listed (a second address, an email-shaped leader
      entry) folded away. */
  function impersonationRoster() {
    const byLogin = new Map(); const names = new Set(); const list = [];
    const add = (username, name, role) => {
      const k = String(username || '').trim().toLowerCase();
      const nm = String(name || '').trim();
      const nk = nm.toLowerCase();
      if (k && byLogin.has(k)) return;
      if (nk && names.has(nk)) return;                   // same person, another login
      if (k) byLogin.set(k, true);
      if (nk) names.add(nk);
      list.push({ username: k, name: nm || k, role });
    };
    allRevenueLeaders().forEach(l => {
      const u = String(l.username || '').trim().toLowerCase();
      const nm = /@/.test(l.displayName || '') ? displayNameForLogin(l.displayName) : l.displayName;
      add(u, nm, roleFor(u));
    });
    const admins = new Set([...ADMINS, ...TOOL_ADMINS, ...vocabAdmins(), ...vocabToolAdmins()]);
    admins.forEach(email => add(email, displayNameForLogin(email), 'admin'));
    return list.filter(r => r.username).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Normalize a name for tolerant matching ("Kathy Spiegel" ~ "Spiegel"). */
  function nameKey(s) { return String(s || '').trim().toLowerCase(); }
  /* ---- The one name matcher ----
     Every place that matches a project name written by one system against a
     name written by another (staffing matrix ↔ fee records, revenue ledger ↔
     fee records, imported workbook ↔ existing records) scores the same way:
     split into significant words, drop filler, count overlap with partial
     credit for prefixes ("reloc" ~ "relocation", "270p" ~ "270"). 1 = every
     significant word of the shorter name is found. */
  const NAME_STOP_WORDS = new Set(['the', 'of', 'and', 'a', 'an', 'for', 'to', 'at', 'in', 'on',
                                   'llc', 'inc', 'corp', 'ltd', 'lp', 'project', 'phase']);
  function nameTokens(str) {
    return String(str || '').toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/)
      .filter(t => t && t.length > 1 && !NAME_STOP_WORDS.has(t) && !/^opp\d/.test(t));
  }
  function tokenScore(a, b) {
    const ta = nameTokens(a), tb = nameTokens(b);
    if (!ta.length || !tb.length) return 0;
    const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
    let hit = 0;
    small.forEach(t => {
      if (big.includes(t)) { hit += 1; return; }
      if (big.some(bt => (bt.length >= 3 && t.startsWith(bt)) || (t.length >= 3 && bt.startsWith(t)))) hit += 0.75;
    });
    return hit / small.length;
  }
  function namesMatch(a, b) {
    const x = nameKey(a), y = nameKey(b);
    if (!x || !y) return false;
    if (x === y) return true;
    // last-name / surname tolerance: "Kathy Spiegel" vs "Spiegel"
    const xl = x.split(/\s+/).pop(), yl = y.split(/\s+/).pop();
    return xl === y || yl === x || xl === yl;
  }
  /** Does `user` own / is assigned to project `p`? Matches through the leaders
      directory so id / displayName / alias / username all resolve to one identity. */
  /** Parse a comma/semicolon/newline-separated string of emails into a clean,
      de-duped, lowercased list. Used for the per-project access grant. */
  function parseAccessEmails(raw) {
    if (!raw) return [];
    const seen = new Set();
    return String(raw).split(/[,;\n]+/).map(s => s.trim().toLowerCase())
      .filter(s => s && s.includes('@') && !seen.has(s) && seen.add(s));
  }
  /** The granted-access emails on a project (project.accessGrant is the raw string). */
  function accessGrantList(p) {
    return parseAccessEmails((p.project || {}).accessGrant);
  }

  /** Does `user` own / is assigned to project `p`? Matches through the leaders
      directory so id / displayName / alias / username all resolve to one identity. */
  function userOwnsProject(p, user) {
    const u = user || getCurrentUser();
    const pj = p.project || {};
    const me = resolveLeader(u.username) || resolveLeader(u.name);
    const sameLeader = (stored) => {
      if (!stored) return false;
      if (me) { const l = resolveLeader(stored); return !!l && l.id === me.id; }
      return namesMatch(stored, u.name);   // fallback when user isn't in the directory
    };
    if (sameLeader(pj.leadId || pj.lead)) return true;
    if (sameLeader(pj.clientRelOwner)) return true;
    const team = pj.team || pj.assignedTo || [];
    if (Array.isArray(team) && team.some(t => sameLeader(t))) return true;
    // Explicit per-project access grant — match the signed-in user's Box email.
    const grant = accessGrantList(p);
    if (grant.length && u.username && grant.includes(String(u.username).trim().toLowerCase())) return true;
    // Delegate visibility (e.g. Ashley sees every project Tonya leads).
    const dl = leaderAccessRules(u.username);
    if (dl) { const l = resolveLeader(pj.leadId || pj.lead); if (l && dl.includes(l.id)) return true; }
    // Group-based visibility (e.g. Benay sees every Change Management group).
    const rules = groupAccessRules(u.username);
    if (rules && (p.groups || []).some(g => rules.some(rx => rx.test((g && g.name) || '')))) return true;
    return false;
  }
  /** The access wall: admins get everything; members get only their own. */
  function visibleProjects(projects, user) {
    const u = user || getCurrentUser();
    if (seesAllProjects(u)) return projects;   // NOT isAdmin — tool admins stay scoped
    return projects.filter(p => userOwnsProject(p, u));
  }

  /* One formatting convention for money everywhere: $ with thousands
     separators, negatives in parentheses (finance style), blanks as an
     em-dash. Pages with dense grids may still compress to $K / $M — but
     the sign convention must match this. */
  function fmtMoney(n) {
    if (n == null || isNaN(n)) return '—';
    const s = '$' + Math.abs(Math.round(n)).toLocaleString();
    return n < 0 ? '(' + s + ')' : s;
  }

  window.UFC_Store = {
    fmtMoney,
    SCHEMA, STATUSES, STATUS_LABELS, BOOKED_STATUSES, CO_ELIGIBLE_STATUSES, ENDED_STATUSES,
    PRICING_HOURS_PER_MONTH, CAPACITY_HOURS_PER_MONTH, defaultAssumptions,
    NAME_STOP_WORDS, nameTokens, tokenScore,
    ASSUMPTION_LIBRARY, projectTypeSubs, addVocab,
    validateRecord, VERSIONS_KEEP, SNAPSHOTS_KEEP,
    ACTIVITY_CAP, logSystem,
    // Activity trail — its own month-sharded store, never inside projects.json
    attachActivityRemote,
    activityShardKey, activityMonths, getActivityShard, mergeActivityShard, hydrateActivityShard,
    ingestActivityEntries, migrateActivityOutOfProjects, drainLegacyActivity, activityCoverage,
    dirtyActivityShards, markActivityShardClean,
    accessGrantList, parseAccessEmails,
    RATINGS, ratingFor, ratingMeta, resolveRating, STATUS_DEFAULT_RATING, isPlaceholder,
    SERVICE_LINES, serviceLineOfGroup, serviceLinesOfGroup, projectServiceLines, inferServiceLine,
    listProjects, getProject, saveProject, deleteProject, migrateLeadIds,
    allProjectsRaw, restoreDeleted, listDeleted, purgeTombstones, logActivity, listActivity, describeChanges,
    // Revenue Diff — book snapshots and their own store
    snapshotBook, captureBookSnapshot, diffBookSnapshots,
    listBookSnapshots, getBookSnapshot, putBookSnapshot, deleteBookSnapshot,
    readHistory, hydrateHistoryFromRemote, attachHistoryRemote, mergeHistory,
    saveVersion, listVersions, versionDiff, restoreVersionRecord, rosterDiff,
    reconcileToGrid, commitReconcile,
    proposalHealth,
    exportDb, importDb, downloadJson,
    FLASH_LABELS, captureSnapshot, getSnapshots, 
    RECON_LINES, RECON_STATUSES, reconLinesFor, reconLineInfo, reconYears, reconYear, reconMonth, isReconLocked, reconCell,
    setReconStatus, settleReconAccrual, setReconNote, setReconAssignment, reconAssignment, lockReconMonth, reopenReconMonth, reconProjectFlags, invalidateRevenueCache, invalidateDbCache,
    projectFinancials, getTierRateFromCatalog, monthlySeries,
    computeFinancials, restampFinancials, passThroughMonths, passThroughLines, ptLineDistribution, ptActive, clientBillOf,
    isChangeOrder, isApprovedChangeOrder, approvedChangeOrders, approvedChangeOrdersIndex, createChangeOrder,
    reconcileImport,
    projectSlips, recordSlip, removeSlip, reconcileSlip, allOpenSlips,
    recordAdjustment, shiftSchedule, clearStaffingShift, billingSeries, revenueSeries, isDeadPursuit, markLost, restoreAsLost,
    detachChangeOrder, changeOrderDelta, changeOrderRoleDiff, revisedContract, clientRollup,
    enumerateMonths, computeMonthsByPhase,
    getCurrentUser, isAdmin, adminEmails, bookWatcherEmails, marketingEmails, noticeHtml, emailFonts, completenessOf, isFinished, isSmallWorks, COMPLETENESS_FIELDS, buildCompletenessDigest, publishCompletenessDigest, seesAllProjects, userOwnsProject, visibleProjects, canUseTool, TOOL_GRANTS,
    INTAKE_TO, INTAKE_FIELDS, priorBookedForClient, intakeStatus, setReadyToBill, readyToBillOf, buildInvoiceRequest, markReadyToBillSubmitted,
    FIN_STATUS, FIN_FLAGS, finKey, finYmPlus, finLine, setFinLine, finWorking, finCycle, finSnapshot, takeFinSnapshot, finProjects, finTimecard, finRows, finSnapshotValues, finCycleState, finOpening, setFinOpening, finUnbilled, FIN_RULES, finFollowUps, finFollowUpEmail, markFinAsked, finAnnual,
    setRealIdentity, isSuperuser, canImpersonate, setImpersonation, clearImpersonation, getImpersonation, impersonationRoster, displayNameForLogin, getRealIdentity,
    getMaintenance, setMaintenance, defaultYear, getReportYears, getReportYearsSetting, setReportYears, runDataCleanups,
    leaderById, resolveLeader, leaderDisplay, splitLeaderText,
    attachRemote, hydrateFromRemote, defaultDb, runMigrations,
    attachStudioRemote, hydrateStudioFromRemote, readStudio, defaultStudio,
    attachRevenueRemote, hydrateRevenueFromRemote, readRevenue, defaultRevenue,
    
  };
  /* Vocabulary reads stay dynamic without touching a single call site. */
  Object.defineProperties(window.UFC_Store, {
    INDUSTRIES:    { get: allIndustries,   enumerable: true },
    PROJECT_TYPES: { get: allProjectTypes, enumerable: true },
    LOST_REASONS:  { get: allLostReasons,  enumerable: true },
    REVENUE_LEADERS: { get: allRevenueLeaders, enumerable: true },
  });
})();
