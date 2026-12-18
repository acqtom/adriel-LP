// Daily metrics report for Slack: every dashboard card and chart for yesterday, each KPI marked
// ✅ hit / ❌ missed, plus warnings at the bottom (ad frequency, cost per lead).
import { funnelStats, adCounts, siteCountsByAd } from './stats.js';
import { metaInsights, metaAdInsights } from './meta.js';
import { resolvePeriod, addDays } from './period.js';
import { cashCollected } from './stripe.js';
import { STEP_NAMES } from './alerts.js';
import { esc } from './slack.js';

const DASHBOARD_URL = 'https://www.propertyhsu.com/dashboard';
const BUTTONS = [['proof', 'Under the proof cards'], ['breakdown', 'Inside a deal breakdown']];

const ratio = (a, b) => (b ? a / b : null);
const money = (v) => (v == null || !isFinite(v) ? '–' : '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const pct = (v, dp = 1) => (v == null || !isFinite(v) ? '–' : (v * 100).toFixed(dp).replace(/\.0+$/, '') + '%');
const freq = (v) => (v == null || !isFinite(v) ? '–' : v.toFixed(2));
const int = (n) => (n || 0).toLocaleString('en-US');
const pl = (n, word) => `${int(n)} ${word}${n === 1 ? '' : 's'}`;
const mmss = (s) => { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

/* ====== KPIs: the same targets as the dashboard cards ======
   min: hit when the number is at or above it. Numbers without a KPI on the dashboard get no tick. */
const KPI = {
  visitBooked: { min: 0.03, label: '3–5%' },   // visit -> booked call
  play: { min: 0.5, label: '50%' },            // VSL play rate
  engagement: { min: 0.5, label: '50%' },      // VSL engagement
  submitBooked: { min: 0.84, label: '84%' },   // calls booked, as a share of submits
};
// Warnings at the bottom of the report.
const WARN_FREQUENCY = 1.5;      // any ad's frequency above this
const WARN_CPL = 200;            // cost per lead above this ($)

// ✅ / ❌ against the KPI, with the target shown.
const kpi = (v, k) => (v == null || !isFinite(v) ? `  _KPI ${k.label}_` : `  ${v >= k.min ? '✅' : '❌'} _KPI ${k.label}_`);
const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text } });
const divider = { type: 'divider' };

