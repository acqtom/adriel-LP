// Slack alerts triggered by the application form and bookings.
import { scoreLead } from './score.js';
import { closeOnSubmitted, closeOnBooked, closeOnDropoff } from './close.js';
import { db } from './db.js';
import { notify, newApplicationMsg, leadScoreMsg, bookedMsg, dropoffMsg, esc } from './slack.js';

// Short names for each form question, in order (step 1 = first question).
export const STEP_NAMES = [
  'Which situation best describes you?',
  'What they need the most help with',
  'Why now is the right time',
  'First name',
  'Phone number',
  'Email',
  'Capital for the project',
  'Can they invest $10K–$20K?',
];

// How far into the VSL they got (with the sound on) before submitting; null if they never pressed play.
async function vslWatched(sql, visitId) {
  const [v] = await sql.query(
    `select vsl_played, vsl_max, coalesce(nullif(vsl_dur, 0), (select max(vsl_dur) from visits)) as dur
     from visits where id = $1`, [visitId]);
  if (!v || !v.vsl_played) return null;
  const duration = Number(v.dur) || 0;
  return { seconds: duration > 0 ? Math.min(Number(v.vsl_max), duration) : Number(v.vsl_max), duration };
}

export async function scoreAndStore(sql, lead) {
  const s = scoreLead(lead.answers || {}, await vslWatched(sql, lead.visit_id));
  await sql.query(`update leads set score = $2 where id = $1`, [lead.id, s.total]);
  return s;
}

export async function onSubmitted(sql, lead) {
  const s = await scoreAndStore(sql, lead);
  const app = newApplicationMsg(lead, s);
  const sc = leadScoreMsg(lead, s);
  await Promise.all([notify('leads', app.text, app.blocks), notify('scoring', sc.text, sc.blocks), closeOnSubmitted(sql, lead, s)]);
}

export async function onBooked(sql, lead) {
  const s = scoreLead(lead.answers || {}, await vslWatched(sql, lead.visit_id));
  const m = bookedMsg(lead, s);
  await Promise.all([notify('booked', m.text, m.blocks), closeOnBooked(sql, lead)]);
}

// stage: 'calendar' (submitted, left without booking) or 'question' (left partway through)
export async function onDropoff(lead, stage, step, seconds) {
  const name = esc(lead.name || 'Someone');
  let where, summary;
  if (stage === 'calendar') {
    where = 'the booking calendar';
    summary = `${name} submitted the form but didn’t book a call.`;
  } else {
    const i = Math.max(1, Math.min(STEP_NAMES.length, step || 1));
    where = `question ${i} (${STEP_NAMES[i - 1]})`;
    summary = `${name} answered ${i - 1} of ${STEP_NAMES.length} questions, then left.`;
  }
  const m = dropoffMsg(lead, where, summary, seconds);
  // Partway through: put everything they answered into Close (submitted leads already have it all).
  const toClose = stage === 'question' ? db().then((sql) => closeOnDropoff(sql, lead, where)).catch((e) => console.error('Close (drop-off):', e.message)) : null;
  await Promise.all([notify('dropoff', m.text, m.blocks), toClose]);
}
