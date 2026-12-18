// Handoff from a call recording, on free tiers:
//  1. The browser shrinks the recording (16 kHz mono) and sends it here in ~2 minute pieces
//     (each under Vercel's 4.5 MB request limit). Groq's free Whisper turns each piece into text.
//  2. Google Gemini (free tier) writes the five handoff sections from the full transcript.
// Nothing is stored except the transcript and the sections (sales_calls).
// Needs in Vercel: GROQ_API_KEY (console.groq.com), GEMINI_API_KEY (aistudio.google.com).
// Optional GEMINI_MODEL (default gemini-flash-latest).
import { HttpError } from './http.js';

export const callsConnected = () => ({ transcription: !!process.env.GROQ_API_KEY, ai: !!process.env.GEMINI_API_KEY });

function need(name, what) {
  if (!process.env[name]) throw new HttpError(400, `${what} isn't set up yet. Add ${name} in Vercel, then redeploy.`);
}

/* ---------- 1. one piece of audio -> text (Groq Whisper) ---------- */
export async function transcribePiece(audio, prompt) {
  need('GROQ_API_KEY', 'Transcription');
  if (!audio?.length) throw new HttpError(400, 'Empty audio');
  const fd = new FormData();
  fd.append('file', new Blob([audio], { type: 'audio/wav' }), 'piece.wav');
  fd.append('model', 'whisper-large-v3-turbo');
  fd.append('language', 'en');
  fd.append('response_format', 'json');
  // The end of the previous piece, so words cut at the join read on naturally.
  if (prompt) fd.append('prompt', String(prompt).slice(-600));
  const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY }, body: fd,
    signal: AbortSignal.timeout(60000),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 429) {
    const e = new HttpError(429, 'Transcription is busy (free plan limit). Retrying…');
    e.retryAfter = Math.min(120, Number(r.headers.get('retry-after')) || 20);
    throw e;
  }
  if (r.status === 401) throw new HttpError(502, 'Groq refused the key. Check GROQ_API_KEY in Vercel.');
  if (!r.ok) throw new HttpError(502, `Transcription failed (${r.status}): ${j.error?.message || 'unknown error'}`);
  return String(j.text || '').trim();
}

/* ---------- 2. transcript -> handoff sections (Gemini) ---------- */
const FIELDS = ['struggle', 'experience', 'whyNow', 'qualification', 'redFlags'];
const PROMPT = `You write sales handoff notes for Investor's Blueprint, Adriel Hsu's real estate development mentorship (property development: building on land and lots, new builds, value-add projects).
A setter has just spoken to a prospect and booked them a strategy call with a closer. From the call transcript below, write the handoff the closer reads right before that call.

Make it in depth: the closer should walk into the call knowing this person. Write each section as a few short plain-English sentences or dash bullets (as much detail as the call gave, up to about 8 lines), in the prospect's own terms, quoting their exact words where it helps. Include specifics: numbers, places, dates, names of people involved. Only use what was said on the call: if something wasn't covered, write "Not covered on the call".
- struggle: Main struggle. What they're struggling with and why they aren't reaching their goals: why aren't they already successful in real estate, and what's stopping them from getting there?
- experience: Experience. What they've done so far in real estate (deals, flips, rentals, builds, land owned), their current experience level and where they're at right now (including day job if relevant).
- whyNow: Why now? Why it matters that they get started now: the reasons they'd get started today (deadlines, trigger events, what waiting would cost them, timeline).
- qualification: Qualification. The money they have to put towards this: their total capital available for a project, and what they can invest in the mentorship itself ($10K–$20K: can they, and how would they pay?). Also note whether they're the decision maker (spouse or partner involved?).
- redFlags: Red flags. Anything the closer should be ready for: money worries, spouse not on board, shopping around, unrealistic expectations, skepticism, past bad experiences with coaching. Write "None" if there were none.
The transcript has no speaker labels; work out who is the setter and who is the prospect from context.`;

async function writeHandoff(transcript, ctx) {
  need('GEMINI_API_KEY', 'The AI handoff writer');
  const model = process.env.GEMINI_MODEL || 'gemini-flash-latest';
  const header = [ctx.name && `Prospect: ${ctx.name}`, ctx.bucket && `Lead bucket chosen by the setter: ${ctx.bucket}`].filter(Boolean).join('\n');
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: `${PROMPT}\n\n${header}\n\n<transcript>\n${transcript}\n</transcript>` }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: { type: 'OBJECT', properties: Object.fromEntries(FIELDS.map((k) => [k, { type: 'STRING' }])), required: FIELDS, propertyOrdering: FIELDS },
      },
    }),
    signal: AbortSignal.timeout(240000),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 429) throw new HttpError(429, 'The AI is busy (free plan limit). Try again in a minute.');
  if (r.status === 400 && /api key/i.test(j.error?.message || '')) throw new HttpError(502, 'Google refused the key. Check GEMINI_API_KEY in Vercel.');
  if (!r.ok) throw new HttpError(502, `The AI handoff writer failed (${r.status}): ${j.error?.message || 'unknown error'}`);
  const text = (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  let out;
  try { out = JSON.parse(text); } catch { throw new HttpError(502, "The AI couldn't write this handoff. Try again, or fill it in by hand."); }
  return Object.fromEntries(FIELDS.map((k) => [k, String(out[k] || '').trim()]));
}

export async function analyzeCall(sql, transcript, ctx, fileName) {
  transcript = String(transcript || '').trim().slice(0, 400000);
  if (!transcript) throw new HttpError(422, 'No speech was found in that recording');
  const fields = await writeHandoff(transcript, ctx);
  const [row] = await sql.query(
    `insert into sales_calls (file_name, transcript, fields) values ($1, $2, $3::jsonb) returning id`,
    [fileName || null, transcript, JSON.stringify(fields)]);
  return { callId: Number(row.id), fields };
}

// Raw request body (the audio piece arrives as application/octet-stream).
export async function rawBody(req, max = 4.4 * 1024 * 1024) {
  if (Buffer.isBuffer(req.body)) return req.body;
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new HttpError(413, 'Audio piece too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}
