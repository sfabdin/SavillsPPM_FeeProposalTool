/* ============================================================
   BOX SYNC CHECK — the REAL box-adapter.js in Chromium against a
   faked Box network. The page smoke stubs the adapter out, so
   without this nothing in CI ever runs sign-in, boot or sync in a
   browser. Four scenarios, each a way a save or an identity was
   lost before December 2026:

     A  a save made before the background pull lands must pull,
        merge, then upload WITH If-Match — never a blind overwrite
     B  identity cannot be confirmed → the sign-in gate, and the
        previous person's cached identity is forgotten
     C  a token Box revoked early (401) is refreshed and retried
     D  callers that ask for the folder listing at the same moment
        share one Box call, and a failed call is never kept

     node scripts/check-box.mjs        (from the repo root)
   ============================================================ */
import { chromium } from 'playwright';
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const root = process.cwd();
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const srv = http.createServer((q, r) => {
  const u = decodeURIComponent(q.url.split('?')[0]); const f = path.join(root, u);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { r.writeHead(404); return r.end('nf'); }
  r.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); r.end(fs.readFileSync(f));
});
await new Promise(r => srv.listen(0, r)); const port = srv.address().port;
const browser = await chromium.launch();

// Synthetic rate grid and records — nothing confidential.
const rates = { baseYear: 2024, grid: [{ id: 'pm', name: 'Project Manager', group: 'core', rack: 200, floor: { high: 100, mid: 100, low: 100 }, targetDisc: 0 }] };
const rec = (id, name, upd) => ({ id, createdAt: '2026-01-05T00:00:00Z', updatedAt: upd, project: { name, client: 'Acme', status: 'active', rating: 1, lead: 'Andrew Peters' },
  timeline: { startMonth: 1, startYear: 2026, endMonth: 6, endYear: 2026 }, phases: [{ id: 'p1', name: 'Delivery', length: 6 }], groups: [{ id: 'core', name: 'Core' }],
  roles: [{ id: 'r1', titleId: 'pm', tierId: 'mid', rateSource: 'grid', groupId: 'core', fte: { p1: 100 }, fteMonthly: {} }], assumptions: { hrsPerMo: 160, discount: 5, feeShare: { enabled: false } } });
const remoteBook = { schemaVersion: 2, projects: { bc_team: rec('bc_team', 'Teammate project (Box only)', '2026-11-30T00:00:00Z') }, activity: [] };
const localBook = { schemaVersion: 2, projects: { bc_mine: rec('bc_mine', 'My project', '2026-11-29T00:00:00Z') }, activity: [] };
const CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'etag', 'content-type': 'application/json' };

let checks = 0, fails = 0;
const ck = (name, ok, detail) => { checks++; if (!ok) { fails++; console.log('  FAIL ' + name + (detail ? '   [' + detail + ']' : '')); } else console.log('  ok   ' + name); };

async function scenario({ identity, pullDelay = 0, folder = null, act }) {
  const page = await browser.newPage(); const log = []; const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.addInitScript(({ localBook, rates }) => {
    if (sessionStorage.getItem('bc_init')) return; sessionStorage.setItem('bc_init', '1');
    localStorage.setItem('ufc_box_token_v1', JSON.stringify({ access_token: 'tok-old', exp: Date.now() + 3600e3, refresh_token: 'rt-1' }));
    localStorage.setItem('ufc_real_identity_v1', JSON.stringify({ username: 'previous.person@savills.us', name: 'Previous Person' }));
    localStorage.setItem('savills-ppm-fee-db:v1', JSON.stringify(localBook));
    localStorage.setItem('savills-ppm-rates-cache:v1', JSON.stringify(rates));
  }, { localBook, rates });
  await page.route('**/api/box-token', async r => { log.push({ kind: 'refresh' }); await r.fulfill({ json: { access_token: 'tok-new', expires_in: 3600, refresh_token: 'rt-2' } }); });
  await page.route(/https:\/\/(api|upload)\.box\.com\/.*/, async r => {
    const u = r.request().url(), h = r.request().headers();
    const isUpload = u.includes('upload.box.com'), isBook = u.includes('/files/2265137344562/content');
    log.push({ kind: isUpload ? 'upload' : 'get', book: isBook, ifMatch: h['if-match'] || null, auth: (h.authorization || '').slice(7), url: u });
    if (u.includes('/users/me')) return identity(r, h);
    if (isUpload) return r.fulfill({ headers: CORS, body: JSON.stringify({ entries: [{ id: '1', etag: 'e2' }] }) });
    if (isBook) { if (pullDelay) await new Promise(x => setTimeout(x, pullDelay)); return r.fulfill({ headers: { ...CORS, etag: '"e1"' }, body: JSON.stringify(remoteBook) }); }
    if (u.includes('/files/2269177726984/content')) return r.fulfill({ headers: CORS, body: JSON.stringify(rates) });
    if (folder && /\/folders\/\d+\/items/.test(u)) { const done = await folder(r); if (done) return; }
    return r.fulfill({ headers: CORS, body: JSON.stringify({ entries: [], total_count: 0 }) });
  });
  await page.goto(`http://localhost:${port}/Projects%20Index.html`);
  await page.waitForTimeout(1500);
  const out = await act(page, log);
  await page.close();
  return { out, log, errs };
}
const me = (r) => r.fulfill({ headers: CORS, body: JSON.stringify({ login: 'sabdin@savills.us', name: 'Test Admin' }) });