export async function buildDailyReport(sql) {
  const y = resolvePeriod({ period: 'yesterday' });
  const [f, c, m, mAds, site] = await Promise.all([
    funnelStats(sql, y), adCounts(sql, y), metaInsights(sql, y.from, y.to), metaAdInsights(sql, y.from, y.to), siteCountsByAd(sql, y),
  ]);
  const day = new Date(y.from + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const blocks = [section(`📊 *Daily metrics: ${day}*`)];

  /* ---- Ad metrics ---- */
  const ok = (x) => x.configured && !x.error && x.spend != null;
  const A = (x, cc) => {
    const has = ok(x), s = has ? x.spend : null;
    return {
      spend: s, freq: has ? x.frequency : null, cpc: has ? ratio(s, x.linkClicks) : null, ctr: has ? ratio(x.linkClicks, x.impressions) : null,
      hook: has ? ratio(x.views3s, x.impressions) : null, ret: has ? ratio(x.thruplays, x.views3s) : null,
      cpl: s != null ? ratio(s, cc.submitted) : null, cpcall: s != null ? ratio(s, cc.booked) : null, cpq: s != null ? ratio(s, cc.qualified) : null,
    };
  };
  const a = A(m, c);
  const adLines = [
    `• *Ad spend:* ${money(a.spend)}`,
    `• *Frequency:* ${freq(a.freq)}  (${int(m.reach)} people reached)`,
    `• *Cost per click:* ${money(a.cpc)}  (${int(m.linkClicks)} link clicks)`,
    `• *Ad CTR:* ${pct(a.ctr, 2)}  (${int(m.impressions)} impressions)`,
    `• *Ad hook rate:* ${pct(a.hook)}`,
    `• *Ad retention rate:* ${pct(a.ret)}`,
    `• *Cost per lead:* ${money(a.cpl)}  (${pl(c.submitted, 'lead')})`,
    `• *Cost per call:* ${money(a.cpcall)}  (${pl(c.booked, 'call')})`,
    `• ⭐ *Cost per qualified call:* ${money(a.cpq)}  (${int(c.qualified)} qualified)`,
  ];
  if (!m.configured) adLines.push('_Meta isn’t connected yet, so ad numbers are blank._');
  else if (m.error) adLines.push(`_Meta error: ${esc(m.error)}_`);
  blocks.push(section('📣 *Ad metrics*\n' + adLines.join('\n')));

  /* ---- Revenue: cash collected yesterday + month so far, ROAS over the last 30 days ---- */
  const monthFrom = y.to.slice(0, 8) + '01', from30 = addDays(y.to, -29);
  const [cDay, cMonth, c30, m30] = await Promise.all([
    cashCollected(sql, y.from, y.to), cashCollected(sql, monthFrom, y.to), cashCollected(sql, from30, y.to), metaInsights(sql, from30, y.to),
  ]);
  const monthName = new Date(y.to + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const spend30 = ok(m30) ? m30.spend : null;
  const roas30 = c30.cash != null && spend30 ? c30.cash / spend30 : null;
  const paid = (x) => (x.source === 'stripe' && x.payments != null ? `  (${pl(x.payments, 'payment')})` : '');
  const revLines = [
    `• *Cash collected yesterday:* ${money(cDay.cash)}${paid(cDay)}`,
    `• *Cash collected in ${monthName} so far:* ${money(cMonth.cash)}${paid(cMonth)}`,
    `• ⭐ *ROAS, last 30 days:* ${roas30 != null ? roas30.toFixed(2) + 'x' : '–'}  (${money(c30.cash)} cash ÷ ${money(spend30)} ad spend)`,
  ];
  const cErr = cDay.error || cMonth.error || c30.error;
  revLines.push(cErr ? `_Stripe error: ${esc(cErr)}_` : cDay.source === 'stripe' ? '_From Stripe: successful payments minus refunds._' : '_From the closers’ “Cash collected today” numbers (Stripe isn’t connected)._');
  blocks.push(section('💵 *Revenue*\n' + revLines.join('\n')));

  /* ---- Top 3 ads by cost per qualified call (Meta spend matched to utm_content = ad name) ---- */
  const metaAds = (mAds.ads || []).map((x) => ({ ...x, ...(site[x.name] || { leads: 0, calls: 0, qualified: 0 }) }));
  const ranked = metaAds.filter((x) => x.qualified > 0).map((x) => ({ ...x, cpq: x.spend / x.qualified }))
    .sort((p, q) => p.cpq - q.cpq).slice(0, 3);
  const medals = ['🥇', '🥈', '🥉'];
  blocks.push(section('🏆 *Top 3 ads by cost per qualified call*\n' + (ranked.length
    ? ranked.map((x, i) => `${medals[i]} *${esc(x.name)}*: ${x.qualified} qualified call${x.qualified === 1 ? '' : 's'} at ${money(x.cpq)} each (${money(x.spend)} spend)`).join('\n')
    : 'No ad produced a qualified call yesterday.')));
  blocks.push(divider);

  /* ---- Funnel metrics ---- */
  const s = f.summary;
  if (!s.visits) {
    blocks.push(section('🧭 *Funnel metrics*\nNo visits were recorded.'));
  } else {
    const vb = ratio(s.booked, s.visits), play = ratio(s.plays, s.visits), clk = ratio(s.clickers, s.visits);
    const comp = ratio(s.submitted, s.formStarted), sb = ratio(s.booked, s.submitted);
    const n = (v) => int(v);
    blocks.push(section('🧭 *Funnel metrics*\n' + [
      `• ⭐ *Visit → booked call:* ${pct(vb, 2)}  (${n(s.booked)} of ${n(s.visits)})${kpi(vb, KPI.visitBooked)}`,
      `• *Page visits:* ${n(s.visits)}`,
      `• *VSL play rate:* ${pct(play)}  (${n(s.plays)} pressed play)${kpi(play, KPI.play)}`,
      `• *VSL engagement:* ${pct(s.engagement)}${kpi(s.engagement, KPI.engagement)}`,
      `• *Button click rate:* ${pct(clk)}  (${n(s.clickers)} clicked)`,
      `• *Form completion:* ${pct(comp)}  (${n(s.submitted)} of ${n(s.formStarted)} who started)`,
      `• *Calls booked:* ${n(s.booked)}  (${pct(sb)} of submits booked)${kpi(sb, KPI.submitBooked)}`,
    ].join('\n')));
  }
  blocks.push(divider);

  /* ---- Where people left the form ---- */
  const rows = f.steps, N = STEP_NAMES.length;
  const sum = (fn) => rows.reduce((t, r) => t + (fn(r) ? r.n : 0), 0);
  const formLines = STEP_NAMES.map((name, i) => {
    const step = i + 1;
    const reached = sum((r) => r.submitted || r.step >= step);
    const left = step < N ? sum((r) => !r.submitted && r.step === step) : sum((r) => !r.submitted && r.step >= step);
    return `Q${step} ${esc(name)}: *${left}* left of ${reached} (${pct(ratio(left, reached))})`;
  });
  const calReached = sum((r) => r.submitted && !r.noCalendar), calLeft = sum((r) => r.submitted && !r.noCalendar && !r.booked);
  formLines.push(`Calendar (submitted, didn’t book): *${calLeft}* of ${calReached} (${pct(ratio(calLeft, calReached))})`);
  blocks.push(section('🚪 *Where people left the form*\n' + formLines.join('\n')));

  /* ---- VSL watch time ---- */
  const w = f.vsl.watched, plays = w.reduce((t, r) => t + r[1], 0), dur = f.vsl.duration;
  if (!plays) {
    blocks.push(section('🎬 *VSL watch time*\nNo VSL plays with second-by-second tracking yesterday.'));
  } else {
    const avg = w.reduce((t, r) => t + r[0] * r[1], 0) / plays;
    const at = (share) => pct(ratio(w.reduce((t, r) => t + (r[0] >= share * dur ? r[1] : 0), 0), plays), 0);
    blocks.push(section('🎬 *VSL watch time*\n' + [
      `${int(plays)} play${plays === 1 ? '' : 's'} · average watched ${mmss(avg)}${dur ? ` of ${mmss(dur)}` : ''}`,
      dur ? `Still watching at 25%: *${at(0.25)}* · 50%: *${at(0.5)}* · 75%: *${at(0.75)}* · 95%: *${at(0.95)}*` : '',
    ].filter(Boolean).join('\n')));
  }

  /* ---- Button clicks ---- */
  blocks.push(section('👆 *Button clicks*\n' + BUTTONS.map(([k, label]) => {
    const n = f.buttons[k] || 0;
    return `${esc(label)}: *${n}* (${pct(ratio(n, s.visits))})`;
  }).join('\n')));

  /* ---- By ad (Meta) ---- */
  if (metaAds.length) {
    const top = metaAds.slice().sort((p, q) => q.spend - p.spend).slice(0, 8);
    blocks.push(section('💸 *By ad (Meta)*\n' + top.map((x) =>
      `*${esc(x.name)}*: ${money(x.spend)} · freq ${freq(x.frequency)} · CTR ${pct(ratio(x.linkClicks, x.impressions), 2)} · hook ${pct(ratio(x.views3s, x.impressions))} · ${pl(x.leads, 'lead')} · ${pl(x.calls, 'call')} · ${x.qualified} qualified · ${money(ratio(x.spend, x.calls))}/call`
    ).join('\n')));
  }

  /* ---- By ad / source (site) ---- */
  if (f.bySource.length) {
    blocks.push(section('🔗 *By ad / source (site)*\n' + f.bySource.slice(0, 10).map((r) =>
      `*${esc(r.channel)}*: ${pl(r.visits, 'visit')} · ${pl(r.submitted, 'submit')} · ${int(r.booked)} booked`
    ).join('\n')));
  }

  /* ---- Warnings ---- */
  const warns = [];
  for (const x of metaAds) if (x.frequency != null && x.frequency > WARN_FREQUENCY) warns.push(`🔁 *${esc(x.name)}*: frequency *${freq(x.frequency)}* (above ${WARN_FREQUENCY})`);
  if (!metaAds.length && a.freq != null && a.freq > WARN_FREQUENCY) warns.push(`🔁 Ad account frequency *${freq(a.freq)}* (above ${WARN_FREQUENCY})`);
  if (a.cpl != null && a.cpl > WARN_CPL) warns.push(`💰 Cost per lead *${money(a.cpl)}* (above ${money(WARN_CPL)})`);
  else if (a.spend > WARN_CPL && !c.submitted) warns.push(`💰 ${money(a.spend)} spent and *no leads* (cost per lead above ${money(WARN_CPL)})`);
  blocks.push(divider);
  blocks.push(section('⚠️ *Warnings*\n' + (warns.length ? warns.join('\n') : '✅ Nothing to flag: every ad’s frequency is 1.5 or under and cost per lead is under $200.')));

  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text:
    `✅ hit KPI · ❌ missed KPI. Days run midnight to midnight New York time; Meta uses the ad account’s time zone. Full dashboard: <${DASHBOARD_URL}|propertyhsu.com/dashboard>` }] });

  return { text: `Daily metrics: ${day}`, blocks };
}
