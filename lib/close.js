// Close CRM: applicants go into Close as a lead with an opportunity in the sales pipeline,
// and the opportunity moves through the pipeline automatically.
//   phone or email given, form not finished  -> PARTIAL APPLICATION
//   full application submitted               -> APPLIED BUT DID NOT BOOK
//   booked on Calendly                       -> SELF-BOOKED CALL
// No duplicates: one Close lead per applicant (remembered in leads.close_id), and anyone already
// in Close (same email or phone) is updated instead of created. Stages only ever move forward,
// and never over what the sales team has set (setter connected, SDR booked, deposit, closed...).
// Needs CLOSE_API_KEY in Vercel (Close → Settings → Developer → API Keys).
import { HttpError } from './http.js';

const BASE = 'https://api.close.com/api/v1/';
export const closeConfigured = () => !!process.env.CLOSE_API_KEY;

async function close(path, method = 'GET', body) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(process.env.CLOSE_API_KEY + ':').toString('base64'),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(502, `Close refused the request (${r.status}): ${j.error || (j['field-errors'] && JSON.stringify(j['field-errors'])) || 'unknown error'}`);
  return j;
}

/* ---------- pipeline statuses (looked up by name) ---------- */
const STAGES = {
  partial: { label: 'PARTIAL APPLICATION', rank: 1 },
  applied: { label: 'APPLIED BUT DID NOT BOOK', rank: 2 },
  booked: { label: 'SELF-BOOKED CALL', rank: 3 },
};
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const RANK = Object.fromEntries(Object.values(STAGES).map((x) => [norm(x.label), x.rank]));
// A booking never overrides these (the team already has them further along).
const KEEP_ON_BOOKING = ['SDR BOOKED CALL', 'DEPOSIT', 'CLOSED', 'SELF-BOOKED CALL'].map(norm);

// The pipeline that holds our three stages, and its statuses by name: { id, byLabel: { norm(label): {id, type} } }
let pipeCache, pipeAt = 0;
async function pipeline() {
  if (!pipeCache || Date.now() - pipeAt > 10 * 60 * 1000) {
    const r = await close('pipeline/');
    const want = Object.values(STAGES).map((x) => norm(x.label));
    let best = null, bestHits = 0;
    for (const p of r.data || []) {
      const hits = (p.statuses || []).filter((x) => want.includes(norm(x.label))).length;
      if (hits > bestHits) { best = p; bestHits = hits; }
    }
    pipeCache = best && {
      id: best.id, name: best.name,
      byLabel: Object.fromEntries(best.statuses.map((x) => [norm(x.label), { id: x.id, type: x.type }])),
    };
    pipeAt = Date.now();
  }
  if (!pipeCache) throw new Error('no Close pipeline has the stages ' + Object.values(STAGES).map((x) => x.label).join(', '));
  return pipeCache;
}
async function stageStatus(stage) {
  const st = (await pipeline()).byLabel[norm(STAGES[stage].label)];
  if (!st) throw new Error(`the Close pipeline has no stage called "${STAGES[stage].label}"`);
  return st.id;
}

// Should an opportunity currently at `current` move to `stage`?
function shouldMove(current, stage) {
  const cur = norm(current), target = STAGES[stage];
  if (cur in RANK) return RANK[cur] < target.rank;          // our own earlier stage: move forward
  if (stage === 'booked') return !KEEP_ON_BOOKING.includes(cur); // e.g. no show / FUP rebooking themselves
  return false;                                              // the team is working this lead: leave it
}

