/// <reference path="../pb_data/types.d.ts" />

/**
 * PocketBase record invariants for the VigilGrace mirror.
 *
 * WHY THIS EXISTS
 * The Supabase mirror gets its ownership guarantee from
 * `backend/supabase/migrations/0002_incident_ownership.sql`. PocketBase applies
 * no SQL migration from the backend, so the same invariants are enforced here,
 * at the record layer, for EVERY writer — not only the Node adapter:
 *
 *   - an incident's `user_id` and `id` are immutable on update, so an emergency
 *     can never be re-keyed to another account;
 *   - an `incident_events` row must carry the same `user_id` as its parent
 *     incident, so a timeline can never be attached across accounts;
 *   - an `incident_events` row is append-only: `event_id`, `incident_id`,
 *     `user_id`, `type` and `occurred_at` cannot change after creation.
 *
 * The Node adapter never attempts any of the forbidden writes on purpose; these
 * hooks are what still holds if a future writer forgets the rules.
 */

// An incident's owner and id are fixed at creation.
onRecordUpdateRequest((e) => {
  const original = e.record.original();
  if (original === null) {
    throw new BadRequestError("incident update could not be checked against its stored row");
  }
  if (e.record.id !== original.id) {
    throw new BadRequestError("incident id is immutable");
  }
  if (e.record.getString("user_id") !== original.getString("user_id")) {
    throw new BadRequestError("incident user_id is immutable");
  }
  e.next();
}, "incidents");

onRecordCreateRequest((e) => {
  if (!e.record.getString("user_id")) {
    throw new BadRequestError("incident user_id is required");
  }
  e.next();
}, "incidents");

// An event may only be attached to an incident owned by the same account.
onRecordCreateRequest((e) => {
  const userId = e.record.getString("user_id");
  const incidentId = e.record.getString("incident_id");
  if (!userId) {
    throw new BadRequestError("incident_events.user_id is required");
  }
  let parent = null;
  try {
    parent = $app.findFirstRecordByFilter("incidents", "incident_uuid = {:uuid}", { uuid: incidentId });
  } catch (err) {
    parent = null;
  }
  if (parent === null) {
    throw new BadRequestError("parent incident does not exist");
  }
  if (parent.getString("user_id") !== userId) {
    throw new BadRequestError("incident_events.user_id must match the parent incident owner");
  }
  e.next();
}, "incident_events");

// A timeline entry is append-only.
onRecordUpdateRequest((e) => {
  const original = e.record.original();
  if (original === null) {
    throw new BadRequestError("incident_events update could not be checked against its stored row");
  }
  for (const field of ["event_id", "incident_id", "user_id", "type", "occurred_at"]) {
    if (e.record.getString(field) !== original.getString(field)) {
      throw new BadRequestError("incident_events is append-only: " + field + " is immutable");
    }
  }
  e.next();
}, "incident_events");
