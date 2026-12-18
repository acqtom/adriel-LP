// Lead score out of 10: can they invest, capital for the project, and how many minutes of the VSL they watched.
// ("Which situation" and "why now" are not scored.) Adjust the points here; Slack, Close and the dashboard use these rules.
export const MAX_SCORE = 10;

const INVESTMENT = {
  'Yes, I have the resources to pay in full': 3,
  "I'd need to split it up into 12-24 payments": 2,
  "I can't afford that level of investment right now": 0,
};
const CANT_AFFORD = "I can't afford that level of investment right now";
const CAPITAL = { '$500k - $1M': 3, '$300k - $500k': 3, '$100k - $300k': 2, '$50k - $100k': 1, 'Under $50k': 0 };
// VSL: minutes watched (furthest point reached with the sound on) -> points. The highest row they reach counts.
export const VSL_POINTS = [[6, 4], [4, 3], [2, 2], [1, 1]];
const VSL_MAX = VSL_POINTS[0][1];
// Qualified: $50k+ for the project (every capital answer except "Under $50k").
const QUALIFIED_CAPITAL = ['$500k - $1M', '$300k - $500k', '$100k - $300k', '$50k - $100k'];


export function isQualifiedLead(a = {}) {
  return QUALIFIED_CAPITAL.includes(a.capital);
}

const mmss = (sec) => { sec = Math.floor(sec); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };

// vsl: { seconds, duration } watched before submitting, or null if they never pressed play.
export function scoreLead(a = {}, vsl = null) {
  const reasons = [];
  let total = 0;
  const add = (label, pts) => { total += pts; reasons.push({ label, pts }); };

  if (a.investment) add(`Can invest: ${a.investment}`, INVESTMENT[a.investment] ?? 0);
  if (a.capital) add(`Capital ${a.capital}`, CAPITAL[a.capital] ?? 0);
  const sec = vsl ? Number(vsl.seconds) || 0 : 0;
  const pts = Math.min(VSL_MAX, (VSL_POINTS.find(([min]) => sec >= min * 60) || [0, 0])[1]);
  add(!vsl ? "VSL: didn't press play" : `Watched ${mmss(sec)} of the VSL${vsl.duration > 0 ? ` (of ${mmss(vsl.duration)})` : ''}`, pts);

  const cantAfford = a.investment === CANT_AFFORD;
  const tier = cantAfford || total <= 4 ? { emoji: '🔵', name: 'Cold' }
    : total >= 8 ? { emoji: '🔥', name: 'Hot' } : { emoji: '🟠', name: 'Warm' };
  return { total, max: MAX_SCORE, reasons, tier, qualified: isQualifiedLead(a) };
}
