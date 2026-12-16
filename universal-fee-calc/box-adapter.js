/* ============================================================
   SAVILLS PPM · FEE & REVENUE SYSTEM · BOX BACKEND ADAPTER
   ------------------------------------------------------------
   Turns the (otherwise localStorage) app into a shared, multi-user
   system backed by a single projects.json in a Box folder — without
   touching the rest of the app.

   HOW IT PLUGS IN
     • localStorage stays the synchronous working store (every existing
       sync call — listProjects(), saveProject(), etc. — is unchanged).
     • This adapter is a SYNC LAYER on top:
         boot()  → pulls projects.json from Box into localStorage.
         push()  → after every local write, debounce-mirrors local → Box,
                   using the file's etag for optimistic concurrency so two
                   people saving at once can't silently clobber.
     • Identity: Box /users/me → login email → drives Store.getCurrentUser()
       so the access wall runs off the real SSO login.

   SECURITY
     • OAuth 2.0 with PKCE — NO client secret in the browser. Box must
       have the app configured for Authorization Code Grant with PKCE.
     • Each person logs into their own Box account; Box folder permissions
       are the outer authorization gate, the in-app wall is the view filter.

   SETUP (Box Developer Console → My Apps → Create New App)
     1. "Custom App" → "User Authentication (OAuth 2.0)".
     2. Configuration:
          - OAuth 2.0 Redirect URI = your hosted app URL (e.g.
            https://ppm-fee-generator.vercel.app/oauth-callback.html)
          - Enable "Authorization Code Grant with PKCE"
          - Application Scopes: "Read and write all files and folders"
        Copy the Client ID into BOX_CONFIG below (no secret needed).
     3. Put an empty projects.json ({"schemaVersion":1,"projects":{}}) in a
        Box folder; copy that FILE id and the FOLDER id into BOX_CONFIG.
     4. Host the app (Vercel/etc.) so its origin matches the redirect URI.

   This file is inert until BOX_CONFIG.enabled = true.
   ============================================================ */

