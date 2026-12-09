/**
 * Durable record of emergency incidents that have not reached the backend yet.
 *
 * The gap this closes: `SosMachine` keeps everything in memory. If Android
 * reclaims the app while an alert is retrying — or the user force-quits during a
 * countdown — the incident vanished with the process and nothing on screen said
 * an emergency had ever been raised.
 *
 * Design constraints, in order of importance:
 *
 *  1. **Never auto-send on restart.** Replaying a stored incident would fire an
 *     alert the user may have cancelled, or duplicate one the provider already
 *     accepted. A recovered incident is *reported* and offered for manual retry.
 *  2. **Never silently drop a record.** Only a confirmed delivery, an explicit
 *     cancel, or an explicit user dismissal removes it.
 *  3. **The alertId is the identity.** Retrying reuses it, so the server's
 *     idempotency guarantees no contact is messaged twice for one emergency.
 *
 * Pure TypeScript — no React Native imports — so it is unit-testable in Node.
 */

import type { SosStatus, SosTriggerSource } from '../types';
import type { SosState } from './sos-machine';

export interface PendingIncident {
  /** Stable across every retry; the server de-duplicates on this value. */
  alertId: string;
  source: SosTriggerSource;
  /** Last observed machine status. */
  status: SosStatus;
  createdAt: number;
  updatedAt: number;
  attempt: number;
  lastError: string | null;
}

/**
 * Upper bound on stored incidents. A device that keeps failing offline should
 * accumulate a short history, not an unbounded log of the same event.
 */
export const MAX_PENDING_INCIDENTS = 10;

export type PendingAction = 'save' | 'remove' | 'keep';

/**
 * What to do with the durable record for the state the machine just entered.
 *
 * `delivered` removes because the backend has accepted the alert and its own
 * durable queue owns every remaining retry; keeping a local copy would invite a
 * double-send later.
 */
export function pendingAction(state: SosState): PendingAction {
  if (!state.alertId) return 'remove';
  switch (state.status) {
    case 'idle':
    case 'cancelled':
    case 'delivered':
      return 'remove';
    case 'countdown':
    case 'sending':
    case 'retrying':
    case 'failed':
      return 'save';
    default:
      return 'keep';
  }
}

export function toPendingIncident(state: SosState, now: number): PendingIncident | null {
  if (!state.alertId || !state.source) return null;
  return {
    alertId: state.alertId,
    source: state.source,
    status: state.status,
    createdAt: state.updatedAt || now,
    updatedAt: now,
    attempt: state.attempt,
    lastError: state.lastError,
  };
}

/**
 * Insert or update one incident, newest first, capped at MAX_PENDING_INCIDENTS.
 * `createdAt` is preserved from the existing record so a retry does not make an
 * old incident look new.
 */
export function upsertPending(
  list: readonly PendingIncident[],
  incident: PendingIncident,
): PendingIncident[] {
  const existing = list.find((i) => i.alertId === incident.alertId);
  const merged: PendingIncident = existing
    ? { ...incident, createdAt: existing.createdAt }
    : incident;
  const rest = list.filter((i) => i.alertId !== incident.alertId);
  return [merged, ...rest].slice(0, MAX_PENDING_INCIDENTS);
}

export function removePending(
  list: readonly PendingIncident[],
  alertId: string,
): PendingIncident[] {
  return list.filter((i) => i.alertId !== alertId);
}

/**
 * Incidents worth telling the user about on launch.
 *
 * A `countdown` record is included: the app was killed before the alert was
 * sent, and the user needs to know that the emergency they started never left
 * the device. `sending`/`retrying` are included for the same reason.
 */
export function recoverableIncidents(list: readonly PendingIncident[]): PendingIncident[] {
  return list.filter((i) =>
    ['countdown', 'sending', 'retrying', 'failed'].includes(i.status),
  );
}

/** Honest one-line description of where a recovered incident got to. */
export function describePendingIncident(incident: PendingIncident): string {
  const when = new Date(incident.createdAt).toLocaleString();
  switch (incident.status) {
    case 'countdown':
      return `Raised ${when}, but the countdown never finished — nothing was sent.`;
    case 'sending':
    case 'retrying':
      return `Raised ${when}. Sending was interrupted after ${incident.attempt} attempt(s), so delivery is unconfirmed.`;
    case 'failed':
      return `Raised ${when}. Delivery failed after ${incident.attempt} attempt(s).`;
    default:
      return `Raised ${when}.`;
  }
}

/** Parse persisted JSON defensively: a corrupt cache must not crash launch. */
export function parsePendingIncidents(raw: string | null): PendingIncident[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is PendingIncident => {
        if (!entry || typeof entry !== 'object') return false;
        const rec = entry as Record<string, unknown>;
        return (
          typeof rec.alertId === 'string' &&
          rec.alertId.length > 0 &&
          typeof rec.createdAt === 'number' &&
          typeof rec.updatedAt === 'number'
        );
      })
      .map((entry) => ({
        ...entry,
        source: (entry.source ?? 'manual') as SosTriggerSource,
        status: (entry.status ?? 'failed') as SosStatus,
        attempt: typeof entry.attempt === 'number' ? entry.attempt : 0,
        lastError: typeof entry.lastError === 'string' ? entry.lastError : null,
      }))
      .slice(0, MAX_PENDING_INCIDENTS);
  } catch {
    return [];
  }
}
