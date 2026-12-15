// The daily Clockify drop, against a fake Clockify: the shared builders in
// api/_clockify.js produce the CSVs the browser importer reads, and the
// scheduled handler refuses a call without the cron secret.
import { buildDrop, actualsCsv, latenessCsv, usersCsv, projectsCsv, normMonth } from '../api/_clockify.js';
import handler from '../api/clockify-daily.js';
import { normalizeOrg, fetchOrg } from '../api/_bamboo.js';

let checks = 0, fails = 0;
const ck = (name, ok, detail) => { checks++; if (!ok) { fails++; console.log('  FAIL ' + name + (detail ? '   [' + detail + ']' : '')); } else console.log('  ok   ' + name); };
const json = (o) => ({ ok: true, status: 200, json: async () => o, text: async () => JSON.stringify(o) });
const oid = (date) => Math.floor(date.getTime() / 1000).toString(16).padStart(8, '0') + '0000000000000000';
const fakeFetch = async (url, opts) => {
  const body = opts && opts.body ? JSON.parse(opts.body) : {};
  if (/\/users\?/.test(url)) return json([{ id: 'u1', name: 'Ada Lovelace', email: 'ada@savills.us', status: 'ACTIVE', customFields: [{ customFieldName: 'Title', value: 'Director' }] }]);
  if (/\/projects\?/.test(url)) return json([{ name: 'Acme — Lobby', clientName: 'Acme' }, { name: 'PPM', clientName: '' }]);
  if (/reports\/summary/.test(url) && body.summaryFilter.groups[1] === 'PROJECT') return json({ groupOne: [{ name: 'Ada Lovelace', children: [{ name: 'Acme — Lobby', clientName: 'Acme', children: [{ name: 'Sep 2026', duration: 36000 }, { name: '2026-10', duration: 7200 }] }] }] });
  if (/reports\/summary/.test(url)) return json({ groupOne: [{ name: 'Ada Lovelace', children: [{ name: '2026-10-07' }, { name: '2026-09-30' }] }] });
  if (/reports\/detailed/.test(url)) return json({ timeentries: [
    { _id: oid(new Date('2026-10-09T12:00:00Z')), userName: 'Ada Lovelace', timeInterval: { start: '2026-10-07T09:00:00Z', duration: 3600 } },     // 2 days late
    { _id: oid(new Date('2026-10-20T12:00:00Z')), userName: 'Ada Lovelace', timeInterval: { start: '2026-10-08T09:00:00Z', duration: 3600 } },     // 12 days late
  ] });
  return { ok: false, status: 404, text: async () => 'no route ' + url };
};

