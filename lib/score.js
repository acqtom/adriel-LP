// Lead score out of 6: can they invest (0-3) + capital for the project (0-3). Nothing else is scored.
// Can't afford it, or under $50k capital, is always the lowest tier.
// Adjust the points here; Slack, Close and the dashboard use these rules.
export const MAX_SCORE = 6;

const INVESTMENT = {
  'Yes, I have the resources to pay in full': 3,
  "I'd need to split it up into 12-24 payments": 2,
  "I can't afford that level of investment right now": 0,
};
const CANT_AFFORD = "I can't afford that level of investment right now";
const CAPITAL = { '$500k - $1M': 3, '$300k - $500k': 3, '$100k - $300k': 2, '$50k - $100k': 1, 'Under $50k': 0 };
// Qualified: $50k+ for the project (every capital answer except "Under $50k").
const QUALIFIED_CAPITAL = ['$500k - $1M', '$300k - $500k', '$100k - $300k', '$50k - $100k'];

export function isQualifiedLead(a = {}) {
  return QUALIFIED_CAPITAL.includes(a.capital);
}

export function scoreLead(a = {}) {
  const reasons = [];
  let total = 0;
  const add = (label, pts) => { total += pts; reasons.push({ label, pts }); };

  if (a.investment) add(`Can invest: ${a.investment}`, INVESTMENT[a.investment] ?? 0);
  if (a.capital) add(`Capital ${a.capital}`, CAPITAL[a.capital] ?? 0);

  const cantAfford = a.investment === CANT_AFFORD;
  const under50k = a.capital === 'Under $50k';
  const tier = cantAfford || under50k || total <= 2 ? { emoji: '🔵', name: 'NEW LEAD' }
    : total >= 6 ? { emoji: '🔥', name: 'ULTRA QUALIFIED' }
    : total >= 5 ? { emoji: '🟢', name: 'QUALIFIED' } : { emoji: '🟠', name: 'GOOD LEAD' };
  return { total, max: MAX_SCORE, reasons, tier, qualified: isQualifiedLead(a) };
}
