// Sales team page: reps (setters / closers), daily KPIs + checklists, the hourly call calendar, handoffs.
import { requireAuth } from '../lib/auth.js';
import { db } from '../lib/db.js';
import { handle, json, readBody, str, HttpError } from '../lib/http.js';
import { postSlack, slackConnected, handoffMsg } from '../lib/slack.js';
import { callsConnected, transcribePiece, analyzeCall, rawBody } from '../lib/calls.js';
import { calendlyForDay, saveCallRow, callByUri, findCall } from '../lib/calendly.js';


const ROLES = ['setter', 'closer'];
const SLOT_TEXT = ['setter', 'prospect', 'outcome'];
const SLOT_CHECKS = ['groupchat', 'assets', 'handoff', 'closer_video', 'post_value_3h', 'voice_asset',
  'morning_asset', 'prep_2h', 'prep_15m', 'confirmed'];

const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(Date.parse(d));
function day(v) { if (!isDay(v)) throw new HttpError(400, 'Bad date'); return v; }
function id(v) { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'Bad id'); return n; }

// KPI numbers: { dials: 29, cash: 10000 } (null clears a box)
function numbers(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {}).slice(0, 30)) {
    if (!/^[a-z_]{1,30}$/.test(k)) continue;
    if (v === null || v === '') { out[k] = null; continue; }
    const n = Number(v);
    if (Number.isFinite(n) && Math.abs(n) < 1e10) out[k] = n;
  }
  return out;
}
function checks(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {}).slice(0, 50)) if (k.length <= 200) out[k] = !!v;
  return out;
}
function checklist(v) {
  if (!Array.isArray(v)) throw new HttpError(400, 'Bad checklist');
  return v.map((s) => str(s, 200)).filter(Boolean).slice(0, 50);
}
function slotPatch(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (SLOT_TEXT.includes(k)) out[k] = str(v, 120) || '';
    else if (SLOT_CHECKS.includes(k)) out[k] = !!v;
  }
  return out;
}

async function load(sql, d) {
  const calendly = await calendlyForDay(sql, d); // first: a synced call can take over a hand-typed row
  const [reps, days, slots, leads] = await Promise.all([
    sql.query(`select id, name, role, goals, checklist from sales_reps where active order by created_at, id`),
    sql.query(`select rep_id, executed, checked from sales_rep_days where day = $1`, [d]),
    sql.query(`select hour, data from sales_slots where day = $1`, [d]),
    // For filling in a handoff: recent applicants.
    sql.query(`select name, email, phone, answers, booked from leads
               where status = 'submitted' and updated_at > now() - interval '21 days'
               order by updated_at desc limit 200`),
  ]);
  return {
    day: d,
    reps,
    days: Object.fromEntries(days.map((r) => [r.rep_id, { executed: r.executed, checked: r.checked }])),
    slots: Object.fromEntries(slots.map((r) => [r.hour, r.data])),
    leads: leads.map((l) => ({ name: l.name, email: l.email, phone: l.phone, booked: l.booked, answers: l.answers || {} })),
    handoffConnected: slackConnected('handoff'),
    callsConnected: callsConnected(),
    calendly,
  };
}

async function saveSlot(sql, d, hour, patch) {
  await sql.query(
    `insert into sales_slots (day, hour, data) values ($1, $2, $3::jsonb)
     on conflict (day, hour) do update set data = sales_slots.data || excluded.data, updated_at = now()`,
    [d, hour, JSON.stringify(patch)]);
}

