// Slack: one incoming webhook per channel (set in Vercel).
import { HttpError } from './http.js';

const HOOKS = {
  daily: 'SLACK_WEBHOOK_DAILY',
  dropoff: 'SLACK_WEBHOOK_DROPOFF',
  scoring: 'SLACK_WEBHOOK_SCORING',
  booked: 'SLACK_WEBHOOK_BOOKED',
  leads: 'SLACK_WEBHOOK_LEADS',
  handoff: 'SLACK_WEBHOOK_HANDOFF',
};
export const CHANNEL_NAMES = { daily: 'Daily metrics', dropoff: 'Form drop-offs', scoring: 'Lead scoring', booked: 'Booked calls', leads: 'New inbound leads', handoff: 'Handoffs' };
export const slackConnected = (channel) => !!hookUrl(channel);

function hookUrl(channel) {
  return process.env[HOOKS[channel]] || (channel === 'daily' ? process.env.SLACK_WEBHOOK_URL : '') || '';
}

export async function postSlack(channel, text, blocks) {
  const url = hookUrl(channel);
  if (!url) throw new HttpError(400, `Slack ${CHANNEL_NAMES[channel]} isn't connected. Add ${HOOKS[channel]} in Vercel, then redeploy.`);
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(blocks ? { text, blocks } : { text }),
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new HttpError(502, `Slack refused the ${CHANNEL_NAMES[channel]} message (${r.status}).`);
}

// For automatic alerts: never let Slack problems break the visitor's request.
export async function notify(channel, text, blocks) {
  if (!hookUrl(channel)) return;
  try { await postSlack(channel, text, blocks); } catch (e) { console.error('Slack', channel, e.message); }
}

/* ---------- message building ---------- */
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const md = (text) => ({ type: 'mrkdwn', text });
const section = (text) => ({ type: 'section', text: md(text) });
const fields = (pairs) => {
  const f = pairs.filter(([, v]) => v != null && v !== '').map(([k, v]) => md(`*${k}*\n${v}`));
  const out = [];
  for (let i = 0; i < f.length; i += 10) out.push({ type: 'section', fields: f.slice(i, i + 10) });
  return out;
};
const context = (parts) => ({ type: 'context', elements: [md(parts.filter(Boolean).join('  ·  '))] });
const emailLink = (e) => (e ? `<mailto:${esc(e)}|${esc(e)}>` : '');
const cap = (s, n = 1500) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

export function utmLine(l) {
  const parts = [l.source && `Source: ${esc(l.source)}`, l.campaign && `Campaign: ${esc(l.campaign)}`, l.ad && `Ad: ${esc(l.ad)}`].filter(Boolean);
  return parts.length ? parts.join('  ·  ') : 'No UTM tags (direct or untagged link)';
}
const who = (l) => esc(l.name || 'Someone');
const tierText = (s) => `${s.tier.emoji} ${s.tier.name} (${s.total}/${s.max})`;

export function newApplicationMsg(l, s) {
  const a = l.answers || {};
  const blocks = [
    section(`📥 *New application: ${who(l)}*  ·  ${tierText(s)}`),
    ...fields([
      ['Email', emailLink(l.email)], ['Phone', esc(l.phone)],
      ['Situation', esc(a.situation)], ['Capital', esc(a.capital)],
      ['Can invest $10K–$20K', esc(a.investment)], ['Qualified', s.qualified ? 'Yes ✅' : 'No'],
      ['Why now', esc(a.timing)],
    ]),
  ];
  if (a.help_with) blocks.push(section(`*Needs the most help with*\n${a.help_with.split('; ').map((x) => '• ' + esc(x)).join('\n')}`));
  if (a.problems) blocks.push(section(`*Main problems they need help with*\n${esc(cap(a.problems))}`));
  if (a.why_now) blocks.push(section(`*Why they want guidance now*\n${esc(cap(a.why_now))}`));
  blocks.push(context([utmLine(l), l.device && cap1(l.device)]));
  return { text: `New application: ${l.name || 'Someone'} · ${s.tier.name} (${s.total}/${s.max})`, blocks };
}

export function leadScoreMsg(l, s) {
  const contact = [emailLink(l.email), esc(l.phone)].filter(Boolean).join('  ·  ');
  const lines = s.reasons.map((r) => `• ${esc(r.label)}: +${r.pts}`).join('\n');
  const blocks = [
    section(`${s.tier.emoji} *${s.tier.name} lead: ${who(l)}*  ·  ${s.total}/${s.max}${contact ? '\n' + contact : ''}`),
    section(lines),
    context([s.qualified ? '✅ Qualified: $50k+ capital for the project' : '❌ Not qualified: under $50k capital for the project']),
  ];
  return { text: `${s.tier.name} lead: ${l.name || 'Someone'} · ${s.total}/${s.max}`, blocks };
}

export function bookedMsg(l, s) {
  const a = l.answers || {};
  const blocks = [
    section(`📅 *Call booked: ${who(l)}*${s ? '  ·  ' + tierText(s) : ''}`),
    ...fields([
      ['Email', emailLink(l.email)], ['Phone', esc(l.phone)],
      ['Capital', esc(a.capital)], ['Situation', esc(a.situation)],
      ['Can invest $10K–$20K', esc(a.investment)],
    ]),
    context([utmLine(l), 'Call time is in Calendly']),
  ];
  return { text: `Call booked: ${l.name || 'Someone'}`, blocks };
}

