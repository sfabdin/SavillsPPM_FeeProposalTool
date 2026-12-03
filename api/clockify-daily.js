/* ============================================================
   VERCEL SCHEDULED FUNCTION · the daily Clockify drop
   ------------------------------------------------------------
   Path:  /api/clockify-daily   (run by the schedule in vercel.json;
          callable by hand with the same secret for a first run)

   WHAT IT DOES
     Pulls from Clockify everything the Staffing, Bandwidth & Clockify page
     imports — hours by user × project × month for the last 13 months, the
     entry-lateness stats for the last 6, the user list with titles, the
     project list — and writes ONE file, clockify-latest.json, into the
     shared Box folder (Main Source). It never touches staff.json: the first
     browser that opens the staffing page after a newer drop commits it
     through the same code the Import button runs, and records which drop
     it took, so nobody clicks anything and nothing is imported twice.

   SETUP (Vercel project → Settings → Environment Variables)
     CLOCKIFY_API_KEY, CLOCKIFY_WORKSPACE_ID   (already there for the proxy)
     BOX_CCG_CLIENT_ID, BOX_CCG_CLIENT_SECRET  the Box Platform App with
                                               server authentication (Client
                                               Credentials Grant), authorised
                                               by a Box admin, its service
                                               account an Editor on the folder
     BOX_ENTERPRISE_ID                         from the app's General Settings
     CRON_SECRET                               any long random string; Vercel
                                               sends it on scheduled runs, and a
                                               manual run must carry it as
                                               Authorization: Bearer <secret>
     BOX_FOLDER_ID (optional)                  the shared folder; defaults to
                                               the app's folder id

   WITHOUT THE BOX APP (?pull=1, Dec 2026)
     When the CCG app is not authorised, the staffing page does the same job
     on the first open of the day: it calls /api/clockify-daily?pull=1 with
     the viewer's Box session (a signed-in collaborator, like /api/clockify),
     gets the drop back as JSON, and writes clockify-latest.json to Box with
     that session (Box.writeClockifyDrop). Needs only the Clockify pair.
   ============================================================ */
import { buildDrop, ClockifyError } from './_clockify.js';
import { boxToken, writeDrop, cronAuthorized, jobStatus, serverAuthConfigured } from './_boxserver.js';
import { requireCollaborator } from './_auth.js';

export const config = { maxDuration: 60 };

const DROP_NAME = 'clockify-latest.json';

export default async function handler(req, res) {
  if (jobStatus(req, res, { clockify: !!(process.env.CLOCKIFY_API_KEY && process.env.CLOCKIFY_WORKSPACE_ID), __names: { clockify: 'CLOCKIFY_API_KEY / CLOCKIFY_WORKSPACE_ID' } })) return;
  if (req.query && 'pull' in req.query) return firstOpenPull(req, res);
  if (!cronAuthorized(req, res)) return;
  const key = process.env.CLOCKIFY_API_KEY, ws = process.env.CLOCKIFY_WORKSPACE_ID;
  if (!key || !ws) { res.status(501).json({ error: 'not configured', detail: 'Set CLOCKIFY_API_KEY and CLOCKIFY_WORKSPACE_ID.' }); return; }
  try {
    const tok = await boxToken();                       // fail fast on the Box side before spending a minute in Clockify
    const drop = await buildDrop({ key, ws });
    const out = await writeDrop(tok, DROP_NAME, drop);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, pulledAt: drop.pulledAt, elapsedMs: drop.elapsedMs, timing: drop.timing, actuals: { start: drop.actuals.start, end: drop.actuals.end, rows: drop.actuals.rows },
      lateness: drop.lateness.error ? { error: drop.lateness.error } : { start: drop.lateness.start, end: drop.lateness.end, rows: drop.lateness.rows },
      users: drop.users.count, projects: drop.projects.count, box: out });
  } catch (e) {
    const code = e instanceof ClockifyError ? 502 : (e && e.code) || 500;
    res.status(code).json({ error: e instanceof ClockifyError ? 'clockify ' + e.status : 'daily pull failed', detail: String((e && (e.detail || e.message)) || e).slice(0, 400) });
  }
}

/** The first-open pull: a signed-in collaborator asks, the drop comes back as
    JSON, and the browser writes it to Box with its own session. When the
    server-side Box app happens to be configured it writes it here instead. */
async function firstOpenPull(req, res) {
  const login = await requireCollaborator(req, res, { limit: 4 });
  if (!login) return;
  const key = process.env.CLOCKIFY_API_KEY, ws = process.env.CLOCKIFY_WORKSPACE_ID;
  if (!key || !ws) { res.status(501).json({ error: 'not configured', detail: 'Set CLOCKIFY_API_KEY and CLOCKIFY_WORKSPACE_ID.' }); return; }
  try {
    const drop = await buildDrop({ key, ws });
    drop.pulledBy = login; drop.source = 'first-open';
    let box = null;
    if (serverAuthConfigured()) { try { box = await writeDrop(await boxToken(), DROP_NAME, drop); } catch (e) { box = { error: String(e && e.message || e).slice(0, 200) }; } }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ok: true, drop, box });
  } catch (e) {
    const code = e instanceof ClockifyError ? 502 : (e && e.code) || 500;
    res.status(code).json({ error: e instanceof ClockifyError ? 'clockify ' + e.status : 'pull failed', detail: String((e && (e.detail || e.message)) || e).slice(0, 400) });
  }
}
