/**
 * Durable local incident event log.
 *
 * Written *before* any network call, so an outage cannot lose the record of an
 * emergency. SecureStore is used (and it chunks large values) so the log is not
 * left in plaintext app storage. Write cycles are serialised: two rapid SOS
 * transitions must not interleave and drop an event.
 *
 * The log is bounded. A device that keeps failing offline should keep a timeline
 * of recent incidents, not grow without limit.
 */

import {
  appendEvents,
  markSynced,
  parseIncidentEvents,
  unsyncedEvents,
  type IncidentEvent,
} from '@/core/incidents/incident-events';
import { getSecureItem, setSecureItem } from './secure-store';

const LOG_KEY = 'incidentEventLog';

/** Enough for several incidents without unbounded growth. */
export const MAX_LOGGED_EVENTS = 500;

let chain: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task, task);
  chain = next.catch(() => undefined);
  return next;
}

export async function loadIncidentLog(): Promise<IncidentEvent[]> {
  try {
    return parseIncidentEvents(await getSecureItem(LOG_KEY));
  } catch {
    return [];
  }
}

async function write(events: IncidentEvent[]): Promise<IncidentEvent[]> {
  try {
    if (events.length === 0) {
      const { deleteSecureItem } = await import('./secure-store');
      await deleteSecureItem(LOG_KEY);
    } else {
      await setSecureItem(LOG_KEY, JSON.stringify(events));
    }
  } catch {
    // Persistence is a safety net, never a gate: a write failure must not stop
    // the in-memory alert from being attempted.
  }
  return events;
}

/** Append events, de-duplicating by id. Safe to replay after a crash. */
export function recordIncidentEvents(
  events: readonly IncidentEvent[],
): Promise<IncidentEvent[]> {
  if (events.length === 0) return loadIncidentLog();
  return enqueue(async () => {
    const current = await loadIncidentLog();
    return write(appendEvents(current, events, MAX_LOGGED_EVENTS));
  });
}

export function loadUnsyncedEvents(): Promise<IncidentEvent[]> {
  return enqueue(async () => unsyncedEvents(await loadIncidentLog()));
}

/** Mark events the mirror accepted. Ids it did not accept stay pending. */
export function acknowledgeEvents(
  acknowledgedIds: readonly string[],
  at: string,
): Promise<IncidentEvent[]> {
  return enqueue(async () => {
    const current = await loadIncidentLog();
    return write(markSynced(current, acknowledgedIds, at));
  });
}

/** Drop one incident's events (used when the user acknowledges or signs out). */
export function clearIncidentEvents(alertId: string): Promise<IncidentEvent[]> {
  return enqueue(async () => {
    const current = await loadIncidentLog();
    return write(current.filter((e) => e.alertId !== alertId));
  });
}

export function clearIncidentLog(): Promise<IncidentEvent[]> {
  return enqueue(async () => write([]));
}