export default handle(async (req, res) => {
  if (!requireAuth(req, res)) return;
  const sql = await db();

  if (req.method === 'GET') return json(res, 200, await load(sql, day(req.query?.day)));
  if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });

  // One ~2 minute piece of a call recording (raw WAV) -> text.
  if (req.query?.transcribe) {
    try {
      const text = await transcribePiece(await rawBody(req), req.headers['x-prev-text'] ? decodeURIComponent(req.headers['x-prev-text']) : '');
      return json(res, 200, { text });
    } catch (e) {
      if (e.status === 429) return json(res, 429, { error: e.message, retryAfter: e.retryAfter });
      throw e;
    }
  }
  const b = readBody(req);
  switch (b.action) {
    case 'analyzeCall': {
      const out = await analyzeCall(sql, str(b.transcript, 400000), { name: str(b.name, 120), bucket: str(b.bucket, 60) }, str(b.fileName, 200));
      return json(res, 200, out);
    }
    case 'addRep': {
      const name = str(b.name, 60);
      if (!name) throw new HttpError(400, 'Add a name');
      if (!ROLES.includes(b.role)) throw new HttpError(400, 'Pick setter or closer');
      const [rep] = await sql.query(`insert into sales_reps (name, role) values ($1, $2) returning id, name, role, goals, checklist`, [name, b.role]);
      return json(res, 200, { rep });
    }
    case 'updateRep': {
      const repId = id(b.id);
      const sets = [], vals = [repId];
      if (b.name !== undefined) { const n = str(b.name, 60); if (!n) throw new HttpError(400, 'Add a name'); vals.push(n); sets.push(`name = $${vals.length}`); }
      if (b.role !== undefined) { if (!ROLES.includes(b.role)) throw new HttpError(400, 'Pick setter or closer'); vals.push(b.role); sets.push(`role = $${vals.length}`); }
      if (b.goals !== undefined) { vals.push(JSON.stringify(numbers(b.goals))); sets.push(`goals = goals || $${vals.length}::jsonb`); }
      if (b.checklist !== undefined) { vals.push(JSON.stringify(checklist(b.checklist))); sets.push(`checklist = $${vals.length}::jsonb`); }
      if (!sets.length) return json(res, 200, { ok: true });
      const [rep] = await sql.query(`update sales_reps set ${sets.join(', ')} where id = $1 returning id, name, role, goals, checklist`, vals);
      if (!rep) throw new HttpError(404, 'That rep no longer exists');
      return json(res, 200, { rep });
    }
    case 'removeRep': {
      // Kept in the database (history stays), just hidden.
      await sql.query(`update sales_reps set active = false where id = $1`, [id(b.id)]);
      return json(res, 200, { ok: true });
    }
    case 'saveDay': {
      const repId = id(b.repId), d = day(b.day);
      await sql.query(
        `insert into sales_rep_days (rep_id, day, executed, checked) values ($1, $2, $3::jsonb, $4::jsonb)
         on conflict (rep_id, day) do update set
           executed = sales_rep_days.executed || excluded.executed,
           checked = sales_rep_days.checked || excluded.checked, updated_at = now()`,
        [repId, d, JSON.stringify(numbers(b.executed)), JSON.stringify(checks(b.checked))]);
      return json(res, 200, { ok: true });
    }
    case 'saveSlot': {
      const hour = Number(b.hour);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(400, 'Bad time');
      await saveSlot(sql, day(b.day), hour, slotPatch(b.patch));
      return json(res, 200, { ok: true });
    }
    case 'saveCall': {
      if (typeof b.uri !== 'string' || !b.uri.startsWith('https://api.calendly.com/')) throw new HttpError(400, 'Bad call');
      await saveCallRow(sql, b.uri, slotPatch(b.patch));
      return json(res, 200, { ok: true });
    }
    case 'handoff': {
      const yn = (v) => (v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null);
      const h = {
        setter: str(b.setter, 60), name: str(b.name, 120), bucket: str(b.bucket, 60),
        score: [1, 2, 3].includes(Number(b.score)) ? Number(b.score) : null,
        callTime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(b.callTime || '') ? b.callTime : null,
        callId: Number.isInteger(Number(b.callId)) && Number(b.callId) > 0 ? Number(b.callId) : null,
        eventUri: typeof b.eventUri === 'string' && b.eventUri.startsWith('https://api.calendly.com/') ? b.eventUri : null,
        struggle: str(b.struggle, 2000), experience: str(b.experience, 2000), whyNow: str(b.whyNow, 2000),
        qualification: str(b.qualification, 2000), redFlags: str(b.redFlags, 2000),
        eventAdded: yn(b.eventAdded), groupchat: yn(b.groupchat), precallSent: yn(b.precallSent),
      };
      if (!h.setter) throw new HttpError(400, 'Pick the setter');
      if (!h.name) throw new HttpError(400, "Add the prospect's name");
      if (!h.callTime) throw new HttpError(400, 'Add the call date and time');
      if (!h.score) throw new HttpError(400, 'Pick the lead score');
      const m = handoffMsg(h);
      await postSlack('handoff', m.text, m.blocks);
      await sql.query(`insert into sales_handoffs (data) values ($1::jsonb)`, [JSON.stringify(h)]);
      // Tick it on the calendar: the Calendly call they picked, or (typed by hand) the call's hour.
      const ticks = { handoff: true };
      if (h.groupchat) ticks.groupchat = true;
      if (h.precallSent) ticks.assets = true;
      let slot = null;
      const call = (h.eventUri && await callByUri(sql, h.eventUri)) || await findCall(sql, h.callTime, h.name);
      if (call) {
        const patch = { ...ticks };
        if (!call.data?.setter) patch.setter = h.setter;
        await saveCallRow(sql, call.uri, patch);
        slot = { day: call.day };
      } else {
        // Handoff times are Central, the same as the calendar.
        const d = h.callTime.slice(0, 10), hour = Number(h.callTime.slice(11, 13));
        const [cur] = await sql.query(`select data from sales_slots where day = $1 and hour = $2`, [d, hour]);
        const data = cur?.data || {};
        if (!data.prospect || data.prospect.toLowerCase() === h.name.toLowerCase()) {
          const patch = { prospect: data.prospect || h.name, ...ticks };
          if (!data.setter) patch.setter = h.setter;
          await saveSlot(sql, d, hour, patch);
          slot = { day: d, hour };
        }
      }
      return json(res, 200, { ok: true, slot });
    }
  }
  throw new HttpError(400, 'Unknown action');
});
