-- VigilGrace — incident ownership integrity.
--
-- Apply after 0001_incidents.sql:
--   psql "$DATABASE_URL" -f backend/supabase/migrations/0002_incident_ownership.sql
--   (or paste into the Supabase SQL Editor)
--
-- WHY THIS EXISTS
-- ---------------
-- The Node backend is the sole writer and uses the service-role key, which
-- bypasses RLS. That made row-level security the only thing stopping a browser
-- or an anon key from touching these tables — and it says nothing about the
-- backend's own writes. Two failures were possible without a database-side rule:
--
--   1. `POST incidents?on_conflict=id` with `resolution=merge-duplicates`
--      UPDATES the conflicting row. A write carrying a different `user_id`
--      therefore *re-keyed* an existing emergency to another account. Every
--      later event, and every per-owner query, followed it.
--   2. `incident_events.user_id` was trusted on its own. The foreign key proved
--      the parent existed, not that the event belonged to the same account, so a
--      row could be appended to someone else's timeline.
--
-- The adapter no longer sends `user_id` in an update and scopes every update by
-- owner (see persistence/supabase.js), but an adapter-level rule is a convention:
-- it holds only while every writer remembers it. These triggers make it a
-- property of the database, including for a writer that forgets.
--
-- Both are additive. No row is rewritten, dropped or re-owned.

-- ---------------------------------------------------------------------------
-- 1. An incident's owner is immutable.
--
-- Fires on UPDATE only, and only when `user_id` actually changes, so a normal
-- status/delivery update is unaffected. `42501` (insufficient_privilege) is
-- deliberate: PostgREST surfaces it as a permission error rather than a
-- transient one, which the adapter maps to an ownership rejection instead of
-- retrying it forever.
-- ---------------------------------------------------------------------------
create or replace function public.vigilgrace_incident_owner_immutable()
returns trigger
language plpgsql
as $$
begin
  if new.user_id is distinct from old.user_id then
    raise exception
      'incident owner is immutable (incident %)', old.id
      using errcode = '42501',
            hint = 'A mirrored emergency cannot be re-keyed to another account.';
  end if;
  -- `id` is the primary key, so it cannot change either; this makes the
  -- guarantee explicit rather than implicit in the constraint.
  if new.id is distinct from old.id then
    raise exception 'incident id is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists incidents_owner_immutable on public.incidents;
create trigger incidents_owner_immutable
  before update on public.incidents
  for each row
  execute function public.vigilgrace_incident_owner_immutable();

-- ---------------------------------------------------------------------------
-- 2. An event belongs to the same account as its incident.
--
-- The FK on incident_id guarantees the parent exists; this guarantees the parent
-- is owned by the same account. Reading the parent inside the trigger is safe
-- against a concurrent re-key because trigger 1 forbids changing an owner, and a
-- parent inserted in an uncommitted other transaction is simply not visible —
-- the write is rejected (fail closed) and an idempotent replay repairs it.
-- ---------------------------------------------------------------------------
create or replace function public.vigilgrace_event_owner_matches_incident()
returns trigger
language plpgsql
as $$
declare
  parent_owner uuid;
begin
  select i.user_id into parent_owner
    from public.incidents i
   where i.id = new.incident_id;

  if parent_owner is null then
    raise exception
      'incident % does not exist, so an event cannot be attached to it', new.incident_id
      using errcode = '23503';
  end if;

  if parent_owner is distinct from new.user_id then
    raise exception
      'event % claims an account that does not own incident %', new.id, new.incident_id
      using errcode = '42501',
            hint = 'A timeline entry cannot be appended to another account''s incident.';
  end if;

  return new;
end;
$$;

drop trigger if exists incident_events_owner_matches_incident on public.incident_events;
create trigger incident_events_owner_matches_incident
  before insert on public.incident_events
  for each row
  execute function public.vigilgrace_event_owner_matches_incident();

-- ---------------------------------------------------------------------------
-- 3. A mirrored timeline entry is append-only.
--
-- The table is described as append-only in 0001 but nothing enforced it: a
-- service-role UPDATE could rewrite the type or the `delivered` claim of an
-- existing entry. Deleting is still allowed (owner-scoped deletion and cascade
-- from the incident), which is what retention needs.
-- ---------------------------------------------------------------------------
create or replace function public.vigilgrace_event_is_append_only()
returns trigger
language plpgsql
as $$
begin
  if new.id is distinct from old.id
     or new.incident_id is distinct from old.incident_id
     or new.user_id is distinct from old.user_id
     or new.type is distinct from old.type
     or new.occurred_at is distinct from old.occurred_at then
    raise exception
      'incident event % is append-only', old.id
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists incident_events_append_only on public.incident_events;
create trigger incident_events_append_only
  before update on public.incident_events
  for each row
  execute function public.vigilgrace_event_is_append_only();

comment on function public.vigilgrace_incident_owner_immutable() is
  'Mirrored incidents cannot be re-keyed to another account.';
comment on function public.vigilgrace_event_owner_matches_incident() is
  'A timeline entry must be owned by the owner of its incident.';
comment on function public.vigilgrace_event_is_append_only() is
  'Identity and timing fields of a timeline entry cannot be rewritten.';

-- RLS is unchanged: enabled on both tables, no client policies, service role only.