ck('normMonth reads every month label shape', normMonth('Sep 2026') === '2026-09' && normMonth('2026-10') === '2026-10' && normMonth('04/2026') === '2026-04');
const a = await actualsCsv({ key: 'k', ws: 'w', start: '2026-09-01', end: '2026-10-31', fetch: fakeFetch });
ck('actuals: one row per user × project × month with hours and the last worked day', a.rows === 2 && /Ada Lovelace,Acme — Lobby,Acme,10,2026-09-01,2026-10-07/.test(a.csv) && /,2,2026-10-01,2026-10-07/.test(a.csv), a.csv);
const l = await latenessCsv({ key: 'k', ws: 'w', start: '2026-10-01', end: '2026-10-31', fetch: fakeFetch });
ck('lateness: per person-month, average lag and the within-a-week share', /Ada Lovelace,2026-10,2,2,7.1,12,50,50,2026-10-08,2026-10-20/.test(l.csv), l.csv);
const u = await usersCsv({ key: 'k', ws: 'w', fetch: fakeFetch });
ck('users: the title custom field rides along', /Ada Lovelace,ada@savills.us,ACTIVE,Director/.test(u.csv), u.csv);
const p = await projectsCsv({ key: 'k', ws: 'w', fetch: fakeFetch });
ck('projects: name and client', /Acme — Lobby,Acme/.test(p.csv) && p.rows.length === 2);
const drop = await buildDrop({ key: 'k', ws: 'w', fetch: fakeFetch, now: new Date('2026-10-28T10:00:00Z') });
ck('drop: 13 months of actuals ending this month, 6 of lateness ending today', drop.actuals.start === '2025-10-01' && drop.actuals.end === '2026-10-31' && drop.lateness.start === '2026-05-01' && drop.lateness.end === '2026-10-28', JSON.stringify([drop.actuals, drop.lateness].map(x => [x.start, x.end])));
ck('drop: stamped, with every part and its timing', drop.pulledAt === '2026-10-28T10:00:00.000Z' && drop.users.count === 1 && drop.projects.count === 2 && ['actuals', 'users', 'projects', 'lateness'].every(k => k in drop.timing));
const lateFail = await buildDrop({ key: 'k', ws: 'w', now: new Date('2026-10-28T10:00:00Z'), fetch: async (url, o) => /detailed/.test(url) ? { ok: false, status: 500, text: async () => 'boom' } : fakeFetch(url, o) });
ck('a lateness failure does not sink the drop', lateFail.actuals.rows === 2 && /clockify 500/.test(lateFail.lateness.error || ''), JSON.stringify(lateFail.lateness));
// December 2026: the serial lateness walk took the whole pull past Vercel's 60 s.
{
  const full = Array.from({ length: 1000 }, () => ({ _id: oid(new Date('2026-10-09T12:00:00Z')), userName: 'Ada Lovelace', timeInterval: { start: '2026-10-07T09:00:00Z', duration: 360 } }));
  let inFlight = 0, peak = 0, asked = [];
  const paged = async (url, o) => { if (!/detailed/.test(url)) return fakeFetch(url, o); const pg = JSON.parse(o.body).detailedFilter.page; asked.push(pg); inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 20)); inFlight--; return json({ timeentries: pg <= 5 ? full : pg === 6 ? full.slice(0, 10) : [] }); };
  const lp = await latenessCsv({ key: 'k', ws: 'w', start: '2026-10-01', end: '2026-10-31', fetch: paged });
  ck('lateness: pages fetched several at a time, counted once, nothing after the last page', peak > 1 && /Ada Lovelace,2026-10,5010,/.test(lp.csv), 'peak ' + peak + ' · ' + lp.csv.split('\n')[1]);
  let threw = '';
  try { await latenessCsv({ key: 'k', ws: 'w', start: '2026-10-01', end: '2026-10-31', fetch: paged, deadline: Date.now() - 1 }); } catch (e) { threw = e.message; }
  ck('lateness: past its deadline it throws instead of returning part of the entries', /ran out of time/.test(threw), threw);
  const slow = async (url, o) => /detailed/.test(url) ? (await new Promise(r => setTimeout(r, 30)), json({ timeentries: full })) : fakeFetch(url, o);
  const d2 = await buildDrop({ key: 'k', ws: 'w', fetch: slow, now: new Date('2026-10-28T10:00:00Z'), budgetMs: 50 });
  ck('drop: a lateness walk that runs out of budget leaves the hours intact', d2.actuals.rows === 2 && d2.users.count === 1 && /ran out of time/.test(d2.lateness.error || ''), JSON.stringify(d2.lateness).slice(0, 120));
}
// the handler's gate
const res = () => { const r = { code: 0, body: null, headers: {} }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; r.setHeader = () => {}; return r; };
process.env.CRON_SECRET = 's3cret';
// the status mode: booleans only, no secret needed, never a value
{ const r = res(); const keep = process.env.CRON_SECRET; delete process.env.CRON_SECRET; delete process.env.CLOCKIFY_API_KEY; await handler({ query: { status: '1' }, headers: {} }, r);
  ck('?status=1 answers without the secret and names what is missing', r.code === 200 && r.body.ready === false && r.body.missing.some(m => /CLOCKIFY_API_KEY/.test(m)) && r.body.missing.some(m => /CRON_SECRET/.test(m)), JSON.stringify(r.body));
  ck('?status=1 never carries a value', !/s3cret|k3y/.test(JSON.stringify(r.body))); process.env.CRON_SECRET = keep; }
let r1 = res(); await handler({ headers: {} }, r1); ck('no secret → 401', r1.code === 401);
let r2 = res(); await handler({ headers: { authorization: 'Bearer wrong' } }, r2); ck('wrong secret → 401', r2.code === 401);
delete process.env.CLOCKIFY_API_KEY; let r3 = res(); await handler({ headers: { authorization: 'Bearer s3cret' } }, r3); ck('right secret, Clockify not configured → 501 with the fix', r3.code === 501 && /CLOCKIFY_API_KEY/.test(r3.body.detail));
process.env.CLOCKIFY_API_KEY = 'k'; process.env.CLOCKIFY_WORKSPACE_ID = 'w'; delete process.env.BOX_CCG_CLIENT_ID;
let r4 = res(); await handler({ headers: { authorization: 'Bearer s3cret' } }, r4); ck('Box server auth not configured → 501 naming the three variables', r4.code === 501 && /BOX_CCG_CLIENT_ID/.test(r4.body.detail), JSON.stringify(r4.body));
// the first-open pull (?pull=1): a signed-in collaborator, no cron secret, no Box server app
{ const r = res(); await handler({ query: { pull: '1' }, headers: {} }, r); ck('?pull=1 without a Box session → 401', r.code === 401, JSON.stringify(r.body)); }
{ const realFetch = globalThis.fetch; delete process.env.BOX_CCG_CLIENT_ID;
  globalThis.fetch = async (url, o) => /users\/me/.test(url) ? json({ login: 'Ada@Savills.us' }) : /api\.box\.com\/2\.0\/folders\//.test(url) ? json({ id: 'f' }) : fakeFetch(url, o);
  try {
    const r = res(); await handler({ query: { pull: '1' }, headers: { authorization: 'Bearer user-session' } }, r);
    ck('?pull=1 as a collaborator returns the drop, stamped first-open and by whom', r.code === 200 && r.body.drop && r.body.drop.source === 'first-open' && r.body.drop.pulledBy === 'ada@savills.us' && r.body.drop.actuals.rows === 2, JSON.stringify(r.body && r.body.error));
    ck('?pull=1 without the Box app leaves the write to the browser', r.body && r.body.box === null);
    globalThis.fetch = async (url, o) => /users\/me/.test(url) ? json({ login: 'someone@gmail.com' }) : fakeFetch(url, o);
    const r2 = res(); await handler({ query: { pull: '1' }, headers: { authorization: 'Bearer outsider' } }, r2);
    ck('?pull=1 refuses a non-Savills account', r2.code === 403, JSON.stringify(r2.body));
  } finally { globalThis.fetch = realFetch; } }
