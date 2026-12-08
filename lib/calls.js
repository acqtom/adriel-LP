// Handoff call recordings: the dashboard uploads the recording straight to Vercel Blob (private),
// Deepgram transcribes it, Claude writes the handoff sections from the transcript,
// and the recording is attached to the handoff in Slack.
// Needs in Vercel: a private Blob store (BLOB_READ_WRITE_TOKEN), DEEPGRAM_API_KEY, ANTHROPIC_API_KEY.
// Optional: SLACK_BOT_TOKEN + SLACK_HANDOFF_CHANNEL to put the audio file itself in Slack.
import Anthropic from '@anthropic-ai/sdk';
import { handleUpload } from '@vercel/blob/client';
import { get } from '@vercel/blob';
import { HttpError } from './http.js';

const MAX_BYTES = 300 * 1024 * 1024;
const AUDIO_TYPES = ['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/wav',
  'audio/x-wav', 'audio/wave', 'audio/webm', 'audio/ogg', 'audio/flac', 'video/mp4', 'video/webm', 'video/quicktime'];

function need(name, what) {
  if (!process.env[name]) throw new HttpError(400, `${what} isn't set up yet. Add ${name} in Vercel, then redeploy.`);
}

/* ---------- 1. upload token for the browser ---------- */
export async function uploadToken(req, body) {
  need('BLOB_READ_WRITE_TOKEN', 'Recording storage');
  return handleUpload({
    request: req, body,
    onBeforeGenerateToken: async (pathname) => {
      if (!pathname.startsWith('handoff-calls/')) throw new HttpError(400, 'Bad upload path');
      return { allowedContentTypes: AUDIO_TYPES, maximumSizeInBytes: MAX_BYTES, addRandomSuffix: true };
    },
  });
}

async function recordingBytes(url) {
  const r = await get(url, { access: 'private' });
  if (!r || r.statusCode !== 200) throw new HttpError(404, 'The recording upload could not be found');
  return { bytes: Buffer.from(await new Response(r.stream).arrayBuffer()), type: r.blob.contentType || 'audio/mpeg' };
}
export async function recordingStream(url) {
  const r = await get(url, { access: 'private' });
  if (!r || r.statusCode !== 200) return null;
  return r;
}

