// Forwards applications and page visits to the outside portal (browser -> here -> portal).
// PORTAL_FORM_KEY is only ever read here, so it never reaches the browser.
import { handle, json, readBody, str } from '../lib/http.js';

const PORTAL_URL = 'https://portal.inevitableacq.com/api/apply';
const TIMEOUT_MS = 8000;

// Phone numbers never go to the portal (see the privacy policy). The phone question itself stays in the
// answers, with this in place of the number, so the portal can still see who got past it.
const PHONE_ANSWER = 'Provided';
const answerFor = (q, a) => (a && /phone/i.test(q) ? PHONE_ANSWER : a);

// Copies a flat { text: text } object, dropping anything else and capping its size.
function textMap(o, maxKeys, maxKey, maxVal) {
  const out = {};
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const [k, v] of Object.entries(o).slice(0, maxKeys)) {
    if (typeof v === 'string' && k) out[k.slice(0, maxKey)] = v.slice(0, maxVal);
  }
  return out;
}

// [{ q, a }, ...] in form order, for the "answered" event.
function answerList(list) {
  return (Array.isArray(list) ? list : []).slice(0, 50)
    .filter((x) => x && typeof x.q === 'string' && typeof x.a === 'string' && x.q && x.a)
    .map((x) => ({ q: x.q.slice(0, 500), a: answerFor(x.q, x.a.slice(0, 5000)) }));
}

function sameSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

export default handle(async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
  if (!sameSite(req)) return json(res, 403, { error: 'Not allowed' });
  const b = readBody(req);
  const { id, event } = b;
  if (typeof id !== 'string' || !/^[\w-]{8,80}$/.test(id)) return json(res, 400, { error: 'Bad id' });
  if (!['started', 'answered', 'submitted', 'visit'].includes(event)) return json(res, 400, { error: 'Bad event' });
  const page = str(b.page, 4000) || '';
  if (event !== 'answered' && !/^https?:\/\//.test(page)) return json(res, 400, { error: 'Bad page' });

  const answered = event === 'answered' ? answerList(b.answers) : null;
  if (answered && !answered.length) return json(res, 400, { error: 'No answers' });

  const body = event === 'visit'
    ? { id, event, page, params: textMap(b.params, 50, 200, 2000) }
    : answered
    // email, name and phone only once they've been typed (undefined is left out of the JSON)
    ? { id, event, answers: answered, email: str(b.email, 200) || undefined, name: str(b.name, 120) || undefined }
    : { id, event, email: str(b.email, 200) || '', name: str(b.name, 120) || '',
        answers: Object.fromEntries(Object.entries(textMap(b.answers, 50, 500, 5000)).map(([q, a]) => [q, answerFor(q, a)])), page };

  // The visitor's page never waits on this. A portal problem is logged and goes no further.
  let ok = false;
  if (!process.env.PORTAL_FORM_KEY) console.error('Portal: PORTAL_FORM_KEY is not set', event, id);
  else {
    try {
      const r = await fetch(PORTAL_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-portal-form-key': process.env.PORTAL_FORM_KEY },
        body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await r.text();
      try { ok = r.ok && JSON.parse(text).ok === true; } catch { /* not JSON */ }
      if (!ok) console.error('Portal rejected', event, id, r.status, text.slice(0, 300));
    } catch (e) { console.error('Portal call failed', event, id, e.message); }
  }
  json(res, 200, { ok });
});
