// Calendly -> the Sales team calendar. Booked calls are pulled in with a personal access token
// (CALENDLY_TOKEN in Vercel) whenever the page loads, at most once a minute per date range.
// Each call is a row in calendly_events; the team's ticks for it are kept in its `data`.
// Optional CALENDLY_EVENT_TYPES: comma-separated event type names to include (default: all).
import { HttpError } from './http.js';

const BASE = 'https://api.calendly.com/';
const TZ = 'America/Chicago';
export const calendlyConnected = () => !!process.env.CALENDLY_TOKEN;

async function cal(pathOrUrl) {
  const r = await fetch(pathOrUrl.startsWith('http') ? pathOrUrl : BASE + pathOrUrl, {
    headers: { Authorization: 'Bearer ' + process.env.CALENDLY_TOKEN },
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new HttpError(502, r.status === 401 ? 'Calendly refused the token. Check CALENDLY_TOKEN in Vercel.' : `Calendly error (${r.status}): ${j.message || j.title || 'unknown'}`);
    e.calStatus = r.status;
    throw e;
  }
  return j;
}

/* ---------- Central time helpers ---------- */
const parts = (d) => Object.fromEntries(new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(d).map((p) => [p.type, p.value]));
export function ctOf(d) {
  const p = parts(new Date(d));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
}
// Midnight Central at the start of `day` (YYYY-MM-DD), as a Date.
export function ctMidnight(day) {
  const [y, m, d] = day.split('-').map(Number);
  for (const off of [5, 6, 4, 7]) {
    const t = new Date(Date.UTC(y, m - 1, d, off));
    const c = ctOf(t);
    if (c.day === day && c.hour === 0 && c.minute === 0) return t;
  }
  return new Date(Date.UTC(y, m - 1, d, 6));
}
const addDays = (day, n) => { const t = new Date(day + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
export const todayCT = () => ctOf(new Date()).day;

/* ---------- sync ---------- */
let me;
async function scope() {
  if (!me) {
    const u = (await cal('users/me')).resource;
    me = { user: u.uri, org: u.current_organization, useOrg: true };
  }
  return me;
}
async function listEvents(from, to) {
  const s = await scope();
  const q = (who) => `scheduled_events?${who}&min_start_time=${encodeURIComponent(from.toISOString())}&max_start_time=${encodeURIComponent(to.toISOString())}&count=100&sort=start_time:asc`;
  let url = q(s.useOrg ? 'organization=' + encodeURIComponent(s.org) : 'user=' + encodeURIComponent(s.user));
  const out = [];
  for (let page = 0; url && page < 20; page++) {
    let j;
    try { j = await cal(url); }
    catch (e) {
      // Not an org admin: only this user's own calls can be listed.
      if (s.useOrg && page === 0 && (e.calStatus === 403 || e.calStatus === 400)) { s.useOrg = false; url = q('user=' + encodeURIComponent(s.user)); page--; continue; }
      throw e;
    }
    out.push(...(j.collection || []));
    url = j.pagination?.next_page || null;
  }
  const only = (process.env.CALENDLY_EVENT_TYPES || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return only.length ? out.filter((e) => only.some((n) => String(e.name || '').toLowerCase().includes(n))) : out;
}

function phoneOf(inv) {
  if (inv.text_reminder_number) return inv.text_reminder_number;
  const qa = (inv.questions_and_answers || []).find((x) => /phone|mobile|cell|number|whats ?app/i.test(x.question || '') && /\d{6,}/.test((x.answer || '').replace(/\D/g, '')));
  return qa ? qa.answer : null;
}

async function upsert(sql, ev, existing) {
  // Invitees only change when the event does: skip the extra request when nothing changed.
  let inv = null;
  if (!existing || existing.cal_updated !== ev.updated_at) {
    const j = await cal(ev.uri + '/invitees?count=100');
    const list = j.collection || [];
    inv = list.find((i) => i.status === 'active') || list[0] || {};
  }
  const c = ctOf(ev.start_time);
  const host = (ev.event_memberships || []).map((m) => m.user_name).filter(Boolean).join(', ');
  const cols = [ev.uri, ev.start_time, ev.end_time, c.day, c.hour, c.minute, ev.name || '', ev.status, host, ev.updated_at];
  if (inv) {
    await sql.query(
      `insert into calendly_events (uri, start_time, end_time, day, hour, minute, event_name, status, host, cal_updated,
                                    invitee_name, invitee_email, invitee_phone, answers, rescheduled)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15)
       on conflict (uri) do update set start_time=excluded.start_time, end_time=excluded.end_time, day=excluded.day, hour=excluded.hour,
         minute=excluded.minute, event_name=excluded.event_name, status=excluded.status, host=excluded.host, cal_updated=excluded.cal_updated,
         invitee_name=excluded.invitee_name, invitee_email=excluded.invitee_email, invitee_phone=excluded.invitee_phone,
         answers=excluded.answers, rescheduled=excluded.rescheduled`,
      [...cols, inv.name || '', inv.email || null, phoneOf(inv), JSON.stringify(inv.questions_and_answers || []), !!inv.rescheduled]);
  }
  if (!existing) await adoptSlot(sql, c, inv?.name || '', ev.uri);
}

// A call that was typed into the calendar by hand before it synced: move what was ticked onto the Calendly row.
async function adoptSlot(sql, c, name, uri) {
  const [slot] = await sql.query(`select data from sales_slots where day = $1 and hour = $2`, [c.day, c.hour]);
  const d = slot?.data;
  if (!d || !Object.values(d).some(Boolean)) return;
  const first = (s) => String(s || '').trim().toLowerCase().split(/\s+/)[0];
  if (d.prospect && first(d.prospect) !== first(name)) return; // a different person: leave it
  const { prospect, ...rest } = d;
  await sql.query(`update calendly_events set data = $2::jsonb || data where uri = $1`, [uri, JSON.stringify(rest)]);
  await sql.query(`delete from sales_slots where day = $1 and hour = $2`, [c.day, c.hour]);
}

async function sync(sql, fromDay, toDay) {
  const key = `calendly-sync:${fromDay}:${toDay}`;
  const [fresh] = await sql.query(
    `insert into kv (key, value, updated_at) values ($1, 'true', now())
     on conflict (key) do update set updated_at = now() where kv.updated_at < now() - interval '60 seconds'
     returning key`, [key]);
  if (!fresh) return; // synced in the last minute
  try {
    const events = await listEvents(ctMidnight(fromDay), ctMidnight(addDays(toDay, 1)));
    const uris = events.map((e) => e.uri);
    const have = uris.length ? await sql.query(`select uri, cal_updated from calendly_events where uri = any($1)`, [uris]) : [];
    const byUri = Object.fromEntries(have.map((r) => [r.uri, r]));
    for (const ev of events) await upsert(sql, ev, byUri[ev.uri]);
  } catch (e) {
    await sql.query(`update kv set updated_at = now() - interval '1 hour' where key = $1`, [key]); // retry next load
    throw e;
  }
}

/* ---------- what the Sales team page needs ---------- */
const callTimeValue = (r) => `${String(r.day instanceof Date ? r.day.toISOString().slice(0, 10) : r.day).slice(0, 10)}T${String(r.hour).padStart(2, '0')}:${String(r.minute).padStart(2, '0')}`;

// The day's calls (for the calendar) and upcoming bookings (for picking a prospect in a handoff).
export async function calendlyForDay(sql, day) {
  if (!calendlyConnected()) return { connected: false, calls: [], bookings: [] };
  let error = null;
  const today = todayCT();
  try {
    await sync(sql, day, day);
    await sync(sql, addDays(today, -3), addDays(today, 21));
  } catch (e) { console.error('Calendly sync:', e.message); error = e.message; }
  const [calls, bookings] = await Promise.all([
    sql.query(`select uri, hour, minute, event_name, status, host, invitee_name, invitee_email, invitee_phone, rescheduled, data
               from calendly_events where day = $1 and not (status = 'canceled' and rescheduled) order by start_time`, [day]),
    sql.query(`select uri, day::text as day, hour, minute, invitee_name, invitee_email, invitee_phone, event_name from calendly_events
               where status = 'active' and start_time > now() - interval '3 days' and start_time < now() + interval '21 days'
               order by start_time limit 300`),
  ]);
  return {
    connected: true, error,
    calls: calls.map((r) => ({
      uri: r.uri, hour: r.hour, minute: r.minute, event: r.event_name, canceled: r.status === 'canceled', host: r.host,
      name: r.invitee_name, email: r.invitee_email, phone: r.invitee_phone, data: r.data || {},
    })),
    bookings: bookings.map((r) => ({ uri: r.uri, name: r.invitee_name, email: r.invitee_email, phone: r.invitee_phone, callTime: callTimeValue(r), event: r.event_name })),
  };
}

export async function saveCallRow(sql, uri, patch) {
  const [row] = await sql.query(`update calendly_events set data = data || $2::jsonb where uri = $1 returning uri`, [uri, JSON.stringify(patch)]);
  if (!row) throw new HttpError(404, 'That call is no longer in the calendar. Refresh the page.');
}

export async function callByUri(sql, uri) {
  const [r] = await sql.query(`select uri, day::text as day, hour, minute, invitee_name, data from calendly_events where uri = $1`, [uri]);
  return r ? { ...r, callTime: callTimeValue(r) } : null;
}

// A handoff typed by hand: the Calendly call at that hour for that person, if there is one.
export async function findCall(sql, callTime, name) {
  const first = String(name || '').trim().toLowerCase().split(/\s+/)[0];
  if (!first) return null;
  const [r] = await sql.query(
    `select uri from calendly_events where day = $1 and hour = $2 and status = 'active'
     and split_part(lower(trim(invitee_name)), ' ', 1) = $3 limit 1`,
    [callTime.slice(0, 10), Number(callTime.slice(11, 13)), first]);
  return r ? callByUri(sql, r.uri) : null;
}