/* ---------- 2. transcription (Deepgram) ---------- */
async function transcribe(bytes, type) {
  need('DEEPGRAM_API_KEY', 'Transcription');
  const r = await fetch('https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&diarize=true&paragraphs=true&language=en', {
    method: 'POST',
    headers: { Authorization: 'Token ' + process.env.DEEPGRAM_API_KEY, 'Content-Type': type },
    body: bytes,
    signal: AbortSignal.timeout(200000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(502, `Transcription failed (${r.status}): ${j.err_msg || j.reason || 'unknown error'}`);
  const alt = j.results?.channels?.[0]?.alternatives?.[0] || {};
  const text = (alt.paragraphs?.transcript || alt.transcript || '').trim();
  if (!text) throw new HttpError(422, "No speech was found in that recording");
  return text;
}

/* ---------- 3. handoff sections (Claude) ---------- */
const FIELDS = {
  struggle: 'Main struggle',
  experience: 'Experience',
  whyNow: 'Why now?',
  qualification: 'Qualification',
  redFlags: 'Red flags',
};
const SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(Object.keys(FIELDS).map((k) => [k, { type: 'string' }])),
  required: Object.keys(FIELDS),
  additionalProperties: false,
};
const SYSTEM = `You write sales handoff notes for Investor's Blueprint, Adriel Hsu's real estate development mentorship (property development: building on land and lots, new builds, value-add projects).
A setter has just spoken to a prospect and booked them a strategy call with a closer. From the call transcript, write the handoff the closer reads right before that call.

Write each section in plain, short sentences (1 to 4 lines), in the prospect's own terms, quoting a few of their words where it helps. Only use what was said on the call: if something wasn't covered, write "Not covered on the call".
- struggle: Main struggle. What's stopping them now, in their own words.
- experience: Experience. Their real estate background so far (deals, flips, rentals, builds, land owned, day job if relevant).
- whyNow: Why now? Why they want help now; any deadline, trigger event or timeline.
- qualification: Qualification. Capital available for a project, whether they can invest $7K–$12K in the mentorship, how they'd pay, and whether they're the decision maker (spouse or partner involved?).
- redFlags: Red flags. Anything the closer should be ready for: money worries, spouse not on board, shopping around, unrealistic expectations, skepticism, past bad experiences with coaching. Write "None" if there were none.
The transcript labels speakers as Speaker 0, Speaker 1 and so on; work out which one is the prospect from context.`;

async function writeHandoff(transcript, ctx) {
  need('ANTHROPIC_API_KEY', 'The AI handoff writer');
  const client = new Anthropic();
  const header = [ctx.name && `Prospect: ${ctx.name}`, ctx.bucket && `Lead bucket chosen by the setter: ${ctx.bucket}`].filter(Boolean).join('\n');
  const stream = client.beta.messages.stream({
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    system: SYSTEM,
    messages: [{ role: 'user', content: `${header ? header + '\n\n' : ''}<transcript>\n${transcript}\n</transcript>` }],
  });
  let msg;
  try { msg = await stream.finalMessage(); }
  catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new HttpError(502, 'The Anthropic API key was refused. Check ANTHROPIC_API_KEY in Vercel.');
    if (e instanceof Anthropic.RateLimitError) throw new HttpError(503, 'The AI is busy right now. Try again in a minute.');
    if (e instanceof Anthropic.APIError) throw new HttpError(502, `The AI handoff writer failed (${e.status ?? 'network'}). Try again.`);
    throw e;
  }
  if (msg.stop_reason === 'refusal') throw new HttpError(422, "The AI couldn't write this handoff. Fill it in by hand.");
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  let out;
  try { out = JSON.parse(text); } catch { throw new HttpError(502, 'The AI reply was cut off. Try again.'); }
  return Object.fromEntries(Object.keys(FIELDS).map((k) => [k, String(out[k] || '').trim()]));
}

/* ---------- the whole thing ---------- */
// input: { recording: blob url, fileName } or { transcript: text }
export async function analyzeCall(sql, input, ctx) {
  let transcript = input.transcript, recording = null;
  if (!transcript) {
    if (!/^https:\/\/[a-z0-9.-]+\.blob\.vercel-storage\.com\//i.test(input.recording || '')) throw new HttpError(400, 'Upload the recording first');
    recording = input.recording;
    const { bytes, type } = await recordingBytes(recording);
    transcript = await transcribe(bytes, type);
  }
  transcript = String(transcript).slice(0, 400000);
  const fields = await writeHandoff(transcript, ctx);
  const [row] = await sql.query(
    `insert into sales_calls (recording, file_name, transcript, fields) values ($1, $2, $3, $4::jsonb) returning id`,
    [recording, input.fileName || null, transcript, JSON.stringify(fields)]);
  return { callId: Number(row.id), fields, hasRecording: !!recording };
}

/* ---------- Slack: the audio file itself (needs a bot token) ---------- */
export const slackFilesConnected = () => !!(process.env.SLACK_BOT_TOKEN && process.env.SLACK_HANDOFF_CHANNEL);

async function slackApi(method, body, form) {
  const r = await fetch('https://slack.com/api/' + method, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.SLACK_BOT_TOKEN,
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8',
    },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(`Slack ${method}: ${j.error || r.status}`);
  return j;
}

export async function postRecordingToSlack(call, prospect) {
  const { bytes } = await recordingBytes(call.recording);
  const ext = (/\.([a-z0-9]{2,5})$/i.exec(call.file_name || '') || [, 'mp3'])[1].toLowerCase();
  const filename = `Call - ${prospect}.${ext}`.replace(/[\\/:*?"<>|]/g, '');
  const up = await slackApi('files.getUploadURLExternal', { filename, length: String(bytes.length) }, true);
  const r = await fetch(up.upload_url, { method: 'POST', body: bytes, signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`Slack file upload: ${r.status}`);
  await slackApi('files.completeUploadExternal', {
    files: [{ id: up.file_id, title: `Call recording: ${prospect}` }],
    channel_id: process.env.SLACK_HANDOFF_CHANNEL,
    initial_comment: `🎧 Call recording for *${prospect}*'s handoff`,
  });
}