// BambooHR: a saved report with names only (the "BW" report) still makes a tree.
{ const bw = { fields: [{ id: 'firstName', name: 'First Name' }, { id: 'lastName', name: 'Last Name' }, { id: '4047', name: 'Reports To' }], employees: [
    { id: '1', firstName: 'Majd', lastName: 'Khoury', 4047: '' }, { id: '2', firstName: 'Jane', lastName: 'Tester', 4047: 'Khoury, Majd' },
    { id: '3', firstName: 'Lee', lastName: 'Park', 4047: 'Jane Tester' }, { id: '4', firstName: 'Sam', lastName: 'Ng', 4047: 'Nobody There' }] };
  const o = normalizeOrg(bw); const by = Object.fromEntries(o.people.map(p => [p.name, p]));
  ck('names-only report: everyone kept, keyed by name', o.count === 4 && by['Majd Khoury'].email === 'name:majd khoury', JSON.stringify(o.people.map(p => p.email)));
  ck('"Reports to" by name, either order', by['Jane Tester'].supervisorEmail === 'name:majd khoury' && by['Lee Park'].supervisorEmail === 'name:jane tester');
  ck('a manager name that matches nobody is reported, not guessed', by['Sam Ng'].supervisorEmail === '' && o.unresolvedSupervisors.join() === 'Nobody There');
  const pref = normalizeOrg({ employees: [{ id: '1', firstName: 'Majd', preferredName: 'Jay', lastName: 'Khoury', workEmail: 'JKhoury@savills.us' }, { id: '2', firstName: 'Ann', lastName: 'Lo', supervisor: 'Majd Khoury' }] });
  ck('preferred name shown, legal name kept, manager found by legal name', pref.people[0].name === 'Jay Khoury' && pref.people[0].legalName === 'Majd Khoury' && pref.people[1].supervisorEmail === 'jkhoury@savills.us');
  const realFetch = globalThis.fetch; let hits = [];
  const cr = { data: bw.employees.map(e => ({ lastFirst: e.lastName + ', ' + e.firstName, firstName: e.firstName, lastName: e.lastName, reportsTo: e[4047] })), fields: [{ name: 'firstName', label: 'First Name' }, { name: 'lastName', label: 'Last Name' }, { name: 'reportsTo', label: 'Reporting to' }, { name: 'lastFirst', label: 'Last name, First name' }], pagination: { total_records: 4, current_page: 1, total_pages: 1, next_page: null } };
  globalThis.fetch = async (url) => { hits.push(url); return json(cr); };
  try { const d = await fetchOrg({ subdomain: 'https://acme.bamboohr.com/home', key: 'k', reportId: '302' });
    ck('BAMBOO_REPORT_ID runs the saved report through the Custom Reports API', hits[0] === 'https://acme.bamboohr.com/api/v1/custom-reports/302?page=1&page_size=1000' && hits.length === 1 && d.count === 4 && d.api === 'custom-reports', hits.join(' '));
    ck('its rows and labels make the same tree', d.people.find(p => p.name === 'Jane Tester').supervisorEmail === 'name:majd khoury');
    hits = []; globalThis.fetch = async (url) => { hits.push(url); return /custom-reports/.test(url) ? { ok: false, status: 404, headers: new Headers(), text: async () => '' } : json(bw); };
    const d2 = await fetchOrg({ subdomain: 'acme', key: 'k', reportId: '302' });
    ck('the old company-report call is the fallback', hits[1] === 'https://api.bamboohr.com/api/gateway.php/acme/v1/reports/302?format=JSON&onlyCurrent=true' && d2.count === 4 && d2.api === 'reports', hits.join(' '));
    globalThis.fetch = async () => ({ ok: false, status: 403, headers: new Headers({ 'X-BambooHR-Error-Message': 'Insufficient permissions' }), text: async () => '' });
    let e403 = null; try { await fetchOrg({ subdomain: 'acme', key: 'k', reportId: '302' }); } catch (e) { e403 = e; }
    ck('a 403 on both calls says what it means, names both, and passes on BambooHR\'s reason', e403 && e403.status === 403 && /custom report 302: the key works/.test(e403.detail) && /then company report 302/.test(e403.detail) && /Insufficient permissions/.test(e403.detail), e403 && e403.detail);
    let bad = null; try { await fetchOrg({ subdomain: 'acme', key: 'k', reportId: '12/../x' }); } catch (e) { bad = e; } ck('a report id that is not a number is refused', !!bad);
  } finally { globalThis.fetch = realFetch; } }
console.log(`\n${checks - fails}/${checks} daily-pull checks passed`);
process.exit(fails ? 1 : 0);
