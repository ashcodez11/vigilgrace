/**
 * Incident event log — the local, authoritative record of an emergency.
 *
 * Why an event log rather than a mutable record
 * ---------------------------------------------
 * A single mutable "incident" row loses exactly the information an investigation
 * needs: when the countdown started, when the first dispatch attempt failed, why
 * the retry succeeded. Every meaningful transition is appended as an immutable
 * event instead, so a timeline can be reconstructed even if two events arrive
 * out of order.
 *
 * Local first, always
 * -------------------
 * Events are written to the device before any network call. Cloud sync is a
 * mirror with a `syncedAt` watermark; Supabase (or the Node backend) being down
 * can delay the mirror but can never lose the incident.
 *
 * Truthful status vocabulary
 * --------------------------
 * `delivered` is only ever permitted with a provider or carrier confirmation
 * reference. Everything short of that reports `provider_accepted` (the provider
 * took the message), `attempted` (a request left the device), `queued`, or
 * `simulated` (mock mode: nothing left the device at all). See
 * `normalizeChannelStatus`, which is the single place that decides this.
 *
 * Pure TypeScript — no React Native imports — so it is unit-testable in Node.
 */

import type { SosTriggerSource } from '../types';
import type { SosState } from '../sos/sos-machine';

/** Channels an alert can travel over. `dialer` is not a delivery channel. */
export type IncidentChannel = 'sms' | 'call' | 'push' | 'webhook';

/**
 * Per-channel delivery state, ordered by evidentiary strength.
 *
 *  queued            — recorded, not yet attempted
 *  attempted         — a request was made; outcome unknown
 *  provider_accepted — the provider acknowledged receipt (NOT handset delivery)
 *  delivered         — requires a confirmation reference
 *  failed            — nothing was delivered, with a reason
 *  simulated         — mock mode: nothing left the device
 *  skipped           — channel not configured / not authoriseable
 */
export type ChannelStatus =
  | 'queued'
  | 'attempted'
  | 'provider_accepted'
  | 'delivered'
  | 'failed'
  | 'simulated'
  | 'skipped';

export type IncidentEventType =
  | 'incident.created'
  | 'incident.countdown_started'
  | 'incident.cancelled'
  | 'incident.dispatch_attempted'
  | 'incident.accepted'
  | 'incident.failed'
  | 'location.captured'
  | 'location.unavailable'
  | 'channel.result'
  | 'dialer.opened'
  | 'evidence.recorded';

export interface IncidentEvent {
  /** Client-generated; the idempotency key for sync. */
  id: string;
  alertId: string;
  type: IncidentEventType;
  /** ISO-8601, device clock. */
  at: string;
  channel?: IncidentChannel;
  status?: ChannelStatus;
  /** Recipient this per-channel result belongs to (per-recipient attempts). */
  contactId?: string | null;
  /** Provider/carrier reference that justifies `provider_accepted`/`delivered`. */
  providerRef?: string | null;
  /** Human-readable reason for a failure or skip. */
  detail?: string | null;
  /** Non-sensitive structured extras (counts, attempt numbers, accuracy). */
  meta?: Record<string, string | number | boolean | null>;
  /**
   * Set once the backend accepted this event AND its durable copy landed (or no
   * cloud mirror is configured). It is not a claim about the provider: whether a
   * contact was messaged is recorded per channel in `status`.
   */
  syncedAt?: string | null;
}

/**
 * Narrow a claimed channel status to what the evidence supports.
 *
 * This is the guard that stops a UI from saying "delivered" because a fetch
 * returned 200. A `delivered` claim without a confirmation reference degrades to
 * `provider_accepted`; a claim of any terminal state without an attempt is
 * meaningless and degrades to `attempted`.
 */
export function normalizeChannelStatus(
  claimed: ChannelStatus,
  evidence: { providerRef?: string | null; attempted?: boolean } = {},
): ChannelStatus {
  if (claimed === 'simulated') return 'simulated';
  if (claimed === 'skipped') return 'skipped';
  if (claimed === 'failed') return 'failed';
  if (claimed === 'queued' && !evidence.attempted) return 'queued';

  if (claimed === 'delivered') {
    return evidence.providerRef ? 'delivered' : 'provider_accepted';
  }
  if (claimed === 'provider_accepted') {
    return evidence.attempted === false ? 'queued' : 'provider_accepted';
  }
  return 'attempted';
}

/** Whether a per-key `provider_accepted`/`delivered` result is honest. */
export function isTerminalSuccess(status: ChannelStatus): boolean {
  return status === 'delivered' || status === 'provider_accepted' || status === 'simulated';
}

/** UI label for a channel status. Never upgrades the underlying meaning. */
export function channelStatusLabel(status: ChannelStatus): string {
  switch (status) {
    case 'delivered':
      return 'Delivered (confirmed)';
    case 'provider_accepted':
      return 'Accepted by provider — handset delivery unconfirmed';
    case 'attempted':
      return 'Attempted — outcome unknown';
    case 'queued':
      return 'Queued';
    case 'simulated':
      return 'Simulated (test mode) — nothing was sent';
    case 'skipped':
      return 'Not attempted';
    case 'failed':
      return 'Failed';
    default:
      return status;
  }
}

