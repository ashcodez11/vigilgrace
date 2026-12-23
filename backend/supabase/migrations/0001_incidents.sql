-- VigilGrace — incident timeline schema.
--
-- STATUS: NOT APPLIED. No Supabase project or credentials exist in this
-- environment. This file is the schema that
-- backend/server/src/persistence/supabase.js mirrors into; it has not been run
-- against a live database and nothing in this repository claims it has.
--
-- AUTH MODEL — read this before changing the policies
-- ---------------------------------------------------
-- VigilGrace does NOT use Supabase Auth. Accounts, sessions and scrypt password
-- hashes live in the Node backend's own store, and the mobile app never talks to
-- Supabase directly: it calls the Node API, which mirrors server-side with the
-- service-role key.
--
-- Therefore `user_id` is the backend's user id, and it is deliberately NOT a
-- foreign key to `auth.users` — that column would never match, and a policy
-- comparing `auth.uid()` to it would silently deny every row while looking like
-- protection. RLS is enabled with NO client policies: anon and authenticated are
-- denied everything, and only the service-role key (which bypasses RLS) writes.
--
-- If Supabase Auth is ever adopted, add `using (auth.uid() = user_id)` policies
-- and a real FK in a new migration — do not relax these tables in place.
--
-- Apply with:  supabase db push   (or)   psql "$DATABASE_URL" -f 0001_incidents.sql

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- incidents: one row per emergency. `id` is the alertId generated on-device, so
-- a client retry cannot create a second incident for one panic.
-- ---------------------------------------------------------------------------
create table if not exists public.incidents (
  id                  uuid primary key,
  user_id             uuid not null,
  trigger              text not null default 'manual'
                        check (trigger in ('manual', 'shake', 'voice', 'test')),
  status               text not null default 'created',
  delivery_mode        text,
  -- Location is stored only when a fix was actually obtained. Null is
  -- meaningful: it means the device had no location, not that it was lost.
  location_lat         double precision,
  location_lng         double precision,
  location_accuracy_m  double precision,
  location_captured_at timestamptz,
  location_source      text check (location_source in ('current', 'last-known')),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create index if not exists incidents_user_created_idx
  on public.incidents (user_id, created_at desc);

-- ---------------------------------------------------------------------------
-- incident_events: append-only timeline. `id` is the client-generated event id,
-- which is what makes mirroring idempotent (on_conflict=id, ignore duplicates).
-- ---------------------------------------------------------------------------
create table if not exists public.incident_events (
  id           text primary key,
  incident_id  uuid not null references public.incidents (id) on delete cascade,
  user_id      uuid not null,
  type         text not null
                 check (type in (
                   'incident.created',
                   'incident.countdown_started',
                   'incident.cancelled',
                   'incident.dispatch_attempted',
                   'incident.accepted',
                   'incident.failed',
                   'location.captured',
                   'location.unavailable',
                   'channel.result',
                   'dialer.opened',
                   'evidence.recorded'
                 )),
  occurred_at  timestamptz not null,
  channel      text check (channel in ('sms', 'call', 'push', 'webhook')),
  status       text check (status in (
                 'queued', 'attempted', 'provider_accepted', 'delivered',
                 'failed', 'simulated', 'skipped'
               )),
  contact_id   text,
  provider_ref text,
  detail       text,
  meta         jsonb not null default '{}'::jsonb,
  received_at  timestamptz not null default now(),

  -- `delivered` is the only claim that requires proof. Without a provider
  -- reference the honest ceiling is provider_accepted; enforce it in the schema
  -- so a buggy client cannot overstate delivery.
  constraint delivered_requires_provider_ref
    check (status is distinct from 'delivered' or provider_ref is not null),

  -- A status without a channel (and vice versa) is meaningless.
  constraint channel_status_paired
    check ((channel is null) = (status is null))
);

create index if not exists incident_events_incident_idx
  on public.incident_events (incident_id, occurred_at);
create index if not exists incident_events_user_idx
  on public.incident_events (user_id, occurred_at desc);

-- ---------------------------------------------------------------------------
-- Row Level Security: deny-by-default for every client role.
--
-- RLS is enabled and NO policies are created. That means anon and authenticated
-- can read and write nothing; only the service-role key (server-side) can. This
-- is the correct posture while the backend is the sole writer — a policy that
-- pretended to authorise clients while the app never touches these tables would
-- be decoration, not protection.
-- ---------------------------------------------------------------------------
alter table public.incidents        enable row level security;
alter table public.incident_events  enable row level security;

-- No update/delete policies and no client insert policies on purpose: the
-- timeline is immutable to clients. Retention/deletion runs server-side.

comment on table public.incidents is
  'Mirror of VigilGrace emergencies. Written only by the Node backend (service role).';
comment on table public.incident_events is
  'Append-only incident timeline. Client event ids are the idempotency keys.';
