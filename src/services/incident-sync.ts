/**
 * Cloud mirror for the local incident log.
 *
 * Local first: the device log is authoritative and complete on its own. This
 * module only tries to push events the mirror has not acknowledged yet, and
 * reports what happened. It never throws into the SOS path — a mirror outage is
 * a delayed copy, not a failed emergency.
 */

import { acknowledgeEvents, loadUnsyncedEvents } from './incident-log';
import { apiFetch } from './api';
import { loadSession } from './session';

/** Events per request. Small enough that one bad event cannot poison a large batch. */
const BATCH_SIZE = 25;

/**
 * What the backend reported about the durable copy of the batch it accepted.
 *
 *  synced            the row landed in Supabase
 *  failed            the cloud refused the copy for a definitive reason
 *  rejected          the cloud says another account owns this incident;
 *                    retrying cannot help and nothing may be re-owned
 *  pending           the copy was still in flight when the backend answered
 *  outcome-unknown   no answer arrived; the write may or may not have landed,
 *                    so this is not a failure and is settled by replay
 *  nothing-to-mirror nothing new to copy (a pure replay)
 *  not-configured    no cloud mirror is configured on this backend
 *  unknown           an older backend that does not report it
 */
export type MirrorState =
  | 'synced'
  | 'failed'
  | 'rejected'
  | 'pending'
  | 'outcome-unknown'
  | 'nothing-to-mirror'
  | 'not-configured'
  | 'unknown';

const MIRROR_STATES: readonly MirrorState[] = [
  'synced',
  'failed',
  'rejected',
  'pending',
  'outcome-unknown',
  'nothing-to-mirror',
  'not-configured',
];

function readMirrorState(response: unknown): MirrorState {
  const raw = (response as { mirror?: { state?: unknown } } | null | undefined)?.mirror?.state;
  return MIRROR_STATES.find((state) => state === raw) ?? 'unknown';
}

export interface SyncResult {
  /**
   * True when the backend accepted the batch. This is NOT a claim that the
   * cloud copy exists — `cloud` reports that separately, because conflating the
   * two is how an emergency history silently never reached the database.
   */
  ok: boolean;
  attempted: number;
  /** The backend accepted this many (its own store now holds them). */
  accepted: number;
  /** Marked locally as no longer needing a push. */
  acknowledged: number;
  stillPending: number;
  /** Truthful state of the durable copy for the last batch that answered. */
  cloud: MirrorState;
  /** Present only when the attempt failed. */
  error?: string;
}

/**
 * Push unsynced events. Returns without throwing for any failure mode.
 *
 * Re-sending the same event ids after a timeout is safe: the endpoint is
 * idempotent on `event.id`, so a retry cannot duplicate a timeline entry.
 *
 * Two different watermarks, deliberately:
 *  - the backend accepting the batch is the "accepted" state;
 *  - the Supabase copy landing is the "mirrored" state.
 * An event the backend accepted but the mirror did not store is left PENDING, not
 * acknowledged, so the next attempt resends it. The backend re-attempts the copy
 * for ids it already holds, which makes that resend a repair rather than a
 * duplicate — the alternative was acknowledging a cloud copy that never happened.
 */
/** The drain currently running for a session, if any. */
let inFlight: { token: string; promise: Promise<SyncResult> } | null = null;

export function syncIncidentEvents(token: string): Promise<SyncResult> {
  // One drain at a time, per session. A terminal SOS transition and a
  // connectivity-recovery drain can fire together; without this they would both
  // read the same backlog and send it twice. (Storage is idempotent either way,
  // but duplicated traffic during an emergency is waste, not resilience.)
  if (inFlight && inFlight.token === token) return inFlight.promise;

  const run = drainIncidentEvents(token);
  const entry = { token, promise: run };
  inFlight = entry;
  const clear = () => {
    if (inFlight === entry) inFlight = null;
  };
  void run.then(clear, clear);
  return run;
}

async function drainIncidentEvents(token: string): Promise<SyncResult> {
  const pending = await loadUnsyncedEvents();
  if (pending.length === 0) {
    return { ok: true, attempted: 0, accepted: 0, acknowledged: 0, stillPending: 0, cloud: 'nothing-to-mirror' };
  }

  let attempted = 0;
  let accepted = 0;
  let acknowledged = 0;
  let cloud: MirrorState = 'unknown';
  let error: string | undefined;

  for (let i = 0; i < pending.length; i += BATCH_SIZE) {
    const batch = pending.slice(i, i + BATCH_SIZE);
    attempted += batch.length;
    let response: { accepted?: string[]; mirror?: { state?: string } } | null = null;
    try {
      response = await apiFetch<{ accepted: string[] }>('/incidents/events', {
        method: 'POST',
        token,
        body: { events: batch },
        timeoutMs: 15_000,
      });
    } catch (err) {
      // Stop at the first failure: later batches would fail the same way, and
      // the queue keeps them for the next attempt.
      error = err instanceof Error ? err.message : String(err);
      break;
    }

    cloud = readMirrorState(response);
    const ids = Array.isArray(response?.accepted) ? response.accepted : [];
    accepted += ids.length;

    // A copy that did not land must stay pending so it can be repaired. That
    // covers `failed`, `pending`, `outcome-unknown` (a timeout is not a failure,
    // but it is also not proof) and `rejected` (never silently dropped; it stays
    // durable on the device even though a retry cannot resolve it). A mirror
    // absent by configuration is different: there is nothing to retry.
    const copyLanded = cloud === 'synced' || cloud === 'nothing-to-mirror' || cloud === 'unknown';
    const mirrorAbsent = cloud === 'not-configured';
    if (ids.length > 0 && (copyLanded || mirrorAbsent)) {
      await acknowledgeEvents(ids, new Date().toISOString());
      acknowledged += ids.length;
    }
  }

  const stillPending = (await loadUnsyncedEvents()).length;
  return { ok: !error, attempted, accepted, acknowledged, stillPending, cloud, error };
}

/**
 * Push the local backlog using the stored session, if there is one.
 *
 * A completed SOS is what normally triggers a push. Without this, a device that
 * lost its route during the final transition would keep its events pending until
 * the *next* emergency — the record would exist only on that handset. Called
 * whenever connectivity is re-established, which is the moment a stalled mirror
 * can finally make progress.
 *
 * Safe to call at any time: no session means there is nothing to send, and any
 * failure leaves the log untouched for the next attempt.
 */
export async function drainIncidentBacklog(): Promise<SyncResult | null> {
  try {
    const session = await loadSession();
    if (!session) return null;
    return await syncIncidentEvents(session.token);
  } catch {
    return null;
  }
}