/** Append-only insert with de-duplication by event id (idempotent replay). */
export function appendEvents(
  existing: readonly IncidentEvent[],
  incoming: readonly IncidentEvent[],
  limit = 500,
): IncidentEvent[] {
  const seen = new Set(existing.map((e) => e.id));
  const fresh = incoming.filter((e) => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
  if (fresh.length === 0) return [...existing];
  // Newest last so a timeline reads forward; cap by dropping the oldest.
  return [...existing, ...fresh].slice(-limit);
}

/** Events the cloud mirror has not acknowledged yet. */
export function unsyncedEvents(events: readonly IncidentEvent[]): IncidentEvent[] {
  return events.filter((e) => !e.syncedAt);
}

/** Apply server acknowledgements without resurrecting duplicates. */
export function markSynced(
  events: readonly IncidentEvent[],
  acknowledgedIds: readonly string[],
  at: string,
): IncidentEvent[] {
  if (acknowledgedIds.length === 0) return [...events];
  const ack = new Set(acknowledgedIds);
  return events.map((e) => (ack.has(e.id) && !e.syncedAt ? { ...e, syncedAt: at } : e));
}

export interface IncidentTimeline {
  alertId: string;
  firstEventAt: string | null;
  lastEventAt: string | null;
  trigger: SosTriggerSource | null;
  /** Latest status per channel, already normalized when recorded. */
  channels: Partial<Record<IncidentChannel, ChannelStatus>>;
  /** True when nothing has been mirrored yet. */
  fullyUnsynced: boolean;
  eventCount: number;
}

/** Reconstruct a timeline from unordered events. */
export function buildTimeline(events: readonly IncidentEvent[]): IncidentTimeline | null {
  if (events.length === 0) return null;
  const sorted = [...events].sort((a, b) => a.at.localeCompare(b.at));
  const channels: Partial<Record<IncidentChannel, ChannelStatus>> = {};

  for (const event of sorted) {
    if (event.type === 'channel.result' && event.channel && event.status) {
      channels[event.channel] = event.status;
    }
  }

  const created = sorted.find((e) => e.type === 'incident.created');
  const triggerMeta = created?.meta?.trigger;

  return {
    alertId: sorted[0]!.alertId,
    firstEventAt: sorted[0]!.at,
    lastEventAt: sorted[sorted.length - 1]!.at,
    trigger: typeof triggerMeta === 'string' ? (triggerMeta as SosTriggerSource) : null,
    channels,
    fullyUnsynced: sorted.every((e) => !e.syncedAt),
    eventCount: sorted.length,
  };
}

/**
 * Map a state-machine transition to the events it should record.
 *
 * Pure and total: an unchanged state produces nothing, and a status with no
 * meaningful side effect produces nothing rather than inventing an event. This
 * is what makes the log a faithful record rather than a UI shadow.
 */
export function transitionEvents(input: {
  previous: SosState | null;
  next: SosState;
  now: number;
  newId: () => string;
}): IncidentEvent[] {
  const { previous, next, now, newId } = input;
  if (!next.alertId) return [];
  if (previous && previous.status === next.status) return [];

  const at = new Date(now).toISOString();
  const base = { alertId: next.alertId, at };
  const events: IncidentEvent[] = [];

  switch (next.status) {
    case 'countdown':
      if (!previous || previous.status === 'idle' || previous.status === 'cancelled') {
        events.push({
          ...base,
          id: newId(),
          type: 'incident.created',
          meta: { trigger: next.source ?? 'manual' },
        });
      }
      events.push({ ...base, id: newId(), type: 'incident.countdown_started' });
      break;

    case 'sending':
    case 'retrying':
      events.push({
        ...base,
        id: newId(),
        type: 'incident.dispatch_attempted',
        meta: { attempt: next.attempt },
      });
      break;

    case 'cancelled':
      events.push({ ...base, id: newId(), type: 'incident.cancelled' });
      break;

    case 'failed':
      events.push({
        ...base,
        id: newId(),
        type: 'incident.failed',
        detail: next.lastError,
        meta: { attempt: next.attempt },
      });
      break;

    case 'delivered': {
      events.push({ ...base, id: newId(), type: 'incident.accepted' });
      const report = next.report;
      if (report) {
        for (const result of report.results) {
          const channel = result.channel as IncidentChannel;
          // The backend's legacy vocabulary says `sent`; the incident log keeps
          // the stricter name so the two cannot drift apart later.
          const claimed: ChannelStatus =
            result.state === 'sent' ? 'provider_accepted' : (result.state as ChannelStatus);
          const status = normalizeChannelStatus(claimed, {
            providerRef: result.providerRef ?? null,
            attempted: true,
          });
          events.push({
            ...base,
            id: newId(),
            type: 'channel.result',
            channel,
            status,
            contactId: result.contactId,
            providerRef: result.providerRef ?? null,
            detail: result.detail ?? null,
            meta: { deliveryMode: report.deliveryMode },
          });
        }
      }
      break;
    }

    default:
      break;
  }

  return events;
}

/** Defensive parse: a corrupt log must not block the SOS screen. */
export function parseIncidentEvents(raw: string | null): IncidentEvent[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is IncidentEvent => {
      if (!entry || typeof entry !== 'object') return false;
      const e = entry as Record<string, unknown>;
      return (
        typeof e.id === 'string' &&
        e.id.length > 0 &&
        typeof e.alertId === 'string' &&
        e.alertId.length > 0 &&
        typeof e.type === 'string' &&
        typeof e.at === 'string'
      );
    });
  } catch {
    return [];
  }
}
