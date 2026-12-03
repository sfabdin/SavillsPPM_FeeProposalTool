/* ============================================================
   What /api/extract is allowed to send back to the browser.
   ------------------------------------------------------------
   The model reads a document somebody uploaded, and its answer is
   applied to a project record. So the answer is treated as untrusted:
   only the fields the page uses come through, each as the type the
   page expects, and anything else is dropped. A crafted PDF cannot
   push extra fields or odd types into a record this way.

   Underscore-prefixed, so Vercel does not expose it as an endpoint.
   ============================================================ */

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''));
const strOrNull = (v, max) => { const s = str(v, max); return s ? s : null; };
/* A number, or null. "$1,250,000" and "1250000" both count; "about a million" does not. */
const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.replace(/[$,\s]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
const list = (v, max) => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object' && !Array.isArray(x)).slice(0, max) : []);

export const LIMITS = { phases: 60, people: 300, name: 200, narrative: 4000 };

/** Returns the cleaned extraction, or throws when the answer is not an extraction at all. */
export function shapeExtraction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The extraction did not come back as an object.');
  const hasAny = ['project', 'phases', 'people', 'narrative'].some(k => raw[k] != null);
  if (!hasAny) throw new Error('The extraction came back without a project, phases, people or a narrative.');
  const p = (raw.project && typeof raw.project === 'object' && !Array.isArray(raw.project)) ? raw.project : {};
  return {
    narrative: str(raw.narrative, LIMITS.narrative),
    project: {
      name: str(p.name, LIMITS.name),
      client: str(p.client, LIMITS.name),
      startDate: strOrNull(p.startDate, 40),
      endDate: strOrNull(p.endDate, 40),
      totalFee: num(p.totalFee),
      oneTimeDiscount: num(p.oneTimeDiscount),
      billing: (p.billing === 'flat' || p.billing === 'phase') ? p.billing : null,
    },
    phases: list(raw.phases, LIMITS.phases).map(ph => ({
      name: str(ph.name, LIMITS.name),
      weeks: num(ph.weeks),
      startDate: strOrNull(ph.startDate, 40),
      endDate: strOrNull(ph.endDate, 40),
      fee: num(ph.fee),
    })),
    people: list(raw.people, LIMITS.people).map(x => ({
      name: str(x.name, LIMITS.name),
      staffTitle: str(x.staffTitle, LIMITS.name),
      projectRole: str(x.projectRole, LIMITS.name),
      team: str(x.team, LIMITS.name),
      allocation: num(x.allocation),
      rate: num(x.rate),
    })),
  };
}

/** Pull the JSON object out of the model's text. Throws a plain-language error if there is none. */
export function parseExtractionText(txt) {
  let s = String(txt || '').trim().replace(/^```(json)?/i, '').replace(/```$/, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('The model did not return JSON.');
  s = s.slice(a, b + 1);
  try { return JSON.parse(s); } catch (e) { throw new Error('The model returned JSON that does not parse.'); }
}

/** The user turn: page images, then the instructions, then the proposal's own
    text in a block of its own, fenced, so it reads as a document and not as
    more instructions. */
export function buildContent(instructions, text, images) {
  const content = [];
  if (Array.isArray(images)) {
    for (const img of images.slice(0, 16)) {
      const m = /^data:(image\/\w+);base64,(.+)$/.exec(img || '');
      if (m) content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
    }
  }
  content.push({ type: 'text', text: instructions });
  if (text) {
    const body = String(text).slice(0, 24000).replace(/<\/?proposal_text>/gi, '');
    content.push({ type: 'text', text: '<proposal_text>\n' + body + '\n</proposal_text>' });
  }
  return content;
}