/* ---------- finding an existing lead (no duplicates) ---------- */
function contactField(objectType, field, value) {
  return {
    type: 'has_related', this_object_type: 'lead', related_object_type: 'contact',
    related_query: {
      type: 'has_related', this_object_type: 'contact', related_object_type: objectType,
      related_query: { type: 'field_condition', field: { type: 'regular_field', object_type: objectType, field_name: field },
        condition: { type: 'text', mode: 'phrase', value } },
    },
  };
}
async function findExisting(l) {
  const tries = [];
  if (l.email) tries.push(contactField('contact_email', 'email', l.email));
  if (l.phone) tries.push(contactField('contact_phone', 'phone', l.phone));
  for (const q of tries) {
    try {
      const r = await close('data/search/', 'POST', {
        query: { type: 'and', queries: [{ type: 'object_type', object_type: 'lead' }, q] },
        _fields: { lead: ['id', 'status_label'] }, _limit: 1,
      });
      if (r.data?.[0]?.id) return r.data[0];
    } catch (e) { console.error('Close search failed:', e.message); }
  }
  return null;
}

/* ---------- notes ---------- */
const LABELS = [
  ['situation', 'Situation'], ['help_with', 'Needs the most help with'], ['timing', 'Why now'],
  ['capital', 'Capital for the project'], ['investment', 'Can invest $10K–$20K'],
  ['problems', 'Main problems'], ['why_now', 'Why guidance now'],
];
function answersNote(title, l, s) {
  const a = l.answers || {};
  const lines = [title, ''];
  if (l.name) lines.push(`First name: ${l.name}`);
  if (l.phone) lines.push(`Phone: ${l.phone}`);
  if (l.email) lines.push(`Email: ${l.email}`);
  for (const [k, label] of LABELS) if (a[k]) lines.push(`${label}: ${a[k]}`);
  // anything else the form saved, so no answer is ever left out
  for (const [k, v] of Object.entries(a)) if (v && !LABELS.some(([x]) => x === k)) lines.push(`${k}: ${v}`);
  if (s) lines.push('', `Lead score: ${s.tier.emoji} ${s.tier.name} (${s.total}/${s.max})${s.qualified ? ' · $50k+ capital' : ''}`);
  const utm = [l.source && `Source: ${l.source}`, l.campaign && `Campaign: ${l.campaign}`, l.ad && `Ad: ${l.ad}`].filter(Boolean);
  if (utm.length) lines.push(utm.join(' · '));
  if (l.device) lines.push(`Device: ${l.device}`);
  if (l.form_seconds) lines.push(`Time on the form: ${Math.round(l.form_seconds / 60 * 10) / 10} min`);
  return lines.join('\n');
}
const note = (id, text) => close('activity/note/', 'POST', { lead_id: id, note: text });