(function () {
  'use strict';

  const BOX_CONFIG = {
    enabled: true,                        // Box layer ON
    testMode: false,                      // PRODUCTION OAuth (PKCE + serverless token exchange). Set true only to dev with a pasted token.
    clientId: 'jujkzyorzo9ttx8vnisaezi43wm3rofc',
    clientSecret: '',                     // NEVER in the browser for prod — use the serverless exchange. Empty here on purpose.
    redirectUri: window.location.origin + '/oauth-callback.html',
    tokenExchangeUrl: '/api/box-token',   // your Vercel serverless function (holds the secret)
    dataFileId: '2265137344562',          // projects.json in Box
    ratesFileId: '2269177726984',         // rates.json in Box (the confidential rate grid)
    studioFileId: '2302220793247',        // studio.json in Box (retired Revenue Studio baselines + scenarios; still synced)
    staffFileId: '2364190093321',         // staff.json in Box — the LIVING staffing matrix (allocations + notes + actuals + mappings), shared by all admins
    revenueFileId: '',                    // revenue.json in Box — Revenue Reconciliation's actuals ledger. '' = SELF-CONFIGURING: found by name in the shared folder, created on first run.
    folderId: '387228486391',             // used only to (re)create the file if missing
    pushDebounceMs: 1500,

    /* TEST MODE — paste a Box Developer Token here to validate read/write of
       projects.json WITHOUT OAuth. Lasts ~60 min. Leave '' for production. */
    devToken: '',
  };

  const Store = window.UFC_Store;
  if (!Store) { console.error('box-adapter: store.js must load first'); return; }

  // Public surface even when disabled, so pages can call boot() unconditionally.
  const Box = {
    enabled: BOX_CONFIG.enabled,
    config: BOX_CONFIG,
    boot,            // async: ensure auth + pull remote → local + set identity
    login,           // start the OAuth redirect
    logout,
    isAuthed: () => !!getToken(),
    getAccessToken: () => ensureToken(),   // for authed calls to our own /api/* endpoints
    pushNow,         // force an immediate flush
    pullRates,       // fetch the confidential rate grid (post-login only)
    pullRevenue,     // fetch revenue.json (the reconciliation ledger)
    pullStaff,       // fetch staff.json (staffing matrix + notes + actuals)
    pullStaffIfChanged, // etag-checked pull — null when nothing new
    uploadStaff,     // push staff.json (debounced by the staffing page)
  };
  window.UFC_Box = Box;

  // ---- Sync status broadcast (drives the on-page sync indicator) ----
  // states: 'pending' | 'syncing' | 'synced' | 'error' | 'signedout' | 'local'
  Box.syncState = { state: 'local', message: '', at: 0 };
  function emitSync(state, message) {
    Box.syncState = { state, message: message || '', at: Date.now() };
    try { document.dispatchEvent(new CustomEvent('ufc:sync', { detail: Box.syncState })); } catch (e) {}
  }
  Box.emitSync = emitSync;

  if (!BOX_CONFIG.enabled) return;        // inert until configured

  // ---- Token storage ----
  // Production token bundle {access_token, exp, refresh_token} lives in
  // localStorage so a login survives tab-close / refresh / next morning;
  // the access token is refreshed silently via the serverless endpoint when
  // it expires (~60 min), using the long-lived (~60 day) refresh token.
  const TOK_KEY = 'ufc_box_token_v1';
  const PKCE_KEY = 'ufc_box_pkce_v1';
  const STATE_KEY = 'ufc_box_state_v1';   // the login's anti-CSRF nonce, checked on the way back
  const TEST_TOK_KEY = 'ufc_box_devtoken';

  function readTok() { try { return JSON.parse(localStorage.getItem(TOK_KEY)); } catch (e) { return null; } }

  // Synchronous best-guess token (NO refresh) — used by the boot gate check.
  function getToken() {
    if (BOX_CONFIG.devToken) return BOX_CONFIG.devToken;          // (left empty in repo on purpose)
    if (BOX_CONFIG.testMode) { return sessionStorage.getItem(TEST_TOK_KEY) || null; }  // runtime paste — never committed
    const t = readTok();
    if (t && t.access_token && t.exp > Date.now()) return t.access_token;
    if (t && t.refresh_token) return '__needs_refresh__';        // truthy → not a login wall; ensureToken() will refresh
    return null;
  }

  // Async: ALWAYS returns a usable access token (refreshing if expired) or null.
  // Cross-tab-safe: Box rotates the refresh token on every use, so two tabs that
  // both try to refresh with the same token would knock each other out (the loser
  // gets invalid_grant → forced re-login). We coordinate via a short localStorage
  // lock so only one tab spends the token; the others wait and pick up the freshly
  // written bundle. The real safety net is the retry below: if we lose the race,
  // we re-read whatever a peer just rotated in and try once more before giving up.
  const REFRESH_LOCK = 'ufc_box_refreshing_v1';
  let _refreshing = null;
  async function ensureToken() {
    if (BOX_CONFIG.devToken) return BOX_CONFIG.devToken;
    if (BOX_CONFIG.testMode) return sessionStorage.getItem(TEST_TOK_KEY) || null;
    const t = readTok();
    if (t && t.access_token && t.exp > Date.now()) return t.access_token;
    if (t && t.refresh_token) {
      if (!_refreshing) _refreshing = refreshFlow().finally(() => { _refreshing = null; });
      try { const nt = await _refreshing; return nt ? nt.access_token : null; }
      catch (e) { return null; }
    }
    return null;
  }

  // Wait (up to ~8s) for a peer tab that's mid-refresh to write a fresh bundle.
  async function waitForPeerRefresh() {
    const lock = localStorage.getItem(REFRESH_LOCK);
    if (!lock) return null;
    if (Date.now() - Number(lock) > 10000) { localStorage.removeItem(REFRESH_LOCK); return null; } // stale (tab closed mid-refresh)
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 200));
      const t = readTok();
      if (t && t.access_token && t.exp > Date.now()) return t;   // peer wrote a fresh token
      if (!localStorage.getItem(REFRESH_LOCK)) break;            // peer finished (maybe failed) — fall through
    }
    return null;
  }

  async function refreshFlow() {
    const peer = await waitForPeerRefresh();
    if (peer) return peer;

    const mine = String(Date.now());
    localStorage.setItem(REFRESH_LOCK, mine);
    try {
      const tok = readTok();
      if (tok && tok.access_token && tok.exp > Date.now()) return tok;   // a peer beat us to it
      try {
        return await doRefresh(tok.refresh_token);
      } catch (e) {
        // Lost the rotation race? Re-read — a peer may have just rotated a new token in.
        const fresh = readTok();
        if (fresh && fresh.access_token && fresh.exp > Date.now()) return fresh;
        if (fresh && fresh.refresh_token && fresh.refresh_token !== tok.refresh_token) {
          try { return await doRefresh(fresh.refresh_token); } catch (e2) {}
        }
        clearToken();   // genuinely dead — only now force a re-login
        return null;
      }
    } finally {
      if (localStorage.getItem(REFRESH_LOCK) === mine) localStorage.removeItem(REFRESH_LOCK);
    }
  }

  async function doRefresh(refresh_token) {
    const res = await fetch(BOX_CONFIG.tokenExchangeUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token }),
    });
    if (!res.ok) throw new Error('token refresh failed: ' + res.status);
    const tok = await res.json();
    setToken(tok);
    return tok;
  }

  function setTestToken(tok) { sessionStorage.setItem(TEST_TOK_KEY, (tok || '').trim()); }
  Box.setTestToken = setTestToken;
  function setToken(tok) {
    const prev = readTok() || {};
    localStorage.setItem(TOK_KEY, JSON.stringify({
      access_token: tok.access_token,
      exp: Date.now() + ((tok.expires_in || 3600) - 60) * 1000,
      refresh_token: tok.refresh_token || prev.refresh_token,   // Box rotates these; keep prior if absent
    }));
  }
  function clearToken() { localStorage.removeItem(TOK_KEY); }

  // ---- PKCE helpers ----
  function b64url(buf) { return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  async function sha256(str) { return crypto.subtle.digest('SHA-256', new TextEncoder().encode(str)); }
  function randomStr(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return b64url(a.buffer); }

  async function login() {
    const verifier = randomStr(48);
    sessionStorage.setItem(PKCE_KEY, verifier);
    const challenge = b64url(await sha256(verifier));
    const url = new URL('https://account.box.com/api/oauth2/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', BOX_CONFIG.clientId);
    url.searchParams.set('redirect_uri', BOX_CONFIG.redirectUri);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    /* `state` was generated here and never looked at again, so the callback
       would exchange any code it was handed — a login-CSRF that can bind this
       browser to someone else's Box account. Kept in sessionStorage (this tab,
       this login) and compared on return; PKCE covers code injection, not this. */
    const state = randomStr(24);
    sessionStorage.setItem(STATE_KEY, state);
    url.searchParams.set('state', state);
    window.location.assign(url.toString());
  }
  async function logout() {
    // Flush any unsynced changes BEFORE tearing down the session, so signing
    // out can never strand a save in this browser.
    /* EVERY store, not just the project book: the caches below are wiped a few
       lines down, so an unpushed ledger, history, studio, trail or confirmed-book
       edit would otherwise be gone for good. Capped at 15 s so a stuck upload
       can never trap someone in a signed-in session. */
    const flushes = [
      () => { if (_pending) { clearTimeout(_pushTimer); return pushNow(); } },
      () => { if (_studioPending) { clearTimeout(_studioTimer); return studioPushNow(); } },
      () => { if (_revPending) { clearTimeout(_revTimer); return revenuePushNow(); } },
      () => { if (_histPending) { clearTimeout(_histTimer); return historyPushNow(); } },
      () => { clearTimeout(_actTimer); return activityPushNow(); },
      () => { clearTimeout(_confTimer); return confirmPushNow(); },
    ].map(f => { try { return Promise.resolve(f()).catch(() => {}); } catch (e) { return Promise.resolve(); } });
    await Promise.race([Promise.all(flushes), new Promise(r => setTimeout(r, 15000))]);
    clearToken();
    try { Store.setRealIdentity(null); } catch (e) {}
    try { Store.clearImpersonation(); } catch (e) {}
    /* Clear EVERY local cache so nothing lingers on a shared machine. This
       used to drop only the project book, leaving the staffing matrix, the
       Revenue Studio store and the reconciliation ledger behind — and now the
       rate grid too, which is precisely why they are all listed here rather
       than one being singled out. */
    ['savills-ppm-fee-db:v1', 'savills-ppm-staff-db:v1', 'savills-ppm-studio-db:v1',
     'savills-ppm-revenue-db:v1', 'savills-ppm-history-db:v1', RATES_CACHE_KEY, 'ufc_box_etags_v1',
     'savills-ppm-confirmed-db:v1', CONF_ETAGS_KEY, CONF_IDS_KEY, 'ppm-dir-preview', 'ppm-dir-overrides', 'ppm-dir-last-publish'
    /* Through the cache: a book that had spilled to memory + IndexedDB was
       not in localStorage, so removing it there left the whole copy behind
       for the next person on the machine — and the next boot read it as
       "this browser's saves" and folded it into theirs. */
    ].forEach(k => { try { if (window.UFC_Cache) window.UFC_Cache.remove(k); else localStorage.removeItem(k); } catch (e) {} });
    _confEtags = {};
  }

  /* Exchange the ?code from the redirect for a token. Call this from
     oauth-callback.html. PKCE means no client secret is exposed; the
     token exchange still needs to happen somewhere that can POST the
     verifier. Box's token endpoint accepts PKCE without a secret for
     public clients. */
  async function exchangeCode(code, state) {
    const expected = sessionStorage.getItem(STATE_KEY);
    sessionStorage.removeItem(STATE_KEY);                     // one login, one use
    if (!expected || !state || state !== expected) {
      throw new Error('Sign-in did not start from this tab. Open the app and sign in again.');
    }
    const verifier = sessionStorage.getItem(PKCE_KEY);
    if (!verifier) throw new Error('Sign-in did not start from this tab. Open the app and sign in again.');
    // Your Box app has a Client Secret, so the exchange runs server-side
    // (a Vercel serverless function holds the secret). The browser POSTs the
    // code + PKCE verifier to that endpoint, which returns the token.
    const res = await fetch(BOX_CONFIG.tokenExchangeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: BOX_CONFIG.redirectUri }),
    });
    if (!res.ok) throw new Error('Box token exchange failed: ' + res.status);
    const tok = await res.json();
    setToken(tok);
    sessionStorage.removeItem(PKCE_KEY);
    return tok;
  }
  Box.exchangeCode = exchangeCode;

  // ---- Box REST helpers ----
  /* ============================================================
     BOOT INSTRUMENTATION
     ------------------------------------------------------------
     Every page load blocks on boot(), so "the tool feels slow" is
     really "boot() takes N seconds". This records where that time
     actually goes — per Box request and per boot phase — so the
     answer comes from measurement rather than assumption.

     Read it three ways:
       · window.UFC_Perf.report()  — console table, on demand
       · add ?perf=1 to the URL    — console table + on-screen overlay
       · localStorage ufc_perf=1   — console table on every boot
     Costs nothing when nobody is looking: it is a few timestamps
     and a running byte count.
     ============================================================ */
  const Perf = (() => {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
    const reqs = [];    // { label, ms, bytes, status, at }
    const phases = [];  // { label, ms, at }
    let bootMs = 0;
    /* Requests are labelled by SHAPE, not by full URL — '/files/123/content'
       and '/files/456/content' are the same kind of cost, and the ids are
       noise in a summary. */
    function label(path) {
      return String(path || '')
        .replace(/\/files\/\d+\/content/, '/files/:id/content')
        .replace(/\/files\/\d+/, '/files/:id')
        .replace(/\/folders\/\d+/, '/folders/:id')
        .split('?')[0];
    }
    return {
      enabled: true,
      req(path, ms, bytes, status) {
        const rec = { label: label(path), ms: Math.round(ms), bytes: bytes || 0, status, at: Math.round(now()) };
        reqs.push(rec);
        return rec;
      },
      phase(l) { phases.push({ label: l, at: Math.round(now()) }); },
      finish() {
        bootMs = Math.round(now());
        /* Quiet by default: the console table prints only when someone asks
           (?perf=1 or localStorage ufc_perf=1). Production consoles stay clean. */
        let wanted = false;
        try { wanted = /[?&]perf=1/.test(location.search) || localStorage.getItem('ufc_perf') === '1'; } catch (e) {}
        if (!wanted) return;
        try { this.report(); } catch (e) {}
        try { if (/[?&]perf=1/.test(location.search)) this.overlay(); } catch (e) {}
      },
      totals() {
        const netMs = reqs.reduce((a, r) => a + r.ms, 0);
        const bytes = reqs.reduce((a, r) => a + r.bytes, 0);
        /* Requests run in PARALLEL now, so summing them says nothing about how
           long boot actually waited — the old build subtracted that sum, which
           on a parallel boot went negative, clamped to zero, and reported
           "parse/merge/hydrate 0 ms" no matter what the data layer was doing.
           (With nothing recorded yet it did the opposite and blamed the whole
           boot on parsing.)

           What we want is the wall-clock stretch with at least one request in
           flight: merge the [start, end] intervals and total the union. Time
           outside that union is boot doing its own work — parsing, merging,
           hydrating — and is the number worth chasing. */
        const spans = reqs.map(r => [r.at - r.ms, r.at]).sort((a, b) => a[0] - b[0]);
        let busy = 0, from = null, to = null;
        for (const [s, e] of spans) {
          if (from === null) { from = s; to = e; }
          else if (s <= to) { to = Math.max(to, e); }        // overlaps — extend
          else { busy += to - from; from = s; to = e; }      // gap — bank it
        }
        if (from !== null) busy += to - from;
        return { bootMs, requests: reqs.length, networkMs: Math.round(netMs),
                 waitingMs: Math.round(busy), bytes,
                 appMs: Math.max(0, bootMs - Math.round(busy)) };
      },
      data() { return { reqs: reqs.slice(), phases: phases.slice(), totals: this.totals() }; },
      report() {
        const t = this.totals();
        const kb = (n) => (n / 1024).toFixed(0) + ' KB';
        console.log('%c⏱ Boot: ' + t.bootMs + ' ms  ·  ' + t.waitingMs + ' ms waiting on Box  ·  '
          + t.appMs + ' ms app work  ·  ' + t.requests + ' request'
          + (t.requests === 1 ? '' : 's') + '  ·  ' + kb(t.bytes),
          'font-weight:700;color:#0E7C7B');
        if (console.table) console.table(reqs.map(r => ({ request: r.label, ms: r.ms, KB: +(r.bytes / 1024).toFixed(1), status: r.status, 'at ms': r.at })));
        if (console.table) console.table(phases);
        console.log('"Waiting on Box" is wall-clock time with at least one request open, '
          + 'not the sum of ' + t.networkMs + ' ms across ' + t.requests + ' parallel requests.');
        console.log('NOTE: boot returns as soon as the page can render — the background refresh '
          + 'keeps going, so anything that finishes later is not in the table above. '
          + 'Call UFC_Perf.report() again in a second to see it.');
      },
      overlay() {
        /* LIVE for half a minute: boot is only the first stretch. The refresh
           behind it (projects.json when anyone saved since this browser last
           looked, the rate grid, the confirmed-book check for the pill) is
           where a page that "boots fast but feels slow" spends its time, so
           the overlay keeps listing requests as they land. */
        const el = document.createElement('div');
        el.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;background:#25273A;color:#fff;font:12px/1.5 ui-monospace,Menlo,monospace;padding:12px 14px;max-width:460px;box-shadow:0 4px 18px rgba(0,0,0,.3)';
        (document.body || document.documentElement).appendChild(el);
        const kb = (n) => (n / 1024).toFixed(0) + 'KB';
        const row = (r) => r.label + '  <b>' + r.ms + 'ms</b>' + (r.bytes ? '  ' + kb(r.bytes) : '') + (r.status && r.status !== 200 ? '  <span style="opacity:.6">' + r.status + '</span>' : '');
        const started = now();
        const render = () => {
          const t = this.totals();
          const boot = reqs.filter(r => r.at <= bootMs), later = reqs.filter(r => r.at > bootMs);
          const laterBytes = later.reduce((a, r) => a + r.bytes, 0);
          const lastAt = later.length ? Math.max.apply(null, later.map(r => r.at)) : 0;
          el.innerHTML = '<div style="font-weight:700;color:#FFDF00;margin-bottom:6px">Boot ' + t.bootMs + ' ms</div>'
            + '<div>' + t.waitingMs + ' ms waiting on Box · ' + t.appMs + ' ms app work</div>'
            + '<div style="opacity:.7">' + boot.length + ' request' + (boot.length === 1 ? '' : 's') + ' · ' + kb(boot.reduce((a, r) => a + r.bytes, 0)) + '</div>'
            + '<div style="margin-top:6px;border-top:1px solid rgba(255,255,255,.2);padding-top:6px">' + boot.map(row).join('<br>') + '</div>'
            + '<div style="font-weight:700;color:#FFDF00;margin:10px 0 4px">After boot · background refresh</div>'
            + (later.length
                ? '<div style="opacity:.7">' + later.length + ' request' + (later.length === 1 ? '' : 's') + ' · ' + kb(laterBytes) + ' · last finished at ' + (lastAt / 1000).toFixed(1) + ' s</div>'
                  + '<div style="margin-top:4px">' + later.map(row).join('<br>') + '</div>'
                : '<div style="opacity:.55">nothing yet</div>')
            + '<div style="opacity:.45;margin-top:8px">' + (now() - started < 30000 ? 'updating for ' + Math.ceil((30000 - (now() - started)) / 1000) + ' s…' : 'stopped updating · UFC_Perf.report() in the console for the full table') + '</div>';
        };
        render();
        const timer = setInterval(() => { render(); if (now() - started >= 30000) clearInterval(timer); }, 500);
      },
    };
  })();
  window.UFC_Perf = Perf;

  async function boxFetch(path, opts = {}) {
    const token = await ensureToken();
    if (!token) throw new Error('not authenticated');
    const t = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let res = await fetch('https://api.box.com/2.0' + path, {
      ...opts,
      headers: { Authorization: 'Bearer ' + token, ...(opts.headers || {}) },
    });
    /* 401 before the token's stamped expiry: Box revoked it (a password
       change, an admin action, a refresh in another browser). Treating it as
       any other error left the pill on "Not synced" for good with no way back.
       Spend the refresh token once and retry; if that fails too, the session
       is genuinely over — say so, and the pill's Sign in is the way back. */
    if (res.status === 401 && !opts._authRetry) {
      expireAccessToken();
      const fresh = await ensureToken();
      if (!fresh) { emitSync('signedout', 'Your Box session ended — sign in again'); throw new Error('not authenticated'); }
      return boxFetch(path, { ...opts, _authRetry: true });
    }
    /* Measure the BODY too, not just the headers. A 304 or a small metadata
       call and a multi-megabyte download look identical until the body is
       drained, and the download is usually the story. Cloning keeps the
       response usable by the caller. */
    /* Record the moment the RESPONSE lands, not when its body finishes being
       read. Waiting for arrayBuffer() meant a request that completed during
       boot was often logged AFTER the summary printed — which is why the
       overlay could claim "0 requests" on a boot that plainly made one. The
       byte count is patched into the same record if it arrives later. */
    try {
      const ms = (performance.now ? performance.now() : Date.now()) - t;
      const len = Number(res.headers.get('content-length')) || 0;
      const rec = Perf.req(path, ms, len, res.status);
      if (!len && rec) {
        res.clone().arrayBuffer().then(bufr => { rec.bytes = bufr.byteLength; }).catch(() => {});
      }
    } catch (e) {}
    return res;
  }

  /* ---- FOLDER LAYOUT ------------------------------------------------------
     The shared folder is organised into subfolders by what a file IS. Each
     subfolder is found BY NAME under BOX_CONFIG.folderId and falls back to
     the root when it does not exist, and a listing always includes files
     still sitting in the root — so the app works before, during and after a
     move, in either order. Files the app opens by id (projects.json,
     rates.json, staff.json, studio.json) do not care where they sit. New
     files are created in the subfolder when it exists. ---- */
  const BOX_LAYOUT = {
    main: 'Main Source',               // projects.json, rates.json, staff.json, studio.json, revenue.json, history.json
    logs: 'Change Logs',               // activity-YYYY-MM.json
    books: 'Monthly Confirmed Books',  // confirmed-<book id>.json
    backups: 'BACKUPS',                // projects-backup-YYYY-MM-DD.json
    notify: 'notifications',           // the Power Automate outbox — stays a direct child of the root
  };
  let _rootItems = null, _rootItemsAt = 0;
  /* Subfolder ids, remembered across page loads: with them in hand the root
     and the subfolder are listed IN PARALLEL, so a lookup costs one round
     trip — the same as the single root listing it replaced. A remembered id
     that stops answering is forgotten and found again from the root. */
  const SUB_IDS_KEY = 'ufc_box_folders_v1';
  let _subIds = {};
  try { _subIds = JSON.parse(localStorage.getItem(SUB_IDS_KEY) || '{}') || {}; } catch (e) { _subIds = {}; }
  const rememberSub = (kind, id) => { _subIds[kind] = id; try { localStorage.setItem(SUB_IDS_KEY, JSON.stringify(_subIds)); } catch (e) {} };
  const forgetSub = (kind) => { delete _subIds[kind]; try { localStorage.setItem(SUB_IDS_KEY, JSON.stringify(_subIds)); } catch (e) {} };
  /* THE two ways a file reaches Box. Every store (projects, staff, studio,
     revenue, history, the activity shards, the confirmed books, the drops,
     the outbox) uploads through these; each used to build the same form and
     the same request by hand. They return the raw response: what a 409, a
     412 or a 404 MEANS differs per store, so each caller still decides.
       uploadNewFile  creates `name` in a folder (409 when the name is taken)
       overwriteFile  replaces a file's content; with an etag it sends
                      If-Match, so Box answers 412 if a teammate saved first */
  async function uploadNewFile(folderId, name, body) {
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const form = new FormData();
    form.append('attributes', JSON.stringify({ name, parent: { id: folderId } }));
    form.append('file', new Blob([body], { type: 'application/json' }), name);
    return fetch('https://upload.box.com/api/2.0/files/content', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form });
  }
  async function overwriteFile(fileId, name, body, etag) {
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const form = new FormData();
    form.append('attributes', JSON.stringify({ name }));
    form.append('file', new Blob([body], { type: 'application/json' }), name);
    return fetch('https://upload.box.com/api/2.0/files/' + fileId + '/content', { method: 'POST', headers: { Authorization: 'Bearer ' + token, ...(etag ? { 'If-Match': etag } : {}) }, body: form });
  }

  async function listFolder(id) {
    const res = await boxFetch('/folders/' + id + '/items?fields=name,type,etag,size&limit=1000');
    if (!res.ok) { const err = new Error('could not list Box folder ' + id + ': ' + res.status); err.status = res.status; throw err; }
    const j = await res.json(); return j.entries || [];
  }
  /** Everything directly in the shared folder (one call, cached a minute). */
  /* Everything that starts at page load asks for this listing at once, before
     the first answer is back, and each ask used to go to Box on its own (6 to
     8 identical calls per page). Callers now share the request that is
     already running. A caller that asks for a FRESH listing never joins an
     older request, since it may be looking for a file it has just created.
     A failed request is forgotten at once, so the next caller tries again. */
  let _rootPending = null;
  async function rootItems(fresh) {
    if (!fresh && _rootItems && (Date.now() - _rootItemsAt) < 60000) return _rootItems;
    if (!fresh && _rootPending) return _rootPending;
    const req = (async () => {
      const items = await listFolder(BOX_CONFIG.folderId);
      _rootItems = items; _rootItemsAt = Date.now();
      // Learn every subfolder from this listing, so later lookups need no extra call.
      items.forEach(e => { if (e.type !== 'folder') return; Object.keys(BOX_LAYOUT).forEach(k => { if (String(e.name || '').toLowerCase() === BOX_LAYOUT[k].toLowerCase()) rememberSub(k, e.id); }); });
      return items;
    })();
    _rootPending = req;
    try { return await req; }
    finally { if (_rootPending === req) _rootPending = null; }
  }
  /** The folder a kind of file lives in: its subfolder when it exists, else the root. */
  async function folderFor(kind) {
    const want = String(BOX_LAYOUT[kind] || '').toLowerCase();
    if (!want) return BOX_CONFIG.folderId;
    if (_subIds[kind]) return _subIds[kind];
    let items; try { items = await rootItems(); } catch (e) { return BOX_CONFIG.folderId; }
    const hit = items.find(e => e.type === 'folder' && String(e.name || '').toLowerCase() === want);
    if (hit) rememberSub(kind, hit.id);
    return hit ? hit.id : BOX_CONFIG.folderId;
  }
  /** Every FILE of a kind: the subfolder's, plus whatever is still in the root.
      A name present in both resolves to the subfolder's copy. */
  async function listKind(kind, fresh) {
    const known = _subIds[kind];
    // Root and subfolder together when the subfolder is already known.
    const [root, subRaw] = await Promise.all([
      rootItems(fresh),
      known ? listFolder(known).catch(e => { if (e && e.status === 404) forgetSub(kind); return null; }) : Promise.resolve(null),
    ]);
    let inSub = subRaw;
    if (inSub === null) {                                    // not known before, or the id went stale
      const sub = await folderFor(kind);
      if (sub !== BOX_CONFIG.folderId) inSub = await listFolder(sub);
    }
    let entries = root.filter(e => e.type === 'file');
    if (inSub) {
      const files = inSub.filter(e => e.type === 'file');
      const names = new Set(files.map(e => e.name));
      entries = files.concat(entries.filter(e => !names.has(e.name)));
    }
    return entries;
  }
  async function findByName(kind, name) { try { return (await listKind(kind)).find(e => e.name === name) || null; } catch (e) { return null; } }
  Box.layout = BOX_LAYOUT; Box.folderFor = folderFor; Box.listKind = listKind;

  async function getIdentity() {
    const res = await boxFetch('/users/me?fields=login,name');
    if (!res.ok) throw new Error('identity fetch failed');
    return res.json();   // { login: 'esobel@savills.us', name: 'Emily Sobel' }
  }

  // Download projects.json + capture its etag for concurrency.
  let _etag = null;
  let _remoteCount = 0;   // project count last seen in Box — drives the shrink guard
  async function pullRemote() {
    /* One round trip, not two. This used to ask for the etag and THEN download,
       which made sense when the file was assumed to be large — but production
       measurement says projects.json is ~73KB and a Box request costs 200-900ms
       regardless of size. At that ratio an extra round trip to maybe avoid a
       73KB transfer is a straight loss. The etag comes off the content
       response instead; if Box omits it, _etag stays null and the periodic
       refresh simply pulls, which is the old safe behaviour. */
    const res = await boxFetch('/files/' + BOX_CONFIG.dataFileId + '/content');
    try { const tag = res.headers.get('etag'); if (tag) _etag = tag.replace(/^W\//, '').replace(/"/g, ''); } catch (e) {}
    if (res.status === 404) return Store.defaultDb();
    if (!res.ok) throw new Error('pull failed: ' + res.status);
    let db;
    try { db = JSON.parse(await res.text()); } catch (e) { db = Store.defaultDb(); }
    _remoteCount = Object.keys((db && db.projects) || {}).length;
    return db;
  }

  // Download the confidential rate grid (rates.json) from Box.
  // Never cached to localStorage — it must not linger on a signed-out machine.
  /* ---------- local rate-grid cache ----------
     The rate card is not in the shipped code and is fetched from Box on every
     load, which put an ~800ms round trip on the critical path of every single
     page. Caching it locally is what lets a page render from cache instead of
     waiting for Box.

     On exposure: FETCHING it is still gated by Box auth — no token, no
     download. What changes is that a copy rests on disk in the browser
     profile. That is the same posture the project book already has (every
     negotiated fee and effective rate is cached in localStorage today), and
     logout() wipes it along with everything else, so nothing outlives the
     session on a shared machine. */
  const RATES_CACHE_KEY = 'savills-ppm-rates-cache:v1';
  function readRatesCache() {
    try { const j = JSON.parse(localStorage.getItem(RATES_CACHE_KEY)); return (j && j.grid) ? j : null; }
    catch (e) { return null; }
  }
  function writeRatesCache(payload) {
    try { if (payload && payload.grid) localStorage.setItem(RATES_CACHE_KEY, JSON.stringify(payload)); } catch (e) {}
  }

  async function pullRates() {
    const id = BOX_CONFIG.ratesFileId;
    if (!id || /PASTE/.test(id)) throw new Error('rates file id not configured');
    const res = await boxFetch('/files/' + id + '/content');
    if (!res.ok) throw new Error('rates pull failed: ' + res.status);
    const payload = JSON.parse(await res.text());
    writeRatesCache(payload);
    return payload;
  }

  // Upload a new version of projects.json, guarded by If-Match (etag).
  // SHRINK GUARD: refuse to overwrite Box with a copy that has lost most of the
  // projects Box knows about (a corrupted cache, a bad import, a cleared browser).
  // Deletes are tombstones, so a legitimate delete never shrinks the key count —
  // a big shrink always means something is wrong. Box.forcePush() overrides.
  /* A 412 means a teammate's save landed first. Retrying INSTANTLY means
     every tab that collided retries in the same instant and collides again —
     with a room full of leaders saving before a deadline that is a storm.
     Each retry now waits a random 0.4–1.2 s, longer on each attempt, so the
     writers spread out and each one's merge lands. */
  const conflictPause = (depth) => new Promise(r => setTimeout(r, (400 + Math.random() * 800) * ((depth || 0) + 1)));
  let _forcePush = false;
  Box.forcePush = async function () { _forcePush = true; try { await syncNow(); } finally { _forcePush = false; } };
  async function uploadRemote(db, depth) {
    depth = depth || 0;
    if (depth > 5) throw new Error('sync conflict — too many concurrent saves, will retry');
    /* NEVER UPLOAD WITHOUT A MERGE BASE. With no etag held, If-Match is left
       off and Box takes whatever we send — every teammate save since this
       browser last synced, gone. That happens on the cache fast path (the push
       hook is attached before the background pull lands) and after any failed
       pull. Look first, merge, then upload with the etag the pull just set.
       staff.json and the activity shards already do this. */
    if (!_etag) {
      const remote = await pullRemote();             // sets _etag and _remoteCount
      db = mergeDb(remote, db);
      Store.hydrateFromRemote(withCurrentLocal(db));   // a save made while we pulled stays
    }
    const localCount = Object.keys((db && db.projects) || {}).length;
    if (!_forcePush && _remoteCount >= 10 && localCount < _remoteCount * 0.5) {
      throw new Error('Sync blocked to protect data: this browser has ' + localCount + ' projects but Box has ' + _remoteCount + '. Reload the page to re-sync first.');
    }
    const token = await ensureToken();
    if (!token) throw new Error('not authenticated');
    const res = await overwriteFile(BOX_CONFIG.dataFileId, 'projects.json', JSON.stringify(db), _etag);
    if (res.status === 412) {
      // Etag mismatch: someone else saved first. Wait a beat, pull, merge, retry.
      await conflictPause(depth);
      const remote = await pullRemote();
      /* Fold in THIS browser's book as it is now, not only the copy this
         upload started with: a save made during the pause and pull is in the
         cache and nowhere else, and hydrating the older merge over it put the
         previous version back on screen (and under the next edit). */
      const merged = withCurrentLocal(mergeDb(remote, db));
      Store.hydrateFromRemote(merged);
      return uploadRemote(merged, depth + 1);
    }
    if (!res.ok) throw new Error('upload failed: ' + res.status);
    const out = await res.json();
    if (out.entries && out.entries[0]) _etag = out.entries[0].etag;
    return out;
  }

  /** Cheap change check: compares the remote etag to the one we last saw;
      returns the fresh projects db only when a TEAMMATE saved since, else null. */
  async function pullRemoteIfChanged() {
    const meta = await boxFetch('/files/' + BOX_CONFIG.dataFileId + '?fields=etag');
    if (!meta.ok) return null;
    const m = await meta.json();
    if (_etag && m.etag === _etag) return null;                  // unchanged since our last pull/push
    return pullRemote();
  }
  /** Pull-if-changed + merge + hydrate, in one call. Existing per-project saves
      already refuse to overwrite a record someone else updated more recently
      (the STALE_WRITE guard in saveProject) — but that guard only protects a
      save if this tab's local cache is fresh enough to see the conflict. Without
      this periodic refresh, a long-lived tab's cache can go stale for as long as
      it's open, so its own save looks "clean" locally and the conflict only
      surfaces later at the Box 412 layer, where mergeDb's whole-record
      newest-wins can discard a teammate's edit to a DIFFERENT field of the same
      project. Keeping the local cache fresh lets the STALE_WRITE guard do its
      job — warn the human — instead of that silent loss. */
  Box.refreshProjectsIfChanged = async function () {
    const remote = await pullRemoteIfChanged();
    if (!remote) return false;
    const local = JSON.parse(localBookRaw() || 'null') || Store.defaultDb();
    const merged = mergeDb(remote, local);
    Store.hydrateFromRemote(merged);
    return true;
  };

  /* ---- This browser's copy of the project book, wherever it lives ----
     The book outgrew localStorage (1.6M characters by December 2026), so
     UFC_Cache keeps it in memory + IndexedDB once localStorage refuses it.
     Boot used to look in localStorage only: for anyone whose book had
     spilled, it saw "no local copy" and hydrated Box's copy straight over
     the browser's, so every save that had not reached Box yet (the last
     edits before a reload) was thrown away. Read through the cache, always. */
  const FEE_KEY = 'savills-ppm-fee-db:v1';
  function localBookRaw() {
    try { return window.UFC_Cache ? window.UFC_Cache.get(FEE_KEY) : localStorage.getItem(FEE_KEY); } catch (e) { return null; }
  }
  function hasLocalBook() { return localBookRaw() != null; }
  /** `db` with this browser's current book folded over it (newest per project). */
  function withCurrentLocal(db) {
    let cur = null;
    try { cur = JSON.parse(localBookRaw() || 'null'); } catch (e) { cur = null; }
    return (cur && cur.projects) ? mergeDb(db, cur) : db;
  }
  /** How many projects this browser holds a NEWER copy of than Box does
      (or holds and Box has never seen) — saves that never got uploaded. */
  function localAhead(remote, local) {
    const rp = (remote && remote.projects) || {};
    let n = 0;
    Object.entries((local && local.projects) || {}).forEach(([id, lp]) => {
      if (!lp) return;
      const r = rp[id];
      if (!r) { if (!lp._deleted) n++; return; }
      if ((lp.updatedAt || '') > (r.updatedAt || '')) n++;
    });
    return n;
  }
  /** Box's book with this browser's newer saves folded in. `ahead` > 0 means
      the result holds work Box does not have yet, so the caller pushes it. */
  function foldLocalIntoRemote(remote) {
    let local = null;
    try { local = JSON.parse(localBookRaw() || 'null'); } catch (e) { local = null; }
    if (!local || !local.projects) return { merged: remote, ahead: 0 };
    return { merged: mergeDb(remote, local), ahead: localAhead(remote, local) };
  }

  /* Merge strategy: newest-updatedAt wins per project (tombstones included, so
     deletions propagate). Activity log is union-merged by entry id. */
  function mergeDb(remote, local) {
    const out = Store.defaultDb();
    const all = { ...(remote.projects || {}) };
    Object.entries(local.projects || {}).forEach(([id, lp]) => {
      const rp = all[id];
      if (!rp || (lp.updatedAt || '') >= (rp.updatedAt || '')) all[id] = lp;
    });
    out.projects = all;
    /* The audit trail is its own set of files now and is never written here.
       A teammate on an older build may still be appending to this array, and
       their work is history too — so union both sides, move it into the shards
       where the trail actually lives, and write back an EMPTY array. That last
       part is the point: projects.json only sheds the weight if the array is
       actually cleared, and the entries are safe because the ingest is a union
       by id that has already run. */
    const seen = {};
    [...(remote.activity || []), ...(local.activity || [])].forEach(e => {
      if (e && e.id) seen[e.id] = e;
    });
    const carried = Object.values(seen).sort((a, b) => (a.ts || '').localeCompare(b.ts || ''));
    out.activity = Store.drainLegacyActivity ? Store.drainLegacyActivity(carried) : [];

    /* Everything else on the db is dropped unless it is merged here — this is
       what silently ate the maintenance flag on every sync. */
    // Maintenance: last writer wins, comparing when each side was set.
    const mStamp = (m) => (m && (m.at || m.endedAt)) || '';
    const rm = remote.maintenance, lm = local.maintenance;
    const win = mStamp(lm) >= mStamp(rm) ? lm : rm;
    if (win) out.maintenance = win;
    // Vocabulary: additive on both sides, so union it — a list value added in
    // one browser must never be removed by a save from another.
    const rv = remote.vocab || {}, lv = local.vocab || {};
    if (rv.industries || lv.industries || rv.projectTypes || lv.projectTypes || rv.lossReasons || lv.lossReasons || rv.leaders || lv.leaders
        || rv.admins || lv.admins || rv.toolAdmins || lv.toolAdmins || rv.reportYears || lv.reportYears || rv.cleanups || lv.cleanups) {
      const uniq = (a, b) => [...new Set([...(a || []), ...(b || [])])];
      const byId = (a, b, key) => {
        const map = {};
        [...(a || []), ...(b || [])].forEach(x => { if (!x || !x[key]) return; map[x[key]] = map[x[key]] ? { ...map[x[key]], ...x, subs: [...new Set([...(map[x[key]].subs || []), ...(x.subs || [])])] } : x; });
        return Object.values(map);
      };
      out.vocab = {
        industries: uniq(rv.industries, lv.industries),
        lossReasons: uniq(rv.lossReasons, lv.lossReasons),
        projectTypes: byId(rv.projectTypes, lv.projectTypes, 'name'),
        leaders: byId(rv.leaders, lv.leaders, 'id'),
        // Admin grants are additive too — a grant made in one browser must
        // survive a save from another.
        admins: uniq(rv.admins, lv.admins),
        toolAdmins: uniq(rv.toolAdmins, lv.toolAdmins),
      };
      // Reporting years: one setting, the later change wins.
      const ry = [rv.reportYears, lv.reportYears].filter(Boolean).sort((a, b) => String(a.setAt || '').localeCompare(String(b.setAt || ''))).pop();
      if (ry) out.vocab.reportYears = ry;
      // One-time cleanups: a cleanup that ran anywhere has run everywhere.
      if (rv.cleanups || lv.cleanups) out.vocab.cleanups = Object.assign({}, rv.cleanups || {}, lv.cleanups || {});
    }
    /* Revenue ledger + flash snapshots: union by PERIOD, never whole-key.
       Both are built up over time, often from different machines — Finance
       posts 2026 on their laptop while someone else works a prior year. The catch-all below takes whichever side wrote last for
       the entire key, which would silently drop the other month. Merging per
       period keeps every close that either side has, and only compares
       timestamps when the SAME period exists on both. */
    const unionByPeriod = (key, stamp) => {   // period = a year for the ledger, a month for snapshots
      const rp = remote[key], lp = local[key];
      if (!rp && !lp) return;
      const merged = { ...(rp || {}) };
      Object.entries(lp || {}).forEach(([ym, lv]) => {
        const rv = merged[ym];
        if (!rv) { merged[ym] = lv; return; }
        merged[ym] = (stamp(lv) >= stamp(rv)) ? lv : rv;
      });
      out[key] = merged;
    };
    unionByPeriod('ledger', (v) => (v && v.updatedAt) || '');
    // Snapshots nest a second level (period → label), so union that too: two
    // people capturing #1 FLASH and #2 FINAL for the same month both keep theirs.
    (function () {
      const rs = remote.snapshots, ls = local.snapshots;
      if (!rs && !ls) return;
      const merged = { ...(rs || {}) };
      Object.entries(ls || {}).forEach(([ym, labels]) => {
        if (!merged[ym]) { merged[ym] = labels; return; }
        const both = { ...merged[ym] };
        Object.entries(labels || {}).forEach(([lbl, snap]) => {
          const cur = both[lbl];
          if (!cur || ((snap && snap.asOf) || '') >= ((cur && cur.asOf) || '')) both[lbl] = snap;
        });
        merged[ym] = both;
      });
      out.snapshots = merged;
    })();

    // Anything added to the db in future: keep it rather than dropping it.
    Object.keys({ ...remote, ...local }).forEach(k => {
      if (k in out || k === 'schemaVersion') return;
      out[k] = (k in local) ? local[k] : remote[k];
    });
    return out;
  }

  /* A failed push is retried on its own when the failure is the kind that
     clears up: a conflict, a 5xx, a network drop, or a 401 (the access token
     was revoked early; the retry refreshes it, and if the refresh fails too,
     the sign-in prompt takes over). Anything else waits for the next save. */
  function isRetryable(e) {
    const msg = String(e && e.message);
    if (/\b401\b/.test(msg)) expireAccessToken();   // so the retry refreshes rather than resending the refused token
    return /conflict|412|\b401\b|failed: 5\d\d|network|fetch/i.test(msg);
  }
  const retryDelay = () => 5000 + Math.random() * 5000;
  /** The access token was refused (401) before its stamped expiry. Mark it
      expired so the next ensureToken() refreshes instead of reusing it. */
  function expireAccessToken() {
    try { const t = readTok(); if (t && t.access_token) { t.exp = 0; localStorage.setItem(TOK_KEY, JSON.stringify(t)); } } catch (e) {}
  }

  // ---- Debounced push (attached to store via attachRemote) ----
  let _pushTimer = null, _pending = null;
  function schedulePush(db) {
    _pending = db;
    emitSync('pending', 'Changes saved locally — syncing to Box…');
    clearTimeout(_pushTimer);
    _pushTimer = setTimeout(pushNow, BOX_CONFIG.pushDebounceMs);
  }
  async function pushNow() {
    if (!_pending) return;
    const tok = await ensureToken();
    if (!tok) { emitSync('signedout', 'Not signed in — changes are local only'); return; }
    const db = _pending; _pending = null;
    emitSync('syncing', 'Syncing to Box…');
    try {
      await uploadRemote(db);
      emitSync('synced', '');
    } catch (e) {
      /* Keep the data so a retry can flush it — but only if nothing newer
         arrived while the upload was in flight. Every pending value is the
         WHOLE book, so a newer one already contains this save; writing the
         old snapshot back over it would drop the newer edit. */
      if (!_pending) _pending = db;
      emitSync('error', e.message || 'Sync failed');
      console.warn('Box push failed', e);
      /* "will retry" must be true: re-arm in 5–10 s (jittered) rather than
         waiting for the next save, tab switch or close. */
      if (isRetryable(e)) {
        clearTimeout(_pushTimer);
        _pushTimer = setTimeout(pushNow, retryDelay());
      }
    }
  }
  /* Test seam for tests.html — module state the push paths depend on, and a
     way to put it back so a test's retry timer never fires into the next test. */
  Box._test = {
    schedulePush, boxFetch, rootItems, foldLocalIntoRemote, hasLocalBook, mergeRevenueDb,
    forgetRoot() { _rootItems = null; _rootItemsAt = 0; _rootPending = null; },
    pending: () => _pending,
    reset() { clearTimeout(_pushTimer); _pushTimer = null; _pending = null; _etag = null; },
  };
  // Manual "Sync now": flush pending, or re-push the current local db if nothing is pending.
  async function syncNow() {
    let db = _pending;
    if (!db) { try { db = JSON.parse(localBookRaw() || 'null'); } catch (e) {} }
    if (!db) { emitSync('synced', ''); return; }
    _pending = db;
    await pushNow();
  }

  /* Flush the debounced push the moment the tab is hidden or closing, instead of
     waiting out the debounce — closes the window where a fast close loses the
     last save. And warn the user if a sync is still pending on unload. */
  function flushPending() {
    if (_pending) { clearTimeout(_pushTimer); pushNow(); }
    /* The other debounced stores too. Only the project book was flushed on
       hide/close, so a ledger, studio or history save made in the last
       1.5 seconds before the tab closed stayed in this browser. */
    try { if (_revPending) { clearTimeout(_revTimer); revenuePushNow(); } } catch (e) {}
    try { if (_studioPending) { clearTimeout(_studioTimer); studioPushNow(); } } catch (e) {}
    try { if (_histPending) { clearTimeout(_histTimer); historyPushNow(); } } catch (e) {}
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPending();
    });
    window.addEventListener('pagehide', flushPending);
    window.addEventListener('beforeunload', (e) => {
      if (_pending) { flushPending(); e.preventDefault(); e.returnValue = ''; }
    });
  }
  Box.syncNow = syncNow;

  // ---- Staffing matrix file (staff.json) — the living strategy doc.
  // Same newest-wins whole-file pattern as studio.json.
  // SELF-CONFIGURING: if staffFileId is blank the file is found BY NAME in the
  // shared Box folder (created on first run), so every admin lands on the SAME
  // staff.json with zero setup — mappings + allocations sync across the team. ----
  let _staffEtag = null;
  let _staffId = null;
  async function resolveStaffFileId() {
    const cfg = BOX_CONFIG.staffFileId;
    if (cfg && !/PASTE/.test(cfg)) return cfg;
    if (_staffId) return _staffId;
    try { const c = localStorage.getItem('ufc_staff_file_id'); if (c) return (_staffId = c); } catch (e) {}
    // 1) look it up by name in the shared folder
    { const hit = await findByName('main', 'staff.json');
      if (hit) { _staffId = hit.id; try { localStorage.setItem('ufc_staff_file_id', hit.id); } catch (e) {} return hit.id; } }
    // 2) not there yet — first admin in creates it for everyone
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const up = await uploadNewFile(await folderFor('main'), 'staff.json', '{}');
    if (up.status === 409) {                                     // raced another admin — use theirs
      try { const j = await up.json(); const cid = j.context_info && j.context_info.conflicts && j.context_info.conflicts.id; if (cid) { _staffId = cid; try { localStorage.setItem('ufc_staff_file_id', cid); } catch (e) {} return cid; } } catch (e) {}
      throw new Error('staff.json create conflict — reload to retry');
    }
    if (!up.ok) throw new Error('could not create staff.json: HTTP ' + up.status);
    const j = await up.json(); const nid = j.entries && j.entries[0] && j.entries[0].id;
    if (!nid) throw new Error('staff.json create returned no id');
    _staffId = nid; try { localStorage.setItem('ufc_staff_file_id', nid); } catch (e) {}
    return nid;
  }
  async function pullStaff() {
    const id = await resolveStaffFileId();
    if (!id) return null;
    const res = await boxFetch('/files/' + id + '/content');
    if (res.status === 404) { _staffId = null; try { localStorage.removeItem('ufc_staff_file_id'); } catch (e) {} return null; }  // stale cached id — re-resolve next load
    if (!res.ok) throw new Error('staff pull failed: ' + res.status);
    /* One round trip, not two: the content response carries the file's ETag
       (the same value the metadata call returned). Fall back to the metadata
       call only if the header is missing, so the If-Match on the next upload
       is never sent blind. */
    let tag = null;
    try { tag = res.headers.get('etag'); } catch (e) {}
    if (tag) _staffEtag = tag.replace(/^W\//, '').replace(/"/g, '');
    else { const meta = await boxFetch('/files/' + id + '?fields=etag'); if (meta.ok) { const m = await meta.json(); _staffEtag = m.etag; } }
    const txt = await res.text();
    if (!txt || !txt.trim()) return null;                        // empty placeholder file
    try { return JSON.parse(txt); } catch (e) { return null; }   // not yet valid JSON → seed from local
  }
  /** Cheap change check: compares the remote etag to the one we last saw;
      returns the fresh db only when a TEAMMATE saved since, else null. */
  async function pullStaffIfChanged() {
    const id = await resolveStaffFileId(); if (!id) return null;
    const meta = await boxFetch('/files/' + id + '?fields=etag');
    if (!meta.ok) return null;
    const m = await meta.json();
    if (_staffEtag && m.etag === _staffEtag) return null;        // unchanged since our last pull/push
    return pullStaff();
  }
  async function uploadStaff(db, depth) {
    const id = await resolveStaffFileId();
    if (!id) return;
    /* No etag means this page has never seen Box's copy of staff.json, and a
       PUT without If-Match replaces whatever is there — every teammate edit
       since this browser last synced. Look first; merge if there is anything
       to merge. Data Repair reached this path from a cold page. */
    if (!_staffEtag) {
      const remote = await pullStaff();          // sets _staffEtag when the file exists
      const Staff = window.UFC_Staff;
      if (remote && remote.allocations && Staff && Staff.mergeFromRemote) db = Staff.mergeFromRemote(remote);
    }
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const res = await overwriteFile(id, 'staff.json', JSON.stringify(db), _staffEtag);
    if (res.status === 412) {
      /* Someone else saved first. Re-uploading our copy would erase their rows,
         so PULL → MERGE at record level → push the merged result. */
      if ((depth || 0) >= 3) throw new Error('staff push failed: repeated conflicts');
      await conflictPause(depth);
      const remote = await pullStaff();          // also refreshes _staffEtag
      const Staff = window.UFC_Staff;
      let merged = db;
      if (remote && Staff && Staff.mergeFromRemote) merged = Staff.mergeFromRemote(remote);
      else if (remote && Staff && Staff.hydrateFromRemote) { Staff.hydrateFromRemote(remote); merged = remote; }
      return uploadStaff(merged, (depth || 0) + 1);
    }
    if (!res.ok) throw new Error('staff push failed: ' + res.status);
    try { const j = await res.json(); if (j.entries && j.entries[0]) _staffEtag = j.entries[0].etag; } catch (e) {}
  }

  // ---- studio.json (retired Revenue Studio) — SEPARATE from projects.json ----
  let _studioEtag = null;
  async function pullStudio() {
    const id = BOX_CONFIG.studioFileId;
    if (!id || /PASTE/.test(id)) return Store.defaultStudio();   // not configured yet → local only
    /* No metadata pre-call. It existed only to capture the etag for the next
       upload's If-Match, and the content response carries the same etag in a
       header — so the extra round trip bought nothing and cost a full one.
       Every Box call is ~800ms in production regardless of payload size, so
       this halves the wait for the one page that reads this file. */
    const res = await boxFetch('/files/' + id + '/content');
    _studioEtag = res.headers.get('etag') || _studioEtag;
    if (res.status === 404) return Store.defaultStudio();
    if (!res.ok) throw new Error('studio pull failed: ' + res.status);
    return JSON.parse(await res.text());
  }
  /* Merge strategy: baselines carry no updatedAt (they're frozen targets, rarely
     edited concurrently) so a same-id collision keeps the local copy — it's the
     one this upload is actively trying to save. Scenarios DO carry updatedAt, so
     those merge newest-wins per id, same pattern as projects. Either way, every
     record from BOTH sides survives the merge — nothing is silently dropped. */
  function mergeStudioDb(remote, local) {
    const out = Store.defaultStudio();
    out.baselines = { ...(remote.baselines || {}), ...(local.baselines || {}) };
    const scen = { ...(remote.scenarios || {}) };
    Object.entries(local.scenarios || {}).forEach(([id, ls]) => {
      const rs = scen[id];
      if (!rs || (ls.updatedAt || '') >= (rs.updatedAt || '')) scen[id] = ls;
    });
    out.scenarios = scen;
    return out;
  }
  async function uploadStudio(s, depth) {
    const id = BOX_CONFIG.studioFileId;
    if (!id || /PASTE/.test(id)) return;                         // local-only until configured
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const res = await overwriteFile(id, 'studio.json', JSON.stringify(s), _studioEtag);
    if (res.status === 412) {
      // Someone else saved first. Re-uploading our copy as-is would erase their
      // baselines/scenarios, so PULL → MERGE at record level → retry, same as
      // staff.json — this used to just give up silently here, dropping the edit.
      if ((depth || 0) >= 3) throw new Error('studio push failed: repeated conflicts');
      await conflictPause(depth);
      const remote = await pullStudio();          // also refreshes _studioEtag
      const merged = mergeStudioDb(mergeStudioDb(remote, s), Store.readStudio());   // and a save made meanwhile
      Store.hydrateStudioFromRemote(merged);
      return uploadStudio(merged, (depth || 0) + 1);
    }
    if (!res.ok) throw new Error('studio upload failed: ' + res.status);
    const j = await res.json(); if (j.entries && j.entries[0]) _studioEtag = j.entries[0].etag;
  }
  let _studioTimer = null, _studioPending = null;
  function scheduleStudioPush(s) {
    _studioPending = s;
    clearTimeout(_studioTimer);
    _studioTimer = setTimeout(studioPushNow, BOX_CONFIG.pushDebounceMs);
  }
  async function studioPushNow() {
    if (!_studioPending) return;
    const tok = await ensureToken(); if (!tok) return;
    const s = _studioPending; _studioPending = null;
    try { await uploadStudio(s); }
    catch (e) {
      if (!_studioPending) _studioPending = s;               // a newer save already holds everything this one did
      console.warn('studio push failed', e);
      emitSync('error', 'Studio not saved to Box yet' + (isRetryable(e) ? ' — retrying' : ': ' + (e.message || e)));
      if (isRetryable(e)) { clearTimeout(_studioTimer); _studioTimer = setTimeout(studioPushNow, retryDelay()); }
    }
  }
  Box.pullStudio = pullStudio;
  /** Cheap change check: compares the remote etag to the one we last saw;
      returns the fresh studio db only when a TEAMMATE saved since, else null. */
  async function pullStudioIfChanged() {
    const id = BOX_CONFIG.studioFileId;
    if (!id || /PASTE/.test(id)) return null;
    const meta = await boxFetch('/files/' + id + '?fields=etag');
    if (!meta.ok) return null;
    const m = await meta.json();
    if (_studioEtag && m.etag === _studioEtag) return null;      // unchanged since our last pull/push
    return pullStudio();
  }
  /** Pull-if-changed + record-level merge + hydrate, in one call — used by the
      live-refresh loop so a long-lived tab's local cache never goes stale
      enough for the next save to conflict with (or clobber) a teammate's. */
  Box.refreshStudioIfChanged = async function () {
    const remote = await pullStudioIfChanged();
    if (!remote) return false;
    const merged = mergeStudioDb(remote, Store.readStudio());
    Store.hydrateStudioFromRemote(merged);
    return true;
  };

  /* ---- Revenue Reconciliation file (revenue.json) — SEPARATE from projects.json.
     Actuals are a different kind of data on a different cadence: re-posting a
     close would otherwise churn the file every project record shares. Uses the
     staff.json SELF-CONFIGURING pattern — with no file id set, it is found by
     name in the shared folder (created on first run), so every admin lands on
     the same revenue.json with zero Box setup. ---- */
  let _revEtag = null;
  let _revId = null;
  async function resolveRevenueFileId() {
    const cfg = BOX_CONFIG.revenueFileId;
    if (cfg && !/PASTE/.test(cfg)) return cfg;
    if (_revId) return _revId;
    try { const c = localStorage.getItem('ufc_revenue_file_id'); if (c) return (_revId = c); } catch (e) {}
    { const hit = await findByName('main', 'revenue.json');
      if (hit) { _revId = hit.id; try { localStorage.setItem('ufc_revenue_file_id', hit.id); } catch (e) {} return hit.id; } }
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const up = await uploadNewFile(await folderFor('main'), 'revenue.json', JSON.stringify(Store.defaultRevenue()));
    if (up.status === 409) {                                     // raced another admin — use theirs
      try { const j = await up.json(); const cid = j.context_info && j.context_info.conflicts && j.context_info.conflicts.id; if (cid) { _revId = cid; try { localStorage.setItem('ufc_revenue_file_id', cid); } catch (e) {} return cid; } } catch (e) {}
      throw new Error('revenue.json create conflict — reload to retry');
    }
    if (!up.ok) throw new Error('could not create revenue.json: HTTP ' + up.status);
    const j = await up.json(); const nid = j.entries && j.entries[0] && j.entries[0].id;
    if (!nid) throw new Error('revenue.json create returned no id');
    _revId = nid; try { localStorage.setItem('ufc_revenue_file_id', nid); } catch (e) {}
    return nid;
  }
  async function pullRevenue() {
    const id = await resolveRevenueFileId();
    if (!id) return Store.defaultRevenue();
    // Etag off the content response — see pullStudio for why the separate
    // metadata call was pure cost.
    const res = await boxFetch('/files/' + id + '/content');
    _revEtag = res.headers.get('etag') || _revEtag;
    if (res.status === 404) return Store.defaultRevenue();
    if (!res.ok) throw new Error('revenue pull failed: ' + res.status);
    const txt = await res.text();
    if (!txt.trim()) return Store.defaultRevenue();
    const parsed = JSON.parse(txt);
    parsed.ledger = parsed.ledger || {};
    return parsed;
  }
  /* Merge at ROW level, not year level. Everything lives under one year, so a
     whole-year newest-wins would be newest-wins for the entire ledger — two
     admins working different projects in 2026 would erase each other. Rows
     carry their own updatedAt, so each project's line survives on its merits;
     a year present on only one side is kept whole. */
  /* Two copies of the revenue book: per cell the newer stamp wins; per month
     the newer lock/reopen wins (a lock and a reopen on the same month from two
     browsers resolve to whichever happened last). Nothing is dropped. */
  function mergeRevenueDb(remote, local) {
    const out = Store.defaultRevenue();
    const R = (remote && remote.recon) || {}, L = (local && local.recon) || {};
    new Set([...Object.keys(R), ...Object.keys(L)]).forEach(yk => {
      const ry = R[yk] || { months: {}, cells: {} }, ly = L[yk] || { months: {}, cells: {} };
      const cells = { ...(ry.cells || {}) };
      Object.entries(ly.cells || {}).forEach(([k, lc]) => {
        const rc = cells[k];
        const lt = Math.max(Date.parse((lc && lc.at) || 0) || 0, Date.parse((lc && lc.settledAt) || 0) || 0);
        const rt = Math.max(Date.parse((rc && rc.at) || 0) || 0, Date.parse((rc && rc.settledAt) || 0) || 0);
        if (!rc || lt >= rt) cells[k] = lc;
      });
      const months = { ...(ry.months || {}) };
      Object.entries(ly.months || {}).forEach(([k, lm]) => {
        const rm = months[k];
        if (!rm || ((lm && lm.updatedAt) || '') >= ((rm && rm.updatedAt) || '')) months[k] = lm;
      });
      out.recon[yk] = { months, cells };
    });
    /* Financial Tracking (TEST): its lines, snapshots and opening balances
       each carry an `at`; the newer copy wins, key by key. */
    const RF = (remote && remote.fin) || {}, LF = (local && local.fin) || {};
    const newer = (a, b) => (!a ? b : !b ? a : ((Date.parse(b.at || 0) || 0) >= (Date.parse(a.at || 0) || 0) ? b : a));
    const byKey = (ro, lo) => { const m = { ...(ro || {}) }; Object.entries(lo || {}).forEach(([k, v]) => { m[k] = newer(m[k], v); }); return m; };
    /* `asked` (who Finance chased about which item, #222) was never added
       here, so every page load and every conflict merge dropped it. */
    out.fin = { lines: byKey(RF.lines, LF.lines), opening: byKey(RF.opening, LF.opening), asked: byKey(RF.asked, LF.asked), cycles: {} };
    new Set([...Object.keys(RF.cycles || {}), ...Object.keys(LF.cycles || {})]).forEach(ck => {
      const rc = (RF.cycles || {})[ck] || {}, lc = (LF.cycles || {})[ck] || {}; const c = {};
      ['flash', 'final', 'eom'].forEach(k => { const v = newer(rc[k], lc[k]); if (v) c[k] = v; });
      const la = lc.lockedAt || '', ra = rc.lockedAt || ''; if (la || ra) c.lockedAt = la >= ra ? la : ra;
      out.fin.cycles[ck] = c;
    });
    /* Anything added to the book later: keep it rather than drop it on the
       next merge (the same rule as the project book's mergeDb). */
    Object.keys(Object.assign({}, RF, LF)).forEach(k => { if (!(k in out.fin)) out.fin[k] = (k in LF) ? LF[k] : RF[k]; });
    Object.keys(Object.assign({}, remote || {}, local || {})).forEach(k => {
      if (k in out || k === 'schemaVersion') return;
      out[k] = (local && k in local) ? local[k] : remote[k];
    });
    return out;
  }
  async function uploadRevenue(r, depth) {
    const id = await resolveRevenueFileId();
    if (!id) return;
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const res = await overwriteFile(id, 'revenue.json', JSON.stringify(r), _revEtag);
    if (res.status === 412) {
      // A teammate saved first. Re-uploading ours as-is would erase their work,
      // so pull → merge per row → retry.
      if ((depth || 0) >= 3) throw new Error('revenue push failed: repeated conflicts');
      await conflictPause(depth);
      const remote = await pullRevenue();          // also refreshes _revEtag
      const merged = mergeRevenueDb(mergeRevenueDb(remote, r), Store.readRevenue());   // and a save made meanwhile
      Store.hydrateRevenueFromRemote(merged);
      return uploadRevenue(merged, (depth || 0) + 1);
    }
    if (!res.ok) throw new Error('revenue upload failed: ' + res.status);
    const j = await res.json(); if (j.entries && j.entries[0]) _revEtag = j.entries[0].etag;
  }
  let _revTimer = null, _revPending = null;
  function scheduleRevenuePush(r) {
    _revPending = r;
    clearTimeout(_revTimer);
    _revTimer = setTimeout(revenuePushNow, BOX_CONFIG.pushDebounceMs);
  }
  async function revenuePushNow() {
    if (!_revPending) return;
    const tok = await ensureToken(); if (!tok) return;
    const r = _revPending; _revPending = null;
    try { await uploadRevenue(r); }
    catch (e) {
      if (!_revPending) _revPending = r;               // a newer save already holds everything this one did
      console.warn('revenue push failed', e);
      emitSync('error', 'Revenue ledger not saved to Box yet' + (isRetryable(e) ? ' — retrying' : ': ' + (e.message || e)));
      if (isRetryable(e)) { clearTimeout(_revTimer); _revTimer = setTimeout(revenuePushNow, retryDelay()); }
    }
  }
  Box.pullRevenue = pullRevenue;
  /** The daily Clockify drop, if the scheduled job has written one:
      { pulledAt, actuals:{csv…}, lateness, users, projects } or null. Found by
      name in Main Source; never cached, it is read once per page load. */
  Box.pullClockifyDrop = async function () {
    const f = await findByName('main', 'clockify-latest.json');
    if (!f) return null;
    const res = await boxFetch('/files/' + f.id + '/content');
    if (!res.ok) throw new Error('clockify drop pull failed: ' + res.status);
    const txt = await res.text(); if (!txt.trim()) return null;
    const drop = JSON.parse(txt); drop._fileId = f.id;
    return drop;
  };
  /** The org-chart drop (org-latest.json, written by api/org-daily or by hand
      through writeOrgDrop): current employees with reporting lines by email. */
  Box.pullOrgDrop = async function () {
    const f = await findByName('main', 'org-latest.json');
    if (!f) return null;
    const res = await boxFetch('/files/' + f.id + '/content');
    if (!res.ok) throw new Error('org drop pull failed: ' + res.status);
    const txt = await res.text(); if (!txt.trim()) return null;
    const drop = JSON.parse(txt); drop._fileId = f.id;
    return drop;
  };
  /** Write a drop file (org-latest.json, clockify-latest.json) into Main
      Source with the signed-in session — the path when the server-side Box
      app is not authorised. Creates or replaces. */
  async function writeMainDrop(name, drop) {
    if (!BOX_CONFIG.enabled) throw new Error('Box is off');
    const token = await ensureToken(); if (!token) throw new Error('not signed in to Box');
    const body = JSON.stringify(drop);
    const existing = await findByName('main', name);
    const res = existing ? await overwriteFile(existing.id, name, body) : await uploadNewFile(await folderFor('main'), name, body);
    if (!res.ok) throw new Error('Box refused ' + name + ': HTTP ' + res.status);
    return { name, replaced: !!existing };
  }
  Box.writeOrgDrop = (drop) => writeMainDrop('org-latest.json', drop);
  Box.writeClockifyDrop = (drop) => writeMainDrop('clockify-latest.json', drop);
  /** Push the revenue book now — a lock or a status should reach Box before the tab closes. */
  Box.flushRevenue = async function () { clearTimeout(_revTimer); await revenuePushNow(); };
  /** Pull-if-changed + row-level merge + hydrate — so a tab left open all day
      picks up a teammate's reconciliation instead of overwriting it. */
  Box.refreshRevenueIfChanged = async function () {
    const id = await resolveRevenueFileId();
    if (!id) return false;
    const meta = await boxFetch('/files/' + id + '?fields=etag');
    if (!meta.ok) return false;
    const m = await meta.json();
    if (_revEtag && m.etag === _revEtag) return false;
    const remote = await pullRevenue();
    const merged = mergeRevenueDb(remote, Store.readRevenue());
    Store.hydrateRevenueFromRemote(merged);
    return true;
  };

  /* ---- Revenue Diff history (history.json) — LAZY BY DESIGN ---------------
     The one file the app never pulls on boot.

     Every other store is on the critical path because some page needs it to
     draw. This one is read by a single tab in Executive Reporting, it grows
     forever on purpose, and it is the only store whose size is unbounded —
     so putting it in boot would mean every page in the app paid, every load,
     for data almost nobody is looking at. Call Box.pullHistory() when the
     Revenue Diff tab opens; nothing else touches it.

     Self-configuring by name, same as revenue.json: no Box setup, and every
     admin lands on the same file. ---- */
  let _histEtag = null, _histId = null;
  async function resolveHistoryFileId() {
    if (_histId) return _histId;
    try { const c = localStorage.getItem('ufc_history_file_id'); if (c) return (_histId = c); } catch (e) {}
    { const hit = await findByName('main', 'history.json');
      if (hit) { _histId = hit.id; try { localStorage.setItem('ufc_history_file_id', hit.id); } catch (e) {} return hit.id; } }
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const up = await uploadNewFile(await folderFor('main'), 'history.json', JSON.stringify({ schemaVersion: 1, snapshots: {} }));
    if (up.status === 409) {
      try { const j = await up.json(); const cid = j.context_info && j.context_info.conflicts && j.context_info.conflicts.id; if (cid) { _histId = cid; try { localStorage.setItem('ufc_history_file_id', cid); } catch (e) {} return cid; } } catch (e) {}
      throw new Error('history.json create conflict — reload to retry');
    }
    if (!up.ok) throw new Error('could not create history.json: HTTP ' + up.status);
    const j = await up.json(); const nid = j.entries && j.entries[0] && j.entries[0].id;
    if (!nid) throw new Error('history.json create returned no id');
    _histId = nid; try { localStorage.setItem('ufc_history_file_id', nid); } catch (e) {}
    return nid;
  }
  const EMPTY_HIST = () => ({ schemaVersion: 1, snapshots: {} });
  async function pullHistory() {
    const id = await resolveHistoryFileId();
    if (!id) return EMPTY_HIST();
    const res = await boxFetch('/files/' + id + '/content');
    if (res.status === 404) return EMPTY_HIST();
    if (!res.ok) throw new Error('history pull failed: ' + res.status);
    _histEtag = res.headers.get('etag') || _histEtag;
    const txt = await res.text();
    if (!txt.trim()) return EMPTY_HIST();
    const parsed = JSON.parse(txt);
    parsed.snapshots = parsed.snapshots || {};
    return parsed;
  }
  async function uploadHistory(h, depth) {
    const id = await resolveHistoryFileId();
    if (!id) return;
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const res = await overwriteFile(id, 'history.json', JSON.stringify(h), _histEtag);
    if (res.status === 412) {
      /* A teammate wrote first. Snapshots are immutable once taken, so the
         merge is a plain union by id — no field-level conflict to resolve. */
      if ((depth || 0) >= 3) throw new Error('history push failed: repeated conflicts');
      await conflictPause(depth);
      const remote = await pullHistory();
      const merged = Store.mergeHistory(Store.mergeHistory(remote, h), Store.readHistory());   // and one taken meanwhile
      Store.hydrateHistoryFromRemote(merged);
      return uploadHistory(merged, (depth || 0) + 1);
    }
    if (!res.ok) throw new Error('history upload failed: ' + res.status);
    const j = await res.json(); if (j.entries && j.entries[0]) _histEtag = j.entries[0].etag;
  }
  let _histTimer = null, _histPending = null;
  function scheduleHistoryPush(h) {
    _histPending = h;
    clearTimeout(_histTimer);
    _histTimer = setTimeout(historyPushNow, BOX_CONFIG.pushDebounceMs);
  }
  async function historyPushNow() {
    if (!_histPending) return;
    const tok = await ensureToken(); if (!tok) return;
    const h = _histPending; _histPending = null;
    try { await uploadHistory(h); }
    catch (e) {
      if (!_histPending) _histPending = h;               // a newer save already holds everything this one did
      console.warn('history push failed', e);
      emitSync('error', 'Revenue history not saved to Box yet' + (isRetryable(e) ? ' — retrying' : ': ' + (e.message || e)));
      if (isRetryable(e)) { clearTimeout(_histTimer); _histTimer = setTimeout(historyPushNow, retryDelay()); }
    }
  }
  /** Load history.json into the local store and start mirroring writes back.
      Idempotent — the Revenue Diff tab calls it every time it opens. */
  Box.pullHistory = async function () {
    const remote = await pullHistory();
    const merged = Store.mergeHistory(remote, Store.readHistory());
    Store.hydrateHistoryFromRemote(merged);
    Store.attachHistoryRemote(scheduleHistoryPush);
    return merged;
  };
  /** Flush any debounced history write immediately — the backfill writes a
      lot at once and shouldn't rely on the tab staying open. */
  Box.flushHistory = async function () { clearTimeout(_histTimer); await historyPushNow(); };

  /* ---- Reading the dated backups ------------------------------------------
     These are ordinary Box copies of projects.json, and until now nothing
     read them back. For Revenue Diff they are the raw material: the only
     record of what the forecast said before today. ---- */
  /** Dated backups, oldest first: [{ id, name, date }]. */
  Box.listBackups = async function () {
    const entries = await listKind('backups', true);
    return entries
      .filter(e => e.type === 'file' && e.name.indexOf(BACKUP_PREFIX) === 0 && /\.json$/.test(e.name))
      .map(e => ({ id: e.id, name: e.name, size: e.size || 0,
                   date: e.name.slice(BACKUP_PREFIX.length, BACKUP_PREFIX.length + 10) }))
      .filter(e => /^\d{4}-\d{2}-\d{2}$/.test(e.date))
      .sort((a, b) => a.date.localeCompare(b.date));
  };
  /** The parsed project book out of one backup file. */
  Box.readBackup = async function (fileId) {
    const res = await boxFetch('/files/' + fileId + '/content');
    if (!res.ok) throw new Error('could not read backup ' + fileId + ': ' + res.status);
    const parsed = JSON.parse(await res.text());
    return parsed && parsed.projects ? parsed.projects : {};
  };


  /* ---- Activity trail (activity-YYYY-MM.json) — ONE FILE PER MONTH ---------
     The audit trail used to ride inside projects.json, which is why it had to
     be capped: an append-only log that grows forever cannot sit on the critical
     path of twenty pages that never read it.

     It is a file per month now, and the shape does the work:

       A WRITER touches only the CURRENT month. It never sees a byte of history,
       so logging costs the same in year five as on day one.

       A PAST MONTH is finished. Nothing re-uploads it, nothing re-merges it,
       so keeping every year costs nothing — which is what makes "we keep
       everything" true rather than just a larger number.

       A READER (the Change Log) pulls only the months it is showing.

     MERGES ARE UNIONS AND NOTHING IS EVER DELETED. Entries are keyed by a
     unique id, so merging two copies is a union of two maps: order-independent,
     safe to repeat, and impossible to lose an entry in. Two admins logging in
     the same second keep both entries; a retried push double-counts nothing; a
     backfill can be re-run with no effect.

     NEVER UPLOAD WITHOUT A MERGE BASE. If we hold no etag for a shard, we have
     not seen what is in Box, and PUTting our copy would erase whatever a
     teammate wrote. Every upload path below pulls first in that case. An audit
     trail that a sync bug can shorten is worth nothing in the month you need it.
     ---- */
  const ACT_PREFIX = 'activity-';
  const ACT_IDS_KEY = 'ufc_activity_file_ids';
  let _actEtags = {};                      // month -> etag of the copy we last saw
  let _actIds = null;                      // month -> Box file id

  function actIds() {
    if (_actIds) return _actIds;
    try { _actIds = JSON.parse(localStorage.getItem(ACT_IDS_KEY) || '{}') || {}; } catch (e) { _actIds = {}; }
    return _actIds;
  }
  function rememberActId(month, id) {
    const m = actIds(); m[month] = id;
    try { localStorage.setItem(ACT_IDS_KEY, JSON.stringify(m)); } catch (e) {}
  }
  function forgetActId(month) {
    const m = actIds(); delete m[month];
    try { localStorage.setItem(ACT_IDS_KEY, JSON.stringify(m)); } catch (e) {}
  }
  const actName = (month) => ACT_PREFIX + month + '.json';

  /** Which months exist in Box. One folder listing, no downloads — this is how
      the Change Log knows how far the trail reaches before fetching any of it. */
  Box.listActivityMonths = async function () {
    let entries; try { entries = await listKind('logs', true); } catch (e) { return []; }
    const out = [];
    entries.forEach(e => {
      if (e.type !== 'file') return;
      const m = /^activity-(\d{4}-\d{2})\.json$/.exec(e.name || '');
      if (!m) return;
      rememberActId(m[1], e.id);
      out.push(m[1]);
    });
    return out.sort();
  };

  /** The Box id for one month's file. `create` makes it if missing — only the
      writer of the current month ever asks for that. */
  async function resolveActShardId(month, create) {
    const cached = actIds()[month];
    if (cached) return cached;
    { const hit = await findByName('logs', actName(month));
      if (hit) { rememberActId(month, hit.id); return hit.id; } }
    if (!create) return null;
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const seed = JSON.stringify({ schemaVersion: 1, month, updatedAt: null, entries: {} });
    const up = await uploadNewFile(await folderFor('logs'), actName(month), seed);
    if (up.status === 409) {                                   // raced a teammate — use theirs
      try { const j = await up.json(); const cid = j.context_info && j.context_info.conflicts && j.context_info.conflicts.id;
            if (cid) { rememberActId(month, cid); return cid; } } catch (e) {}
      throw new Error(actName(month) + ' create conflict — reload to retry');
    }
    if (!up.ok) throw new Error('could not create ' + actName(month) + ': HTTP ' + up.status);
    const j = await up.json(); const nid = j.entries && j.entries[0] && j.entries[0].id;
    if (!nid) throw new Error(actName(month) + ' create returned no id');
    rememberActId(month, nid);
    return nid;
  }

  /** One month's file, as stored. null when it does not exist yet. */
  async function pullActShard(month) {
    const id = await resolveActShardId(month, false);
    if (!id) return null;
    const meta = await boxFetch('/files/' + id + '?fields=etag');
    if (meta.ok) { const m = await meta.json(); _actEtags[month] = m.etag; }
    const res = await boxFetch('/files/' + id + '/content');
    if (res.status === 404) { forgetActId(month); delete _actEtags[month]; return null; }   // stale cached id
    if (!res.ok) throw new Error('activity pull failed for ' + month + ': ' + res.status);
    const txt = await res.text();
    if (!txt || !txt.trim()) return null;
    try { const p = JSON.parse(txt); return (p && p.entries) ? p : null; } catch (e) { return null; }
  }

  /** Push one month. Always merges onto what Box holds first — see the note
      above about never uploading without a merge base. */
  async function uploadActShard(month, depth) {
    const local = Store.getActivityShard(month);
    if (!local) return;
    // No etag means we have never seen Box's copy of this month. Look first.
    if (!_actEtags[month]) {
      const remote = await pullActShard(month);
      if (remote) Store.hydrateActivityShard(month, remote);
    }
    const merged = Store.getActivityShard(month) || local;
    const id = await resolveActShardId(month, true);
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const body = JSON.stringify({ schemaVersion: 1, month, updatedAt: merged.updatedAt, entries: merged.entries });
    const res = await overwriteFile(id, actName(month), body, _actEtags[month]);
    if (res.status === 412) {
      if ((depth || 0) >= 4) throw new Error('activity push failed: repeated conflicts on ' + month);
      await conflictPause(depth);
      const remote = await pullActShard(month);                // also refreshes the etag
      if (remote) Store.hydrateActivityShard(month, remote);   // union — their entries and ours
      return uploadActShard(month, (depth || 0) + 1);
    }
    if (!res.ok) throw new Error('activity push failed for ' + month + ': ' + res.status);
    try { const j = await res.json(); if (j.entries && j.entries[0]) _actEtags[month] = j.entries[0].etag; } catch (e) {}
    Store.markActivityShardClean(month);
  }

  let _actTimer = null, _actPushing = null;
  async function activityPushNow() {
    if (_actPushing) return _actPushing;                       // never two in flight for the same shards
    const months = Store.dirtyActivityShards();
    if (!months.length) return;
    _actPushing = (async () => {
      let failed = null;
      for (const m of months) {
        try { await uploadActShard(m); }
        catch (e) { failed = e; console.warn('activity shard push failed (it stays queued)', m, e); }
      }
      // It stays queued — and now it also goes again on its own, not at the next log entry.
      if (failed && isRetryable(failed)) { clearTimeout(_actTimer); _actTimer = setTimeout(activityPushNow, retryDelay()); }
    })().finally(() => { _actPushing = null; });
    return _actPushing;
  }
  function scheduleActivityPush() {
    clearTimeout(_actTimer);
    _actTimer = setTimeout(activityPushNow, BOX_CONFIG.pushDebounceMs);
  }
  /** Flush now — the Change Log's backfill writes a lot at once and must not
      depend on the tab staying open. */
  Box.flushActivity = async function () { clearTimeout(_actTimer); await activityPushNow(); };

  /** Pull specific months into the local store. The Change Log asks for the
      window it is showing; nothing else asks at all. */
  Box.pullActivityMonths = async function (months) {
    const out = [];
    for (const m of (months || [])) {
      try { const sh = await pullActShard(m); if (sh) { Store.hydrateActivityShard(m, sh); out.push(m); } }
      catch (e) { console.warn('activity month pull failed', m, e); }
    }
    return out;
  };

  /** Recover history out of the weekly backups.

      Each projects-backup-YYYY-MM-DD.json is a whole copy of projects.json as
      it stood that week, and back when the trail lived inside that file, it
      carried whatever the trail held at the time. Those entries are the only
      surviving record of the days the old 500-entry cap threw away.

      Sampled, not continuous: a weekly copy taken while the cap held roughly
      two days means roughly two days recovered per week. Re-running is free —
      the ingest is a union by entry id. */
  Box.backfillActivityFromBackups = async function (onProgress) {
    const backups = await Box.listBackups();
    let scanned = 0, found = 0, added = 0;
    for (const b of backups) {
      try {
        const res = await boxFetch('/files/' + b.id + '/content');
        if (!res.ok) continue;
        const parsed = JSON.parse(await res.text());
        scanned++;
        const trail = Array.isArray(parsed && parsed.activity) ? parsed.activity : [];
        if (!trail.length) continue;
        found += trail.length;
        added += Store.ingestActivityEntries(trail);
      } catch (e) { /* one unreadable backup must not stop the sweep */ }
      if (typeof onProgress === 'function') onProgress({ scanned, total: backups.length, found, added, at: b.date });
    }
    if (added) await Box.flushActivity();
    return { backups: backups.length, scanned, found, added };
  };

  /* ---- Rolling weekly backup ----------------------------------------------
     Box already versions projects.json on every upload (first-line recovery:
     Box → projects.json → Version History). This adds a SECOND line: a dated
     copy (projects-backup-YYYY-MM-DD.json) in the same folder, refreshed at
     most weekly and KEPT INDEFINITELY — so a version-history mishap or a
     deleted file has cold copies to fall back on, and the series doubles as
     a dated history of the book for period-over-period comparison. Any
     signed-in user's boot can create it; a 409 means someone else already
     made today's. */
  const BACKUP_PREFIX = 'projects-backup-';
  /* KEEP THEM ALL. These dated copies were built as a disaster-recovery
     second line, so a rolling window of 8 (~2 months) was enough. They have
     since become the only record of what the book looked like at a point in
     time — the raw material for comparing the forecast across dates — and
     pruning them was quietly destroying history a week at a time.
     Set a positive number here to resume pruning; 0 means never prune. */
  const BACKUP_KEEP = 0;
  async function weeklyBackup() {
    try {
      const last = Number(localStorage.getItem('ufc_last_backup_check') || 0);
      if (Date.now() - last < 20 * 3600 * 1000) return;               // check at most ~daily per browser
      localStorage.setItem('ufc_last_backup_check', String(Date.now()));
      // limit=1000 is Box's page size. At one backup a week that is ~19 years
      // of history before this would need paging — but it IS a ceiling, so if
      // the folder ever approaches it, page this call rather than losing the
      // oldest entries silently.
      const entries = await listKind('backups', true);
      const backups = entries.filter(e => e.type === 'file' && e.name.indexOf(BACKUP_PREFIX) === 0)
        .sort((a, b) => a.name.localeCompare(b.name));
      const newest = backups.length ? backups[backups.length - 1].name.slice(BACKUP_PREFIX.length, BACKUP_PREFIX.length + 10) : '';
      if (newest && (Date.now() - new Date(newest).getTime()) < 7 * 86400000) return;   // fresh enough
      const today = new Date().toISOString().slice(0, 10);
      const cp = await boxFetch('/files/' + BOX_CONFIG.dataFileId + '/copy', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: { id: await folderFor('backups') }, name: BACKUP_PREFIX + today + '.json' }),
      });
      if (!cp.ok && cp.status !== 409) return;                        // 409 = a teammate beat us to it
      if (BACKUP_KEEP > 0) {
        const excess = backups.length + 1 - BACKUP_KEEP;
        for (let i = 0; i < excess; i++) { try { await boxFetch('/files/' + backups[i].id, { method: 'DELETE' }); } catch (e) {} }
      }
    } catch (e) { /* backups must never break boot */ }
  }

  /* ---- CONFIRMED BOOKS (confirmed-<book id>.json) ---------------------------
     One file per book, created by an admin. A book id is the creation date
     plus the name ("2026-09-10-revenue-projections-12"); books from before
     names existed are keyed by their month ("2026-09"). Every
     leader's confirmation writes into it, so — exactly like the activity
     shards — no upload ever goes out without merging onto Box's copy first,
     and a 412 is answered with pull → merge → retry. The merge is keyed per
     leader and per project (confirmed-book.js), so two people confirming at
     the same moment both land. ---- */
  const CONF_PREFIX = 'confirmed-';
  const CONF_IDS_KEY = 'ufc_confirmed_file_ids';
  const CONF_ETAGS_KEY = 'ufc_confirmed_etags_v1';
  const Confirm = () => window.UFC_Confirm;
  /* The etag of each book as this browser last MERGED it. Persisted, because
     an in-memory etag meant every page load — every page with the countdown
     pill, and the book page itself — downloaded the whole open book again
     (a megabyte once everyone has confirmed) and merged it, before the page
     could draw. Written only after a successful merge or upload, so a match
     always means the local copy is at least that version. */
  let _confEtags = {};
  try { _confEtags = JSON.parse(localStorage.getItem(CONF_ETAGS_KEY) || '{}') || {}; } catch (e) { _confEtags = {}; }
  function persistConfEtags() { try { localStorage.setItem(CONF_ETAGS_KEY, JSON.stringify(_confEtags)); } catch (e) {} }
  /* What the last folder listing said each book's etag is — one call for all
     of them, so an unchanged book costs no metadata call and no download. */
  const _listedEtags = {};
  function confIds() { try { return JSON.parse(localStorage.getItem(CONF_IDS_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function rememberConfId(ym, id) { const m = confIds(); m[ym] = id; try { localStorage.setItem(CONF_IDS_KEY, JSON.stringify(m)); } catch (e) {} }
  function forgetConfId(ym) { const m = confIds(); delete m[ym]; try { localStorage.setItem(CONF_IDS_KEY, JSON.stringify(m)); } catch (e) {} }
  const confName = (ym) => CONF_PREFIX + ym + '.json';

  /** Which months exist in Box — one folder listing, no downloads. */
  Box.listConfirmCycles = async function () {
    const entries = await listKind('books', true); const out = [];
    entries.forEach(e => {
      if (e.type !== 'file') return;
      const m = /^confirmed-([A-Za-z0-9._-]+)\.json$/.exec(e.name || '');
      if (!m) return;
      rememberConfId(m[1], e.id); out.push(m[1]);
      if (e.etag) _listedEtags[m[1]] = e.etag;
    });
    out.sort();
    if (Confirm()) Confirm().rememberKnown(out);
    return out;
  };
  async function resolveConfId(ym, create) {
    const cached = confIds()[ym];
    if (cached) return cached;
    { const hit = await findByName('books', confName(ym));
      if (hit) { rememberConfId(ym, hit.id); return hit.id; } }
    if (!create) return null;
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const seed = (Confirm() && Confirm().serialize(ym)) || JSON.stringify({ schemaVersion: 2, id: ym, cycle: ym, confirmations: {}, projects: {} });
    const up = await uploadNewFile(await folderFor('books'), confName(ym), seed);
    if (up.status === 409) {
      try { const j = await up.json(); const cid = j.context_info && j.context_info.conflicts && j.context_info.conflicts.id;
            if (cid) { rememberConfId(ym, cid); return cid; } } catch (e) {}
      throw new Error(confName(ym) + ' create conflict — reload to retry');
    }
    if (!up.ok) throw new Error('could not create ' + confName(ym) + ': HTTP ' + up.status);
    const j = await up.json(); const nid = j.entries && j.entries[0] && j.entries[0].id;
    if (!nid) throw new Error(confName(ym) + ' create returned no id');
    rememberConfId(ym, nid);
    try { if (j.entries[0].etag) _confEtags[ym] = j.entries[0].etag; } catch (e) {}
    return nid;
  }
  /** One month as Box holds it. null when it does not exist; 'unchanged'
      when the etag matches what this browser already merged (one small
      metadata call, no download). */
  async function pullConfCycle(ym, opts) {
    const id = await resolveConfId(ym, false);
    if (!id) return null;
    /* "Unchanged" only counts when this browser still HOLDS the book: the
       cache can be shed or cleared while the etag survives. */
    const C = Confirm();
    const held = !!(C && C.getCycle(ym)) && !(C.isShed && C.isShed(ym)) && !!_confEtags[ym];
    if (opts && opts.ifChanged && held && _listedEtags[ym] && _listedEtags[ym] === _confEtags[ym]) return 'unchanged';
    const meta = await boxFetch('/files/' + id + '?fields=etag');
    let tag = null;
    if (meta.ok) {
      const m = await meta.json(); tag = m.etag || null;
      if (opts && opts.ifChanged && held && tag && tag === _confEtags[ym]) return 'unchanged';
    }
    const res = await boxFetch('/files/' + id + '/content');
    if (res.status === 404) { forgetConfId(ym); delete _confEtags[ym]; delete _listedEtags[ym]; persistConfEtags(); return null; }
    if (!res.ok) throw new Error('confirmed-book pull failed for ' + ym + ': ' + res.status);
    const txt = await res.text();
    if (!txt || !txt.trim()) return null;
    try {
      const p = JSON.parse(txt);
      if (!(p && (p.id || p.cycle))) return null;
      /* Carried on the body: the caller persists it once the merge has landed. */
      try { Object.defineProperty(p, '__etag', { value: tag, enumerable: false }); } catch (e) {}
      return p;
    } catch (e) { return null; }
  }
  function confMerged(ym, remote) {
    const tag = remote && remote.__etag;
    if (tag) { _confEtags[ym] = tag; persistConfEtags(); }
  }
  async function uploadConfCycle(ym, depth) {
    const C = Confirm(); if (!C) return;
    // Not held here (a lost cache, a stamp for a book this browser never
    // loaded) or held without its rows (shed): take Box's copy first — the
    // pending stamps go back in as it is read — and never push a hollow book.
    if (!C.getCycle(ym) || (C.isShed && C.isShed(ym)) || !_confEtags[ym]) {
      const remote = await pullConfCycle(ym);
      if (remote) { C.hydrateCycle(ym, remote); confMerged(ym, remote); }
    }
    if (!C.getCycle(ym) || (C.isShed && C.isShed(ym))) { C.markCycleClean(ym); return; }
    const id = await resolveConfId(ym, true);
    const token = await ensureToken(); if (!token) throw new Error('not authenticated');
    const body = C.serialize(ym); if (!body) return;
    const res = await overwriteFile(id, confName(ym), body, _confEtags[ym]);
    if (res.status === 412) {
      if ((depth || 0) >= 4) throw new Error('confirmed-book push failed: repeated conflicts on ' + ym);
      await conflictPause(depth);
      const remote = await pullConfCycle(ym);
      if (remote) { C.hydrateCycle(ym, remote); confMerged(ym, remote); }
      return uploadConfCycle(ym, (depth || 0) + 1);
    }
    if (!res.ok) throw new Error('confirmed-book push failed for ' + ym + ': ' + res.status);
    try { const j = await res.json(); if (j.entries && j.entries[0] && j.entries[0].etag) { _confEtags[ym] = j.entries[0].etag; _listedEtags[ym] = j.entries[0].etag; persistConfEtags(); } } catch (e) {}
    C.markCycleClean(ym);
  }
  let _confTimer = null, _confPushing = null;
  async function confirmPushNow() {
    if (_confPushing) return _confPushing;
    const C = Confirm(); if (!C) return;
    const yms = C.dirtyCycles();
    if (!yms.length) return;
    emitSync('syncing', 'Saving the confirmed book…');
    _confPushing = (async () => {
      let failed = null;
      for (const ym of yms) {
        try { await uploadConfCycle(ym); }
        catch (e) { failed = e; console.warn('confirmed-book push failed (it stays queued)', ym, e); }
      }
      if (failed) { emitSync('error', 'Confirmation not saved to Box yet — retrying'); _confTimer = setTimeout(confirmPushNow, 5000 + Math.random() * 5000); }
      else emitSync('synced', '');
    })().finally(() => { _confPushing = null; });
    return _confPushing;
  }
  function scheduleConfirmPush() {
    clearTimeout(_confTimer);
    _confTimer = setTimeout(confirmPushNow, BOX_CONFIG.pushDebounceMs);
  }
  /** Push now and SAY whether it landed: { ok, pending: [book ids still queued] }. */
  Box.flushConfirm = async function () {
    clearTimeout(_confTimer);
    try { await confirmPushNow(); } catch (e) { /* reported through pending */ }
    const C = Confirm(); const pending = C ? C.dirtyCycles() : [];
    return { ok: !pending.length, pending };
  };
  Box.confirmPending = function () { const C = Confirm(); return C ? C.dirtyCycles() : []; };
  if (typeof window !== 'undefined') {
    // A confirmation still queued for Box is the one thing worth stopping a close for.
    window.addEventListener('beforeunload', (e) => {
      const C = Confirm(); if (!C || !C.dirtyCycles().length) return;
      clearTimeout(_confTimer); confirmPushNow().catch(() => {});
      e.preventDefault(); e.returnValue = '';
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { const C = Confirm(); if (C && C.dirtyCycles().length) { clearTimeout(_confTimer); confirmPushNow().catch(() => {}); } } });
  }
  /** Delete a book's file in Box. The store has already refused if anyone
      confirmed into it; here the file simply goes. */
  Box.deleteConfirmCycle = async function (ym) {
    const id = await resolveConfId(ym, false);
    if (!id) return false;
    const res = await boxFetch('/files/' + id, { method: 'DELETE' });
    if (!res.ok && res.status !== 404) throw new Error('could not delete ' + confName(ym) + ': HTTP ' + res.status);
    forgetConfId(ym); delete _confEtags[ym]; delete _listedEtags[ym]; persistConfEtags();
    return true;
  };
  /** Pull one month into the local store. Returns the merged cycle or null. */
  Box.pullConfirmCycle = async function (ym, opts) {
    const C = Confirm(); if (!C) return null;
    const remote = await pullConfCycle(ym, opts);
    if (remote && remote !== 'unchanged') { C.hydrateCycle(ym, remote); confMerged(ym, remote); }
    return C.getCycle(ym);
  };
  /** What every page needs: the list of months, then the open month(s) and
      the latest locked one, each skipped when its etag has not moved. */
  Box.syncConfirmed = async function (opts) {
    const C = Confirm(); if (!C) return [];
    C.attachRemote(scheduleConfirmPush);
    const yms = await Box.listConfirmCycles();
    // A book deleted in Box must leave every browser too, or its countdown
    // and its red nag outlive it. Never drops one this browser still owes.
    try { C.pruneMissing(yms); } catch (e) { /* the cache is what it is */ }
    const want = new Set();
    const cycles = yms.map(y => C.getCycle(y));
    yms.forEach((y, i) => { if (!cycles[i] || !cycles[i].lockedAt) want.add(y); });   // unknown or open → look
    const locked = yms.filter((y, i) => cycles[i] && cycles[i].lockedAt);
    if (locked.length) want.add(locked[locked.length - 1]);
    (opts && opts.also || []).forEach(y => want.add(y));
    for (const y of [...want].sort()) {
      try { await Box.pullConfirmCycle(y, { ifChanged: true }); }
      catch (e) { console.warn('confirmed-book pull failed', y, e); }
    }
    try { if (C.queueStamped) C.queueStamped(); } catch (e) {}     // a stamp Box has not been seen to hold → push
    try { Box.flushReceipts().catch(() => {}); } catch (e) {}      // receipts still in the outbox → Box
    if (C.dirtyCycles().length) scheduleConfirmPush();
    return yms;
  };

  /* ---- NOTIFICATIONS OUTBOX -----------------------------------------------
     The app cannot send email, and nobody wants a mail server for it. So it
     writes ONE SMALL JSON FILE PER MESSAGE into a "notifications" subfolder
     of the shared Box folder, and a Power Automate flow on a Savills account
     (Box trigger "When a file is created") reads each file and sends the
     email — see the Maintainers Runbook, "Email notifications". A second
     file, notify-status.json, always says where the open book stands, so a
     daily flow can send reminders without the app being open anywhere.

     Nothing waits on any of this. A message goes to a local outbox first and
     is uploaded in the background; if the upload fails it stays queued and
     goes on the next page load. The flow owns the files from there (it
     deletes each one after sending), so the folder never grows. ---- */
  const NOTIFY_FOLDER = 'notifications';
  const NOTIFY_FOLDER_KEY = 'ufc_notify_folder_id';
  const NOTIFY_OUTBOX_KEY = 'ufc_notify_outbox_v1';
  const NOTIFY_STATUS = 'notify-status.json';
  const NOTIFY_STATUS_KEY = 'ufc_notify_status_id';
  /* Copied on EVERY message the tool sends. Empty since Oct 2026 — each
     notice names its own cc (the book watchers on the Clockify emails). */
  const NOTIFY_ALWAYS_CC = [];
  Box.notifyAlwaysCc = () => NOTIFY_ALWAYS_CC.slice();
  let _notifyFolderId = null, _notifyFlushing = null;
  /* The outbox lives in memory for the life of the page and is mirrored to
     localStorage so it survives a reload; a full localStorage (the project
     book alone is over a megabyte) can no longer drop an email on the floor. */
  let _outboxMem = null;
  const readOutbox = () => {
    if (_outboxMem) return _outboxMem.slice();
    try { _outboxMem = JSON.parse(localStorage.getItem(NOTIFY_OUTBOX_KEY) || '[]') || []; } catch (e) { _outboxMem = []; }
    return _outboxMem.slice();
  };
  const writeOutbox = (q) => { _outboxMem = q.slice(-50); try { localStorage.setItem(NOTIFY_OUTBOX_KEY, JSON.stringify(_outboxMem)); } catch (e) {} };
  const dropFromOutbox = (id) => writeOutbox(readOutbox().filter(x => x.id !== id));
  Box.notifyOutbox = () => readOutbox();
  const cleanEmails = (v) => [].concat(v || []).map(s => String(s || '').trim().toLowerCase()).filter(s => /^[^\s@]+@[^\s@]+$/.test(s));
  /** A named subfolder of the shared folder — found, else created; the id
      is remembered per browser. The notifications folder and the
      invoice-requests folder both come through here. */
  const _subfolderIds = {};
  async function resolveSubfolderId(name, cacheKey) {
    if (_subfolderIds[name]) return _subfolderIds[name];
    try { const c = localStorage.getItem(cacheKey); if (c) return (_subfolderIds[name] = c); } catch (e) {}
    try {
      const items = await rootItems(true);
      const hit = items.find(e => e.type === 'folder' && String(e.name || '').toLowerCase() === name);
      if (hit) { _subfolderIds[name] = hit.id; try { localStorage.setItem(cacheKey, hit.id); } catch (e) {} return hit.id; }
    } catch (e) { /* fall through to create */ }
    const mk = await boxFetch('/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, parent: { id: BOX_CONFIG.folderId } }) });
    let id = null;
    if (mk.status === 409) { try { const j = await mk.json(); const c = j.context_info && j.context_info.conflicts; id = c && ((Array.isArray(c) ? c[0] : c) || {}).id; } catch (e) {} }
    else if (mk.ok) { try { const j = await mk.json(); id = j.id; } catch (e) {} }
    if (!id) throw new Error('could not create the ' + name + ' folder: HTTP ' + mk.status);
    _subfolderIds[name] = id; try { localStorage.setItem(cacheKey, id); } catch (e) {}
    return id;
  }
  async function resolveNotifyFolderId() { const id = await resolveSubfolderId(NOTIFY_FOLDER, NOTIFY_FOLDER_KEY); _notifyFolderId = id; return id; }
  /* INVOICE REQUESTS — Financial Tracking's "Submit ticks" writes one JSON
     file per submission into the invoice-requests subfolder:
     invoice-request-<YYYY-MM>-<stamp>.json, the shape UFC_Store.buildInvoiceRequest
     returns. Nothing reads it yet; the Dynamics 365 flow will. Written
     straight through (no outbox): the caller stamps the ticks submitted
     only once this resolves, so a failed upload leaves them unsubmitted. */
  const INVOICE_FOLDER = 'invoice-requests';
  const INVOICE_FOLDER_KEY = 'ufc_invoice_folder_id';
  Box.writeInvoiceRequest = async function (req) {
    if (!BOX_CONFIG.enabled) throw new Error('Box is off');
    if (!req || !req.id) throw new Error('nothing to submit');
    if (!getToken()) throw new Error('not signed in to Box');
    const folder = await resolveSubfolderId(INVOICE_FOLDER, INVOICE_FOLDER_KEY);
    const name = req.id + '.json';
    const res = await uploadNewFile(folder, name, JSON.stringify(req, null, 2));
    if (!(res.ok || res.status === 409)) throw new Error('Box refused the file: HTTP ' + res.status);
    return { name, folder: INVOICE_FOLDER, folderId: folder };
  };
  const stampName = (iso) => String(iso).replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '').replace('T', '-');
  /** Queue one message: { event, to: [emails], cc?: [emails], subject, html?, text?, data?, at? }.
      Returns the message id, or null when there is nobody to send it to. */
  Box.notify = function (msg) {
    if (!BOX_CONFIG.enabled || !msg || !msg.event) return null;
    const to = cleanEmails(msg.to); if (!to.length) return null;
    const cc = cleanEmails([].concat(msg.cc || [], NOTIFY_ALWAYS_CC)).filter((e, i, arr) => to.indexOf(e) < 0 && arr.indexOf(e) === i);
    const at = msg.at || new Date().toISOString();
    let from = { login: '', name: '' };
    try { const u = Store.getCurrentUser() || {}; from = { login: u.username || '', name: u.name || u.username || '' }; } catch (e) {}
    const item = {
      schemaVersion: 1, id: stampName(at) + '-' + String(msg.event).replace(/[^a-z0-9-]+/gi, '-') + '-' + Math.random().toString(36).slice(2, 6),
      event: msg.event, at, from,
      to: to.join(';'), toList: to, cc: cc.join(';'), ccList: cc,
      subject: String(msg.subject || ''), text: String(msg.text || ''), html: String(msg.html || msg.text || ''),
      // Outlook's shape, so the flow can hand the array straight to "Attachments": [{ Name, ContentBytes (base64), ContentType }]
      attachments: (Array.isArray(msg.attachments) ? msg.attachments : []).filter(a => a && a.Name && a.ContentBytes)
        .map(a => ({ Name: String(a.Name), ContentBytes: String(a.ContentBytes), ContentType: String(a.ContentType || 'application/octet-stream') })),
      data: msg.data || {}, app: location.origin,
    };
    const q = readOutbox(); q.push(item); writeOutbox(q);
    flushNotifyOutbox().catch(() => {});
    return item.id;
  };
  /* November 2026: locking a book queues one notice per carried leader in a
     single tick. The flush that the FIRST notice started had already taken
     its copy of the queue (one item); after uploading it, it wrote that copy
     back — and wiped the seven notices queued behind it. Only the first
     leader alphabetically (Benay) was emailed. So: the queue is re-read for
     every upload, an item is removed from the LIVE queue by id, a flush that
     was asked for while one was running runs again when it ends, and a
     failed item is left where it is instead of taking the rest down. */
  let _notifyAgain = false;
  async function flushNotifyOutbox() {
    if (_notifyFlushing) { _notifyAgain = true; return _notifyFlushing; }
    if (!getToken()) return;
    _notifyFlushing = (async () => {
      let folder = null;
      const tried = new Set();
      for (let pass = 0; pass < 60; pass++) {
        const next = readOutbox().find(x => !tried.has(x.id)); if (!next) return;
        tried.add(next.id);
        try {
          folder = folder || await resolveNotifyFolderId();
          const res = await uploadNewFile(folder, 'notify-' + next.id + '.json', JSON.stringify(next));
          if (res.ok || res.status === 409) dropFromOutbox(next.id);          // 409 = already there
          else if (res.status === 401 || res.status === 403) return;         // not signed in: everything waits for the next flush
        } catch (e) { return; }                                                // offline: same
      }
    })().finally(() => { _notifyFlushing = null; if (_notifyAgain) { _notifyAgain = false; flushNotifyOutbox().catch(() => {}); } });
    return _notifyFlushing;
  }
  /* Standing files the scheduled flows read — notify-status.json for the
     deadline reminders, notify-digest.json for the weekly completeness
     digest. Debounced, last writer wins, each remembered by file id. */
  const NOTIFY_FILES = { status: NOTIFY_STATUS, digest: 'notify-digest.json' };
  const _named = {};   // kind -> { pending, timer }
  function writeNotifyFile(kind, obj) {
    if (!BOX_CONFIG.enabled || !obj || !NOTIFY_FILES[kind]) return;
    const st = _named[kind] || (_named[kind] = { pending: null, timer: null });
    st.pending = Object.assign({ schemaVersion: 1 }, obj);
    try { localStorage.setItem(NOTIFY_STATUS_KEY + ':' + kind + ':pending', JSON.stringify(st.pending)); } catch (e) {}
    clearTimeout(st.timer); st.timer = setTimeout(() => { flushNotifyFile(kind).catch(() => {}); }, BOX_CONFIG.pushDebounceMs);
  }
  async function flushNotifyFile(kind) {
    const name = NOTIFY_FILES[kind]; if (!name) return;
    const st = _named[kind] || (_named[kind] = { pending: null, timer: null });
    let s = st.pending;
    if (!s) { try { s = JSON.parse(localStorage.getItem(NOTIFY_STATUS_KEY + ':' + kind + ':pending') || 'null'); } catch (e) { s = null; } }
    if (!s || !getToken()) return;
    const folder = await resolveNotifyFolderId();
    const idKey = kind === 'status' ? NOTIFY_STATUS_KEY : NOTIFY_STATUS_KEY + ':' + kind;
    let id = null; try { id = localStorage.getItem(idKey); } catch (e) {}
    const body = JSON.stringify(s);
    let res = null;
    if (id) { res = await overwriteFile(id, name, body); if (res.status === 404) id = null; }
    if (!id) {
      res = await uploadNewFile(folder, name, body);
      if (res.status === 409) {
        try { const j = await res.json(); const c = j.context_info && j.context_info.conflicts; const cid = c && ((Array.isArray(c) ? c[0] : c) || {}).id; if (cid) { id = cid; res = await overwriteFile(cid, name, body); } } catch (e) {}
      } else if (res.ok) { try { const j = await res.json(); id = j.entries && j.entries[0] && j.entries[0].id; } catch (e) {} }
    }
    if (res && res.ok) {
      if (id) { try { localStorage.setItem(idKey, id); } catch (e) {} }
      st.pending = null; try { localStorage.removeItem(NOTIFY_STATUS_KEY + ':' + kind + ':pending'); } catch (e) {}
    }
  }
  Box.writeNotifyStatus = (status) => writeNotifyFile('status', status);

  /* ===== Presence — who has a window open =====
     Nothing here holds a session: the app is static files and Box is the
     store. So each open tab says so itself — one small file per person in a
     `presence` subfolder, rewritten every few minutes while the tab is
     visible — and the Change Log lists everyone seen in the last few minutes.
     A closed tab simply stops writing. Admins see the list; the trail gets
     one "Opened" entry per page per browser session (boot.js). */
  const PRESENCE_FOLDER = 'presence', PRESENCE_FOLDER_KEY = 'ufc_presence_folder_id', PRESENCE_FILE_KEY = 'ufc_presence_file_id';
  const PRESENCE_EVERY_MS = 4 * 60 * 1000;
  let _presenceFolderId = null, _presenceLast = 0, _presenceSince = null, _presenceBusy = false, _presenceList = null, _presenceListAt = 0;
  async function resolvePresenceFolderId() {
    if (_presenceFolderId) return _presenceFolderId;
    try { const c = localStorage.getItem(PRESENCE_FOLDER_KEY); if (c) return (_presenceFolderId = c); } catch (e) {}
    try {
      const items = await rootItems(true);
      const hit = items.find(e => e.type === 'folder' && String(e.name || '').toLowerCase() === PRESENCE_FOLDER);
      if (hit) { _presenceFolderId = hit.id; try { localStorage.setItem(PRESENCE_FOLDER_KEY, hit.id); } catch (e) {} return hit.id; }
    } catch (e) {}
    const mk = await boxFetch('/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: PRESENCE_FOLDER, parent: { id: BOX_CONFIG.folderId } }) });
    let id = null;
    if (mk.status === 409) { try { const j = await mk.json(); const c = j.context_info && j.context_info.conflicts; id = c && ((Array.isArray(c) ? c[0] : c) || {}).id; } catch (e) {} }
    else if (mk.ok) { try { const j = await mk.json(); id = j.id; } catch (e) {} }
    if (!id) throw new Error('could not create the presence folder: HTTP ' + mk.status);
    _presenceFolderId = id; try { localStorage.setItem(PRESENCE_FOLDER_KEY, id); } catch (e) {}
    return id;
  }
  const presenceFileName = (login) => String(login || 'unknown').toLowerCase().replace(/[^a-z0-9@._-]+/g, '_') + '.json';
  /** Say "this person has <page> open". Debounced to one write per PRESENCE_EVERY_MS unless forced. */
  Box.heartbeat = async function (page, opts) {
    opts = opts || {};
    if (!BOX_CONFIG.enabled || !getToken() || _presenceBusy) return false;
    if (typeof document !== 'undefined' && document.hidden && !opts.force) return false;
    const now = Date.now();
    if (!opts.force && now - _presenceLast < PRESENCE_EVERY_MS) return false;
    let u = {}; try { u = Store.getCurrentUser() || {}; } catch (e) {}
    const login = String(u.username || '').toLowerCase(); if (!login) return false;
    _presenceBusy = true;
    try {
      _presenceSince = _presenceSince || new Date(now).toISOString();
      const body = JSON.stringify({ schemaVersion: 1, login, name: u.name || login, page: String(page || document.title || ''), at: new Date(now).toISOString(), since: _presenceSince, url: (typeof location !== 'undefined' ? location.pathname : '') });
      const folder = await resolvePresenceFolderId();
      const name = presenceFileName(login);
      let id = null; try { id = localStorage.getItem(PRESENCE_FILE_KEY); } catch (e) {}
      let res = null;
      if (id) { res = await overwriteFile(id, name, body); if (res.status === 404) id = null; }
      if (!id) {
        // another browser of theirs may already own the file — reuse it rather than fail on the name
        const items = await listFolder(folder); const hit = (items || []).find(e => e.type === 'file' && e.name === name);
        if (hit) { id = hit.id; res = await overwriteFile(id, name, body); }
        else { res = await uploadNewFile(folder, name, body); if (res.ok) { try { const j = await res.json(); id = j.entries && j.entries[0] && j.entries[0].id; } catch (e) {} } }
      }
      if (id) { try { localStorage.setItem(PRESENCE_FILE_KEY, id); } catch (e) {} }
      _presenceLast = now;
      return !!(res && res.ok);
    } catch (e) { return false; }
    finally { _presenceBusy = false; }
  };
  /** Everyone with a presence file: [{ login, name, page, at, since, minutesAgo }], newest first. Cached for a minute. */
  Box.listPresence = async function (opts) {
    opts = opts || {};
    if (!BOX_CONFIG.enabled || !getToken()) return [];
    if (_presenceList && !opts.fresh && Date.now() - _presenceListAt < 60000) return _presenceList;
    const folder = await resolvePresenceFolderId();
    const items = (await listFolder(folder) || []).filter(e => e.type === 'file' && /\.json$/i.test(e.name || ''));
    const out = [];
    await Promise.all(items.map(async (f) => {
      try { const r = await boxFetch('/files/' + f.id + '/content'); if (!r.ok) return; const j = await r.json(); if (j && j.login && j.at) out.push({ login: j.login, name: j.name || j.login, page: j.page || '', url: j.url || '', at: j.at, since: j.since || j.at, minutesAgo: Math.max(0, Math.round((Date.now() - new Date(j.at).getTime()) / 60000)) }); } catch (e) {}
    }));
    out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    _presenceList = out; _presenceListAt = Date.now();
    return out;
  };
  Box.PRESENCE_EVERY_MS = PRESENCE_EVERY_MS;

  /* ===== Confirmation receipts =====
     One tiny file per Confirm press, in a `confirmations` subfolder:
     confirm-<book>-<leader>-<time>.json. Written from a small outbox that
     retries on every page load until Box has taken it, so the record of
     the press does not depend on the megabyte book file, the trail, or the
     browser's cache surviving. The Tracker reads them as a second source. */
  const RECEIPT_FOLDER = 'confirmations', RECEIPT_FOLDER_KEY = 'ufc_receipt_folder_id', RECEIPT_OUTBOX_KEY = 'ufc_receipt_outbox_v1';
  let _receiptFolderId = null, _receiptFlushing = null; const _receiptLists = {};
  async function resolveReceiptFolderId() {
    if (_receiptFolderId) return _receiptFolderId;
    try { const c = localStorage.getItem(RECEIPT_FOLDER_KEY); if (c) return (_receiptFolderId = c); } catch (e) {}
    try {
      const items = await rootItems(true);
      const hit = items.find(e => e.type === 'folder' && String(e.name || '').toLowerCase() === RECEIPT_FOLDER);
      if (hit) { _receiptFolderId = hit.id; try { localStorage.setItem(RECEIPT_FOLDER_KEY, hit.id); } catch (e) {} return hit.id; }
    } catch (e) {}
    const mk = await boxFetch('/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: RECEIPT_FOLDER, parent: { id: BOX_CONFIG.folderId } }) });
    let id = null;
    if (mk.status === 409) { try { const j = await mk.json(); const c = j.context_info && j.context_info.conflicts; id = c && ((Array.isArray(c) ? c[0] : c) || {}).id; } catch (e) {} }
    else if (mk.ok) { try { const j = await mk.json(); id = j.id; } catch (e) {} }
    if (!id) throw new Error('could not create the confirmations folder: HTTP ' + mk.status);
    _receiptFolderId = id; try { localStorage.setItem(RECEIPT_FOLDER_KEY, id); } catch (e) {}
    return id;
  }
  const readReceiptOutbox = () => { try { return JSON.parse(localStorage.getItem(RECEIPT_OUTBOX_KEY) || '[]') || []; } catch (e) { return []; } };
  const writeReceiptOutbox = (q) => { try { localStorage.setItem(RECEIPT_OUTBOX_KEY, JSON.stringify(q.slice(-100))); } catch (e) {} };
  const receiptName = (r) => ('confirm-' + r.cycle + '-' + r.leaderId + '-' + String(r.at).replace(/[^0-9]/g, '').slice(0, 14) + '.json').replace(/[^a-z0-9.\-_]/gi, '_');
  Box.writeReceipt = function (r) {
    if (!BOX_CONFIG.enabled || !r || !r.cycle || !r.leaderId || !r.at) return;
    const item = Object.assign({ schemaVersion: 1, id: r.cycle + '|' + r.leaderId + '|' + r.at, app: (typeof location !== 'undefined' ? location.origin : '') }, r);
    const q = readReceiptOutbox(); if (!q.some(x => x.id === item.id)) q.push(item); writeReceiptOutbox(q);
    Box.flushReceipts().catch(() => {});
  };
  Box.flushReceipts = async function () {
    if (_receiptFlushing) return _receiptFlushing;
    _receiptFlushing = (async () => {
      let q = readReceiptOutbox(); if (!q.length || !getToken()) return;
      const folder = await resolveReceiptFolderId();
      for (const item of q.slice()) {
        try {
          const res = await uploadNewFile(folder, receiptName(item), JSON.stringify(item));
          if (res.ok || res.status === 409) { q = q.filter(x => x.id !== item.id); writeReceiptOutbox(q); delete _receiptLists[item.cycle]; }
        } catch (e) { /* stays queued; the next page load tries again */ }
      }
    })().finally(() => { _receiptFlushing = null; });
    return _receiptFlushing;
  };
  /** Every receipt Box holds for a book. Cached a minute. */
  Box.listReceipts = async function (bookId) {
    if (!BOX_CONFIG.enabled || !getToken()) return [];
    const hit = _receiptLists[bookId]; if (hit && Date.now() - hit.at < 60000) return hit.list;
    const folder = await resolveReceiptFolderId();
    const prefix = 'confirm-' + bookId + '-';
    const items = (await listFolder(folder) || []).filter(e => e.type === 'file' && String(e.name || '').startsWith(prefix));
    const out = [];
    await Promise.all(items.map(async (f) => { try { const r = await boxFetch('/files/' + f.id + '/content'); if (r.ok) { const j = await r.json(); if (j && j.cycle === bookId) out.push(j); } } catch (e) {} }));
    _receiptLists[bookId] = { at: Date.now(), list: out };
    return out;
  };
  Box.writeNotifyDigest = (digest) => writeNotifyFile('digest', digest);
  Box.flushNotify = async function () {
    Object.values(_named).forEach(st => clearTimeout(st.timer));
    await flushNotifyOutbox();
    for (const kind of Object.keys(NOTIFY_FILES)) { try { await flushNotifyFile(kind); } catch (e) { /* next load */ } }
  };

  /* ---- OPT-IN STORES ------------------------------------------------------
     studio.json and revenue.json used to be pulled by every page in the app,
     on every load. Exactly one page reads each: Executive Reporting reads the
     budget baselines, Revenue Reconciliation reads the actuals ledger. The
     other twenty pages fetched them, parsed them, and never looked at them —
     and boot re-polled studio.json every three minutes on all of them.

     So a page now DECLARES what it needs, before boot.js runs:

       <script>window.UFC_NEEDS = ['revenue'];</script>

     and boot waits for those and nothing else.

     AWAITED, NOT BACKGROUNDED, and that is the important part. These two
     stores are read-write: the page that reads them also saves to them. If
     the page rendered before the pull landed, a save could push a local-only
     copy over a teammate's — and with no etag held yet, `If-Match` would be
     omitted and the overwrite would be blind. Waiting keeps the semantics
     byte-for-byte identical to what boot did before; the only thing that
     changed is WHO pays for it.

     Idempotent: repeated calls share the first promise. ---- */
  const _ensured = {};
  const STORES = {
    studio: async () => {
      const remote = await pullStudio();
      // Merged, not taken wholesale: a scenario saved here that never reached Box stays.
      try { Store.hydrateStudioFromRemote(mergeStudioDb(remote, Store.readStudio())); } catch (e) { console.warn('studio hydrate failed', e); }
      Store.attachStudioRemote(scheduleStudioPush);
    },
    revenue: async () => {
      const remote = await pullRevenue();
      let owes = null;
      try {
        const merged = mergeRevenueDb(remote, Store.readRevenue());
        Store.hydrateRevenueFromRemote(merged);
        /* A ledger edit that never reached Box (the tab closed inside the
           push's debounce, a failed push) was folded back in here and then
           sat in this browser until the next edit happened to carry it.
           Send it now, the way boot does for the project book. */
        const body = (x) => JSON.stringify({ recon: x.recon, fin: x.fin });
        if (body(merged) !== body(mergeRevenueDb(remote, null))) owes = merged;
      } catch (e) { console.warn('revenue hydrate failed', e); }
      Store.attachRevenueRemote(scheduleRevenuePush);
      if (owes) scheduleRevenuePush(owes);
    },
    /* The audit trail. A page that only WRITES to it — every page that saves a
       project — declares nothing and pays nothing: the push path pulls the one
       month it is about to write, and only when there is something to write.
       Declaring 'activity' is for the page that READS the trail, and even then
       it takes only the current month; the Change Log asks for older months by
       name as you widen the window. */
    /* The monthly confirmed book. Declared by the page that confirms and by
       Executive Reporting, which reads a locked month by default. */
    confirmed: async () => { await Box.syncConfirmed(); },
    activity: async () => {
      Store.attachActivityRemote(scheduleActivityPush);
      Store.migrateActivityOutOfProjects();      // lift anything still in projects.json
      const month = Store.activityShardKey();
      try { const sh = await pullActShard(month); if (sh) Store.hydrateActivityShard(month, sh); }
      catch (e) { console.warn('activity pull failed — this page is on its local cache', e); }
    },
  };
  /** Load one opt-in store, once per page. */
  Box.ensureStore = function (name) {
    if (!STORES[name]) return Promise.reject(new Error('unknown store: ' + name));
    if (_ensured[name]) return _ensured[name];
    /* A failure must leave the page usable — the local cache is still there
       and the sync indicator carries the state — but it must NOT be cached as
       success, or a later retry would be swallowed. */
    return (_ensured[name] = STORES[name]().then(
      () => { Perf.phase(name + '.json'); return true; },
      (e) => { delete _ensured[name]; console.warn(name + ' pull failed — this page is on its local cache', e); return false; }
    ));
  };
  /** Load several, in parallel. Used by boot.js for window.UFC_NEEDS. */
  Box.ensureStores = function (names) {
    return Promise.all((names || []).map(n => Box.ensureStore(n).catch(() => false)));
  };
  /** True once a store has been asked for on this page — lets the live-refresh
      loop poll only what someone is actually looking at. */
  Box.storeLoaded = function (name) { return !!_ensured[name]; };

  // ---- Boot: auth → pull → identity → attach push ----
  /* The other half of the fast path. The page is already on screen from
     cache; this pulls the real thing and folds it in. Every page in the app
     already listens for ufc:remote-updated and redraws, so a figure that
     moved since the last visit corrects itself a second later without the
     user waiting for it up front.

     Failures here are deliberately quiet: the page is usable, the cache is
     what it is, and the sync indicator carries the state. */
  async function refreshInBackground(inflight) {
    const p = inflight || { projects: pullRemote(), rates: pullRates() };
    const [projectsR, ratesR] = await Promise.allSettled([p.projects, p.rates]);
    let changed = false;
    if (projectsR.status === 'fulfilled' && projectsR.value) {
      try {
        const { merged, ahead } = foldLocalIntoRemote(projectsR.value);
        Store.hydrateFromRemote(merged);
        if (ahead) schedulePush(merged);   // saves that never reached Box go now
        changed = true;
      } catch (e) { console.warn('background project merge failed', e); }
    }
    if (ratesR.status === 'fulfilled' && ratesR.value) {
      try { if (window.RATES_CATALOG && window.RATES_CATALOG.hydrate) window.RATES_CATALOG.hydrate(ratesR.value); }
      catch (e) { console.warn('background rates hydrate failed', e); }
    }
    weeklyBackup();
    emitSync(projectsR.status === 'fulfilled' ? 'synced' : 'error',
             projectsR.status === 'fulfilled' ? '' : 'Could not refresh from Box — showing the last copy');
    if (changed) {
      try { document.dispatchEvent(new CustomEvent('ufc:remote-updated', { detail: { projects: true, background: true } })); } catch (e) {}
    }
    runCleanupsSoon();
  }
  /* One-time data cleanups (store.js CLEANUPS) — after the real book has
     landed, in a leadership admin's browser, once for the whole team. */
  function runCleanupsSoon() {
    setTimeout(() => {
      try { const ran = Store.runDataCleanups && Store.runDataCleanups(); if (ran && ran.length) console.info('data cleanups ran', ran.map(r => r.key)); }
      catch (e) { console.warn('data cleanup failed', e); }
    }, 1500);
  }

  async function boot() {
    if (!BOX_CONFIG.enabled) { emitSync('local', ''); return { ok: true, backend: 'local' }; }
    Perf.phase('boot start');
    const tok = await ensureToken();
    Perf.phase('token');
    if (!tok) {
      emitSync('signedout', 'Not signed in');
      return BOX_CONFIG.testMode ? { ok: false, needsDevToken: true } : { ok: false, needsLogin: true };
    }
    /* ---------- PARALLEL FETCH ----------
       These five are independent of each other; only the order in which their
       results are APPLIED matters. Fetching them one after another meant every
       page load paid the sum of five round trips before rendering anything.
       Fetch together, apply in the old order.

       allSettled, not all: a failing studio or revenue pull must not take the
       whole boot down, exactly as the individual try/catches used to ensure. */

    /* ---------- FAST PATH: render from cache, refresh behind ----------
       Measurement says every Box content call costs ~800ms regardless of
       size, that the whole dataset is well under 100KB, and that
       parse/merge/hydrate is 0ms. So the entire wait is round trips — and
       waiting for them before showing anything is the actual slowness.

       IDENTITY IS STILL AWAITED. It decides what the access wall lets
       through, so rendering before it resolves could show one person the
       previous user's book on a shared machine. One ~200ms call is a price
       worth paying; the other ~800ms of waiting is not.

       After that: if this browser already holds a project cache AND a rate
       grid, hydrate from them, let the page render, and refresh from Box in
       the background — pages already listen for ufc:remote-updated and
       redraw when it lands. */
    /* Start every pull NOW, before awaiting identity. On the fast path these
       in-flight requests simply BECOME the background refresh — nothing is
       wasted and nothing is fetched twice. On a cold boot they overlap the
       identity call instead of queueing behind it. */
    const inflight = { projects: pullRemote(), rates: pullRates() };
    // Attach catch handlers now so a rejection can never surface as an
    // unhandled promise rejection while we are awaiting something else.
    Object.keys(inflight).forEach(k => { inflight[k].catch(() => {}); });

    /* Start any store this page declared IN PARALLEL with the two above,
       rather than after boot finishes. boot.js still awaits them before
       resolving ufcReady — but by then they have been in flight the whole
       time, so the page that needs one waits roughly as long as a page that
       needs none. Starting them afterwards, which is the obvious way to write
       this, made Revenue Reconciliation pay three round trips end to end. */
    try {
      const needs = window.UFC_NEEDS;
      if (Array.isArray(needs) && needs.length) Box.ensureStores(needs);
    } catch (e) { /* a page that declares nothing is the common case */ }

    /* Identity decides what the access wall lets through. If it cannot be
       confirmed, the store would fall back to the identity cached in
       localStorage — on a shared machine, the LAST person's — and render their
       book. One retry for a blip; after that, forget the cached identity and
       ask for sign-in rather than guess who this is. */
    let me = null;
    for (let attempt = 0; attempt < 2 && !me; attempt++) {
      try { me = await getIdentity(); }
      catch (e) {
        console.warn('identity failed', e);
        if (attempt === 0) await new Promise(r => setTimeout(r, 800));
      }
    }
    if (!me || !me.login) {
      try { Store.setRealIdentity(null); } catch (e) {}
      emitSync('signedout', 'Could not confirm who is signed in — sign in again');
      return BOX_CONFIG.testMode ? { ok: false, needsDevToken: true } : { ok: false, needsLogin: true };
    }
    Store.setRealIdentity({ username: me.login, name: me.name });
    Perf.phase('identity');
    // Anything the outbox still owes from an earlier page goes now, off the critical path.
    setTimeout(() => { Box.flushNotify().catch(() => {}); }, 3000);

    const cachedRates = readRatesCache();
    if (cachedRates && hasLocalBook()) {
      try {
        if (window.RATES_CATALOG && window.RATES_CATALOG.hydrate) window.RATES_CATALOG.hydrate(cachedRates);
        /* The store reads localStorage directly, so the project book is
           already live — there is nothing to hydrate for it here. */
        Store.attachRemote(schedulePush);
        Store.attachActivityRemote(scheduleActivityPush);   // see below — every page WRITES the trail
        Perf.phase('served from cache');
        Perf.finish();
        emitSync('syncing', 'Refreshing from Box…');
        refreshInBackground(inflight);               // deliberately not awaited
        return { ok: true, backend: 'box', fromCache: true };
      } catch (e) {
        console.warn('cache fast-path failed, falling back to a full boot', e);
      }
    }

    const [projectsR, ratesR] = await Promise.allSettled([inflight.projects, inflight.rates]);
    Perf.phase('all pulls settled (parallel)');


    // projects.json — null means the etag matched, so the local cache already
    // holds this exact content and there is nothing to merge.
    let bootOwes = null;
    try {
      if (projectsR.status === 'rejected') throw projectsR.reason;
      const { merged, ahead } = foldLocalIntoRemote(projectsR.value);
      Store.hydrateFromRemote(merged);
      if (ahead) bootOwes = merged;
      Perf.phase('projects.json merged + hydrated');
      emitSync('synced', '');
    } catch (e) {
      emitSync('error', 'Could not load from Box — showing local cache');
      console.error('Box pull failed — running on local cache', e);
    }

    /* Rates are REQUIRED — they are not in the shipped code — so a failure
       here is still fatal and still shows the rate-card gate. */
    if (ratesR.status === 'rejected') {
      console.error('Rate card load failed', ratesR.reason);
      return { ok: false, needsRates: true, error: (ratesR.reason && ratesR.reason.message) || String(ratesR.reason) };
    }
    try {
      if (window.RATES_CATALOG && window.RATES_CATALOG.hydrate) window.RATES_CATALOG.hydrate(ratesR.value);
      Perf.phase('rates.json');
    } catch (e) {
      console.error('Rate card hydrate failed', e);
      return { ok: false, needsRates: true, error: (e && e.message) || String(e) };
    }

    // Attach the push hook so future writes mirror to Box (AFTER hydrate, so
    // hydrating cannot echo straight back out as an upload).
    Store.attachRemote(schedulePush);
    if (bootOwes) schedulePush(bootOwes);   // this browser held saves Box never got
    /* And the trail's. EVERY page writes it — a save, a status change, a close
       decision — so every page must be able to push it, whether or not it ever
       reads it. Attaching costs nothing: the hook only fires when something is
       actually logged, and the upload pulls the one month it is writing. */
    Store.attachActivityRemote(scheduleActivityPush);
    weeklyBackup();   // fire and forget; failures never affect boot
    runCleanupsSoon();

    /* studio.json and revenue.json are NOT pulled here any more — see the
       opt-in stores above. Pages that read them declare window.UFC_NEEDS and
       boot.js awaits them; everyone else no longer pays for two files they
       never open. */
    Perf.phase('boot done');
    Perf.finish();
    return { ok: true, backend: 'box' };
  }

})();