export function dropoffMsg(l, where, summary, seconds) {
  const a = l.answers || {};
  const blocks = [
    section(`🚪 *Dropped off at: ${esc(where)}*\n${summary}`),
    ...fields([
      ['Email', emailLink(l.email)], ['Phone', esc(l.phone)],
      ['Situation', esc(a.situation)], ['Capital', esc(a.capital)],
      ['Can invest $10K–$20K', esc(a.investment)], ['Why now', esc(a.timing)],
    ]),
    context([l.device && cap1(l.device), utmLine(l), seconds != null && `${Math.round(seconds)}s on the form`]),
  ];
  return { text: `Dropped off at: ${where}`, blocks };
}
function cap1(s) { return s ? s[0].toUpperCase() + s.slice(1) : ''; }

// "2026-10-03T12:00" (Central time, typed by the setter) -> "Sat, Oct 3 · 12:00 PM CT"
export function callTimeText(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(v || '');
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12));
  const day = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const h = +m[4];
  return `${day} · ${h % 12 || 12}:${m[5]} ${h < 12 ? 'AM' : 'PM'} CT`;
}

// Lead score the setter gives in a handoff (same wording as the setters' Slack guide).
export const LEAD_SCORES = {
  3: "Banger lead that's in-market, has good paying job/savings/good credit, can PIF, and is responsive.",
  2: 'Good lead, in market, has good paying job/savings/good credit, can pay in payments for sure, responsive',
  1: 'Okay lead, in market, has an okay job/okay credit, MAYBE can claritypay, responsive',
};
const SCORE_EMOJI = { 1: '1️⃣', 2: '2️⃣', 3: '3️⃣' };

// Sales handoff written on the dashboard's Sales team page.
export function handoffMsg(h) {
  const yn = (v) => (v === true ? 'Yes ✅' : v === false ? 'No ❌' : '–');
  const long = (label, v) => (v ? section(`*${label}*\n${esc(cap(v, 2800))}`) : null);
  const blocks = [
    section(`🤝 *Handoff: ${esc(h.name)}*\nSetter: ${esc(h.setter || '–')}  ·  Call: ${esc(callTimeText(h.callTime) || '–')}` +
      (h.score ? `\n*Lead score:* ${SCORE_EMOJI[h.score]} ${esc(LEAD_SCORES[h.score])}` : '') +
      (h.bucket ? `\n*Lead bucket:* ${esc(h.bucket)}` : '')),
    long('Main struggle', h.struggle),
    long('Experience', h.experience),
    long('Why now?', h.whyNow),
    long('Qualification', h.qualification),
    long('🚩 Red flags', h.redFlags),
    ...fields([
      ['Event added to calendar?', yn(h.eventAdded)],
      ['Groupchat made?', yn(h.groupchat)],
      ['Pre-call page sent?', yn(h.precallSent)],
    ]),
  ].filter(Boolean);
  return { text: `Handoff: ${h.name} (setter ${h.setter || '–'})`, blocks };
}

/* ---------- daily report (see lib/report.js) ---------- */
export async function sendDailyReport(sql) {
  const { buildDailyReport } = await import('./report.js');
  const r = await buildDailyReport(sql);
  await postSlack('daily', r.text, r.blocks);
}

/* ---------- test messages (one per channel) ---------- */
export async function sendTestMessages() {
  const lead = {
    name: 'Test Lead', email: 'test@example.com', phone: '+12015550123', device: 'desktop',
    source: 'facebook', campaign: 'Test campaign', ad: 'Test ad',
    answers: {
      situation: "I'm building on a lot right now", capital: '$300k - $500k',
      investment: 'Yes, I have the resources to pay in full',
      help_with: "I'm worried about making an expensive mistake; I don't know how to run the numbers on a deal",
      timing: 'I have land or a lot ready to build on',
    },
  };
  const { scoreLead } = await import('./score.js');
  const s = scoreLead(lead.answers, { seconds: 281, duration: 452 });
  const sent = [], failed = [];
  const jobs = {
    leads: () => newApplicationMsg(lead, s),
    scoring: () => leadScoreMsg(lead, s),
    booked: () => bookedMsg(lead, s),
    dropoff: () => dropoffMsg(lead, 'the booking calendar', `${who(lead)} submitted the form but didn’t book a call.`, 164),
    daily: () => ({ text: '✅ *Test:* daily metrics will post here every morning.' }),
    handoff: () => handoffMsg({
      setter: 'Test Setter', name: 'Test Lead', callTime: '2026-10-03T12:00', bucket: '#2 The cautious buyer', score: 3,
      struggle: "Doesn't know how to run the numbers", experience: 'Flipped 2 houses, never built',
      whyNow: 'Has a lot ready to build on', qualification: '$300k – $500k, can pay in full',
      redFlags: 'None', eventAdded: true, groupchat: true, precallSent: false,
    }),
  };
  for (const [ch, build] of Object.entries(jobs)) {
    if (!hookUrl(ch)) { failed.push(`${CHANNEL_NAMES[ch]} (no ${HOOKS[ch]})`); continue; }
    const m = build();
    try { await postSlack(ch, `[TEST] ${m.text}`, m.blocks && [section('🧪 _Test message from the dashboard_'), ...m.blocks]); sent.push(CHANNEL_NAMES[ch]); }
    catch (e) { failed.push(`${CHANNEL_NAMES[ch]} (${e.message})`); }
  }
  if (!sent.length) throw new HttpError(400, 'No Slack channels are connected: ' + failed.join(', '));
  return { sent, failed };
}
