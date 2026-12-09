import { neon } from '@neondatabase/serverless';
import { HttpError } from './http.js';

let client, ready;

export async function db() {
  if (!client) {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
    if (!url) throw new HttpError(503, 'Database not connected. Add a Neon database to this project in Vercel (Storage tab), then redeploy.');
    client = neon(url);
  }
  if (!ready) ready = ensureSchema(client).catch((e) => { ready = null; throw e; });
  await ready;
  return client;
}

async function ensureSchema(sql) {
  await sql.query(`create table if not exists visits (
    id text primary key,
    visitor_id text,
    created_at timestamptz not null default now(),
    device text,
    source text,
    campaign text,
    ad text,
    referrer text,
    path text,
    vsl_played boolean not null default false,
    vsl_max real not null default 0,
    vsl_dur real not null default 0,
    buttons text[] not null default '{}',
    form_started boolean not null default false,
    form_step int not null default 0,
    submitted boolean not null default false,
    booked boolean not null default false,
    booked_at timestamptz
  )`);
  await sql.query(`create index if not exists visits_created_at on visits (created_at)`);
  // true when the form ended without the calendar (e.g. "can't afford that level of investment")
  await sql.query(`alter table visits add column if not exists no_calendar boolean not null default false`);
  await sql.query(`create table if not exists leads (
    id bigserial primary key,
    visit_id text unique,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    status text not null default 'partial',
    name text,
    email text,
    phone text,
    sms_consent boolean,
    booked boolean not null default false,
    answers jsonb not null default '{}',
    source text,
    campaign text,
    ad text
  )`);
  await sql.query(`create index if not exists leads_updated_at on leads (updated_at)`);
  await sql.query(`alter table leads add column if not exists score int`);
  await sql.query(`alter table leads add column if not exists device text`);
  await sql.query(`alter table leads add column if not exists form_seconds int`);
  await sql.query(`alter table leads add column if not exists dropoff_sent boolean not null default false`);
  await sql.query(`alter table leads add column if not exists close_id text`);
  // Confirmation page: one row per page view (per tab), and seconds watched per video.
  await sql.query(`create table if not exists precall_views (
    id text primary key,
    lead_visit text,
    device text,
    created_at timestamptz not null default now()
  )`);
  await sql.query(`create index if not exists precall_views_created_at on precall_views (created_at)`);
  await sql.query(`create table if not exists precall_watch (
    view_id text not null,
    video_id text not null,
    watched real not null default 0,
    dur real not null default 0,
    updated_at timestamptz not null default now(),
    primary key (view_id, video_id)
  )`);
  // Sales team page: reps, their daily KPI numbers + checklist, the hourly call calendar, handoffs.
  await sql.query(`create table if not exists sales_reps (
    id bigserial primary key,
    name text not null,
    role text not null,
    goals jsonb not null default '{}',
    checklist jsonb,
    active boolean not null default true,
    created_at timestamptz not null default now()
  )`);
  await sql.query(`create table if not exists sales_rep_days (
    rep_id bigint not null,
    day date not null,
    executed jsonb not null default '{}',
    checked jsonb not null default '{}',
    updated_at timestamptz not null default now(),
    primary key (rep_id, day)
  )`);
  await sql.query(`create table if not exists sales_slots (
    day date not null,
    hour int not null,
    data jsonb not null default '{}',
    updated_at timestamptz not null default now(),
    primary key (day, hour)
  )`);
  await sql.query(`create table if not exists sales_handoffs (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    data jsonb not null
  )`);
  // Handoffs written from a call recording: the transcript and the sections the AI wrote (no audio is kept).
  await sql.query(`create table if not exists sales_calls (
    id bigserial primary key,
    created_at timestamptz not null default now(),
    file_name text,
    transcript text,
    fields jsonb
  )`);
  // Calls booked in Calendly (synced by lib/calendly.js); `data` holds the team's ticks for the call.
  await sql.query(`create table if not exists calendly_events (
    uri text primary key,
    start_time timestamptz not null,
    end_time timestamptz,
    day date not null,
    hour int not null,
    minute int not null default 0,
    event_name text,
    status text,
    host text,
    cal_updated text,
    invitee_name text,
    invitee_email text,
    invitee_phone text,
    answers jsonb,
    rescheduled boolean not null default false,
    data jsonb not null default '{}'
  )`);
  await sql.query(`create index if not exists calendly_events_day on calendly_events (day)`);
  await sql.query(`create index if not exists calendly_events_start on calendly_events (start_time)`);
  await sql.query(`create table if not exists kv (
    key text primary key,
    value jsonb,
    updated_at timestamptz not null default now()
  )`);
  // One time: the calendar switched from Eastern to Central hours, so move saved rows back an hour.
  const [first] = await sql.query(
    `insert into kv (key, value) values ('sales-slots-central', 'true') on conflict (key) do nothing returning key`);
  if (first) {
    await sql.query(`update sales_slots set hour = hour + 100`);
    await sql.query(`update sales_slots set day = case when hour = 100 then day - 1 else day end,
                                            hour = case when hour = 100 then 23 else hour - 101 end`);
  }
}
