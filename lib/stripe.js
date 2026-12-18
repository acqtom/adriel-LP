// Cash collected from Stripe (successful charges minus refunds), for the dashboard's revenue + ROAS.
// Needs STRIPE_SECRET_KEY: a restricted key with read access to Charges is enough.
import { ctMidnight } from './calendly.js';

const TTL_MS = 10 * 60 * 1000;
export const stripeConnected = () => !!process.env.STRIPE_SECRET_KEY;

function nextDay(day) {
  const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// from/to are Central-time dates (inclusive).
export async function stripeCash(sql, from, to) {
  if (!stripeConnected()) return { connected: false };
  const key = `stripe-cash:${from}:${to}`;
  const [cached] = await sql.query(`select value, updated_at from kv where key = $1`, [key]);
  if (cached && Date.now() - new Date(cached.updated_at).getTime() < TTL_MS) return cached.value;

  const gte = Math.floor(ctMidnight(from).getTime() / 1000);
  const lt = Math.floor(ctMidnight(nextDay(to)).getTime() / 1000);
  try {
    let cents = 0, payments = 0, after = null;
    const currencies = new Set();
    for (let page = 0; page < 50; page++) {
      const qs = new URLSearchParams({ limit: '100', 'created[gte]': String(gte), 'created[lt]': String(lt) });
      if (after) qs.set('starting_after', after);
      const r = await fetch(`https://api.stripe.com/v1/charges?${qs}`, {
        headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(`Stripe: ${j.error?.message || 'error ' + r.status}`);
      for (const c of j.data || []) {
        if (c.status !== 'succeeded' || !c.paid) continue;
        const net = (c.amount_captured ?? c.amount) - (c.amount_refunded || 0);
        if (net <= 0) continue;
        cents += net; payments++; currencies.add(c.currency);
      }
      if (!j.has_more || !j.data?.length) break;
      after = j.data[j.data.length - 1].id;
    }
    const value = { connected: true, cash: cents / 100, payments, currencies: [...currencies] };
    await sql.query(
      `insert into kv (key, value, updated_at) values ($1, $2, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, JSON.stringify(value)]);
    return value;
  } catch (e) {
    console.error('Stripe cash failed:', e.message);
    return cached ? { ...cached.value, stale: true, error: e.message } : { connected: true, error: e.message };
  }
}

// Cash collected for a range: Stripe when connected, otherwise the closers' "Cash collected today" entries.
export async function cashCollected(sql, from, to) {
  const st = await stripeCash(sql, from, to);
  if (st.connected) return st.error && st.cash == null ? { source: 'stripe', cash: null, error: st.error } : { source: 'stripe', cash: st.cash, payments: st.payments };
  const [r] = await sql.query(
    `select coalesce(sum(case when jsonb_typeof(executed->'cash') = 'number' then (executed->>'cash')::numeric end), 0) as cash
     from sales_rep_days where day between $1 and $2`, [from, to]);
  return { source: 'closers', cash: Number(r?.cash || 0) };
}
