/**
 * Durable storage for unresolved emergency incidents.
 *
 * Backed by SecureStore (which chunks large values), so the record survives a
 * process death without landing in plaintext app storage. Writes are serialised
 * through a single chain: two rapid SOS transitions must not race and leave a
 * half-written list behind.
 */

import {
  parsePendingIncidents,
  removePending,
  upsertPending,
  type PendingIncident,
} from '@/core/sos/pending-incidents';
import { getSecureItem, setSecureItem } from './secure-store';

const PENDING_KEY = 'pendingIncidents';

/**
 * Serialises read-modify-write cycles. Without it, `record()` and `clear()` from
 * concurrent transitions could interleave and resurrect a cleared incident.
 */
let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task);
  // Keep the chain alive even when a task rejects.
  chain = next.catch(() => undefined);
  return next;
}

export async function loadPendingIncidents(): Promise<PendingIncident[]> {
  try {
    return parsePendingIncidents(await getSecureItem(PENDING_KEY));
  } catch {
    // Corrupt or unreadable storage must not block the SOS screen.
    return [];
  }
}

async function write(list: PendingIncident[]): Promise<PendingIncident[]> {
  try {
    if (list.length === 0) {
      const { deleteSecureItem } = await import('./secure-store');
      await deleteSecureItem(PENDING_KEY);
    } else {
      await setSecureItem(PENDING_KEY, JSON.stringify(list));
    }
  } catch {
    // Persistence is a safety net, never a gate: a write failure must not stop
    // the in-memory alert from being attempted.
  }
  return list;
}

/** Record or refresh one incident. Returns the full stored list. */
export function recordPendingIncident(incident: PendingIncident): Promise<PendingIncident[]> {
  return enqueue(async () => {
    const current = await loadPendingIncidents();
    return write(upsertPending(current, incident));
  });
}

/** Drop one incident — only after confirmed delivery or an explicit cancel. */
export function clearPendingIncident(alertId: string): Promise<PendingIncident[]> {
  return enqueue(async () => {
    const current = await loadPendingIncidents();
    return write(removePending(current, alertId));
  });
}

/** Used by sign-out so one account's emergencies never leak into the next. */
export function clearAllPendingIncidents(): Promise<PendingIncident[]> {
  return enqueue(async () => write([]));
}