/* ---------- one Close lead per applicant ---------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Returns { id, created, mine } (mine: this call found or made the lead). Two requests at once can't both create: the first claims the row.
async function ensureLead(sql, l, stage, s) {
  const [claim] = await sql.query(`update leads set close_id = 'pending' where id = $1 and close_id is null returning id`, [l.id]);
  if (!claim) {
    for (let i = 0; i < 16; i++) {
      const [row] = await sql.query(`select close_id from leads where id = $1`, [l.id]);
      if (row?.close_id && row.close_id !== 'pending') return { id: row.close_id, created: false, mine: false };
      if (!row?.close_id) return ensureLead(sql, l, stage, s); // the other attempt failed: try ourselves
      await sleep(500);
    }
    throw new Error('timed out waiting for the Close lead to be created');
  }
  try {
    const existing = await findExisting(l);
    let id, created = false;
    if (existing) {
      id = existing.id;
    } else {
      const contact = { name: l.name || l.email || l.phone || 'New applicant' };
      if (l.email) contact.emails = [{ type: 'office', email: l.email }];
      if (l.phone) contact.phones = [{ type: 'mobile', phone: l.phone }];
      const lead = await close('lead/', 'POST', { name: contact.name, contacts: [contact] });
      id = lead.id; created = true;
    }
    await sql.query(`update leads set close_id = $2 where id = $1`, [l.id, id]);
    l.close_id = id;
    return { id, created, mine: true };
  } catch (e) {
    await sql.query(`update leads set close_id = null where id = $1 and close_id = 'pending'`, [l.id]);
    throw e;
  }
}

// Fills in a missing email / phone / name on the lead's first contact.
async function updateContact(id, l) {
  const lead = await close(`lead/${id}/?_fields=contacts`);
  const c = (lead.contacts || [])[0];
  if (c) {
    const emails = c.emails || [], phones = c.phones || [];
    const patch = {};
    if (l.email && !emails.some((e) => norm(e.email) === norm(l.email))) patch.emails = [...emails, { type: 'office', email: l.email }];
    if (l.phone && !phones.some((p) => norm(p.phone).endsWith(norm(l.phone).slice(-10)))) patch.phones = [...phones, { type: 'mobile', phone: l.phone }];
    if (l.name && !c.name) patch.name = l.name;
    if (Object.keys(patch).length) await close(`contact/${c.id}/`, 'PUT', patch);
  }
}

// The lead's opportunity in our pipeline: created at this stage if there's none open, else moved forward.
// A finished (won / lost) opportunity stays as it is, and a new one is started for the new application.
async function moveOpportunity(leadId, stage) {
  const p = await pipeline();
  const r = await close(`opportunity/?lead_id=${encodeURIComponent(leadId)}&_fields=id,status_id,status_label,pipeline_id,date_created`);
  const open = (r.data || [])
    .filter((o) => o.pipeline_id === p.id && (p.byLabel[norm(o.status_label)]?.type || 'active') === 'active')
    .sort((a, b) => String(b.date_created).localeCompare(String(a.date_created)))[0];
  const target = await stageStatus(stage);
  if (!open) return close('opportunity/', 'POST', { lead_id: leadId, status_id: target, note: 'Application from propertyhsu.com' });
  if (shouldMove(open.status_label, stage)) await close(`opportunity/${open.id}/`, 'PUT', { status_id: target });
}

async function sync(sql, l, stage, s, text, always = false) {
  if (!closeConfigured()) return;
  try {
    const [row] = await sql.query(`select close_id from leads where id = $1`, [l.id]);
    l.close_id = row?.close_id;
    if (stage === 'partial' && l.close_id && !always) return; // already in Close; the full note comes on submit / drop-off
    const { id, created, mine } = await ensureLead(sql, l, stage, s);
    if (stage === 'partial' && !mine && !always) return; // another save at the same moment already did it
    if (!created) await updateContact(id, l);
    await moveOpportunity(id, stage);
    if (text) await note(id, text);
  } catch (e) { console.error(`Close (${stage}):`, e.message); }
}

// Automatic hooks: a Close problem never breaks the visitor's request.
export function closeOnPartial(sql, l) {
  if (!l.phone && !l.email) return;
  return sync(sql, l, 'partial', null, answersNote('Partial application from propertyhsu.com (so far)', l));
}
// They left partway: a note with every answer so far, and any email / phone added since.
export function closeOnDropoff(sql, l, where) {
  if (!l.phone && !l.email) return;
  return sync(sql, l, 'partial', null, answersNote(`Partial application: left at ${where}`, l), true);
}
export const closeOnSubmitted = (sql, l, s) => sync(sql, l, 'applied', s, answersNote('Application from propertyhsu.com', l, s));
export const closeOnBooked = (sql, l) => sync(sql, l, 'booked', null, '📅 Booked a strategy call through Calendly (call time is in Calendly).');

// Dashboard button: checks the key and that the pipeline has the three stages.
export async function closeTest() {
  if (!closeConfigured()) throw new HttpError(400, "Close isn't connected. Add CLOSE_API_KEY in Vercel, then redeploy.");
  const me = await close('me/');
  pipeCache = null;
  let p = null;
  try { p = await pipeline(); } catch (e) { /* reported as missing below */ }
  const missing = Object.values(STAGES).filter((x) => !p?.byLabel[norm(x.label)]).map((x) => x.label);
  return { org: (me.organizations || [])[0]?.name || '', pipeline: p?.name || '', missing };
}