console.log('A · a save before the background pull lands');
{
  const { out, log, errs } = await scenario({ identity: me, pullDelay: 4000, act: async (page) => {
    await page.evaluate(() => { const S = window.UFC_Store; const p = S.getProject('bc_mine'); p.project.name = 'My project (edited)'; S.saveProject(p, { force: true }); });
    await page.waitForTimeout(9000);
    return page.evaluate(() => ({ sync: window.UFC_Box.syncState.state, book: window.UFC_Store.listProjects().map(p => p.project.name).sort().join(' | ') }));
  } });
  const bookUploads = log.filter(l => l.kind === 'upload' && l.book);
  ck('the book was uploaded', bookUploads.length >= 1, 'uploads: ' + bookUploads.length);
  ck('never without If-Match', bookUploads.every(l => !!l.ifMatch), bookUploads.map(l => l.ifMatch).join(','));
  ck('the teammate\'s project survived and the edit landed', out.book === 'My project (edited) | Teammate project (Box only)', out.book);
  ck('the pill ends on synced', out.sync === 'synced', out.sync);
  ck('no page errors', !errs.length, errs.join(' | '));
}
console.log('B · identity cannot be confirmed');
{
  const { out, log } = await scenario({ identity: (r) => r.fulfill({ status: 500, headers: CORS, body: 'boom' }), act: async (page) => {
    await page.waitForTimeout(1500);
    return page.evaluate(() => ({ cached: localStorage.getItem('ufc_real_identity_v1'), gate: /sign in to continue/i.test(document.body.innerText), sync: window.UFC_Box.syncState.state }));
  } });
  ck('identity was tried twice', log.filter(l => /users\/me/.test(l.url)).length === 2);
  ck('the previous person\'s cached identity is cleared', out.cached === null, String(out.cached));
  ck('the sign-in gate shows', out.gate === true);
  ck('the pill says signed out', out.sync === 'signedout', out.sync);
  ck('nothing was uploaded', !log.some(l => l.kind === 'upload'));
}
console.log('C · a token revoked early (401)');
{
  const { out, log } = await scenario({ identity: (r, h) => h.authorization === 'Bearer tok-old' ? r.fulfill({ status: 401, headers: CORS, body: '' }) : me(r), act: async (page) => {
    await page.waitForTimeout(1500);
    return page.evaluate(() => ({ who: (JSON.parse(localStorage.getItem('ufc_real_identity_v1') || 'null') || {}).username, token: (JSON.parse(localStorage.getItem('ufc_box_token_v1') || 'null') || {}).access_token }));
  } });
  ck('the token was refreshed once', log.filter(l => l.kind === 'refresh').length === 1, String(log.filter(l => l.kind === 'refresh').length));
  ck('identity was retried with the new token', log.some(l => /users\/me/.test(l.url) && l.auth === 'tok-new'));
  ck('the signed-in person is the real one', out.who === 'sabdin@savills.us', String(out.who));
  ck('the new token is kept', out.token === 'tok-new', String(out.token));
}
console.log('D · the shared folder listing');
{
  const mode = { fail: false };
  const { out, log } = await scenario({ identity: me,
    folder: async (r) => { await new Promise(x => setTimeout(x, 300)); if (mode.fail) { await r.fulfill({ status: 500, headers: CORS, body: 'boom' }); return true; } return false; },
    act: async (page, log) => {
      const lists = () => log.filter(l => /\/folders\/\d+\/items/.test(l.url)).length;
      // the page lists folders on its own for a few seconds after load; wait until it has gone quiet
      const quiet = async () => { for (let i = 0, last = -1; i < 20 && last !== lists(); i++) { last = lists(); await page.waitForTimeout(1200); } };
      const T = () => page.evaluate(() => window.UFC_Box._test.forgetRoot());
      await quiet(); await T(); let n = lists();
      const same = await page.evaluate(async () => { const t = window.UFC_Box._test; const [a, b, c] = await Promise.all([t.rootItems(), t.rootItems(), t.rootItems()]); return a === b && b === c; });
      const together = lists() - n;
      await T(); n = lists();
      await page.evaluate(async () => { const t = window.UFC_Box._test; await Promise.all([t.rootItems(), t.rootItems(true)]); });
      const withFresh = lists() - n;
      await T(); n = lists(); mode.fail = true;
      const failed = await page.evaluate(async () => { const t = window.UFC_Box._test; const r = await Promise.allSettled([t.rootItems(), t.rootItems()]); return r.every(x => x.status === 'rejected'); });
      const failCalls = lists() - n; mode.fail = false; n = lists();
      const recovered = await page.evaluate(async () => { try { return Array.isArray(await window.UFC_Box._test.rootItems()); } catch (e) { return false; } });
      return { same, together, withFresh, failed, failCalls, recovered, after: lists() - n };
    } });
  ck('three callers at once share one Box call', out.together === 1 && out.same, 'calls ' + out.together);
  ck('a caller that wants a fresh listing gets its own', out.withFresh === 2, 'calls ' + out.withFresh);
  ck('a failed listing fails for everyone waiting on it', out.failed && out.failCalls === 1, 'calls ' + out.failCalls);
  ck('a failed listing is not kept: the next caller asks Box again and succeeds', out.recovered && out.after === 1, 'calls ' + out.after);
}
await browser.close(); srv.close();
console.log(`\n${checks - fails}/${checks} Box sync checks passed`);
process.exit(fails ? 1 : 0);
