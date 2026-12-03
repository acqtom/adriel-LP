// Close CRM: every submitted application becomes a lead in Close, with the answers as a note.
// Needs CLOSE_API_KEY in Vercel (Close → Settings → Developer → API Keys).
// Optional: CLOSE_STATUS_NEW / CLOSE_STATUS_BOOKED = Close lead status ids ("stat_...") to set.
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
  if (!r.ok) throw new HttpError(502, `Close refused the request (${r.status}): ${j.error || j['field-errors'] && JSON.stringify(j['field-errors']) || 'unknown error'}`);
  return j;
}

const LABELS = [
  ['situation', 'Situation'], ['help_with', 'Needs the most help with'], ['timing', 'Why now'],
  ['capital', 'Capital for the project'], ['investment', 'Can invest $7K–$12K'],
  ['problems', 'Main problems'], ['why_now', 'Why guidance now'],
];
function answersNote(l, s) {
  const a = l.answers || {};
  const lines = ['Application from propertyhsu.com', ''];
  for (const [k, label] of LABELS) if (a[k]) lines.push(`${label}: ${a[k]}`);
  if (s) lines.push('', `Lead score: ${s.tier.name} (${s.total}/${s.max})${s.qualified ? ' · Qualified ($50k+)' : ''}`);
  const utm = [l.source && `Source: ${l.source}`, l.campaign && `Campaign: ${l.campaign}`, l.ad && `Ad: ${l.ad}`].filter(Boolean);
  if (utm.length) lines.push(utm.join(' · '));
  if (l.device) lines.push(`Device: ${l.device}`);
  return lines.join('\n');
}

// Creates the Close lead once (remembered in leads.close_id) and returns its id.
async function ensureLead(sql, l, s) {
  if (l.close_id) return l.close_id;
  const contact = { name: l.name || l.email || 'New applicant' };
  if (l.email) contact.emails = [{ type: 'office', email: l.email }];
  if (l.phone) contact.phones = [{ type: 'mobile', phone: l.phone }];
  const body = {
    name: l.name || l.email || 'New applicant',
    description: [l.answers?.capital && `Capital: ${l.answers.capital}`, l.source && `Source: ${l.source}`].filter(Boolean).join(' · ') || undefined,
    contacts: [contact],
  };
  if (process.env.CLOSE_STATUS_NEW) body.status_id = process.env.CLOSE_STATUS_NEW;
  const lead = await close('lead/', 'POST', body);
  await sql.query(`update leads set close_id = $2 where id = $1`, [l.id, lead.id]);
  l.close_id = lead.id;
  await close('activity/note/', 'POST', { lead_id: lead.id, note: answersNote(l, s) });
  return lead.id;
}

// Automatic: never let a Close problem break the visitor's request.
export async function closeOnSubmitted(sql, l, s) {
  if (!closeConfigured()) return;
  try { await ensureLead(sql, l, s); } catch (e) { console.error('Close (submitted):', e.message); }
}

export async function closeOnBooked(sql, l, s) {
  if (!closeConfigured()) return;
  try {
    const [row] = await sql.query(`select close_id from leads where id = $1`, [l.id]);
    if (row?.close_id) l.close_id = row.close_id;
    const id = await ensureLead(sql, l, s);
    await close('activity/note/', 'POST', { lead_id: id, note: '📅 Booked a strategy call through Calendly (call time is in Calendly).' });
    if (process.env.CLOSE_STATUS_BOOKED) await close(`lead/${id}/`, 'PUT', { status_id: process.env.CLOSE_STATUS_BOOKED });
  } catch (e) { console.error('Close (booked):', e.message); }
}

// Dashboard button: checks the key and lists the lead statuses (for CLOSE_STATUS_NEW / _BOOKED).
export async function closeTest() {
  if (!closeConfigured()) throw new HttpError(400, "Close isn't connected. Add CLOSE_API_KEY in Vercel, then redeploy.");
  const me = await close('me/');
  const st = await close('status/lead/');
  return {
    org: (me.organizations || [])[0]?.name || '',
    statuses: (st.data || []).map((x) => `${x.label} = ${x.id}`),
  };
}
