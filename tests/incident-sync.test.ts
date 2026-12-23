/**
 * Local-first incident log + cloud mirror.
 *
 * The property that matters for safety: when the mirror is down, the incident is
 * still fully recorded on the device, and when it comes back the backlog drains
 * exactly once — no duplicates, nothing stranded.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

const store = new Map<string, string>();
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => store.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    store.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    store.delete(key);
  },
}));

const api = vi.hoisted(() => ({
  /** Every body the sync sent, in order. */
  calls: [] as Array<{ events: Array<{ id: string }> }>,
  behaviour: {
    mode: 'ok' as 'ok' | 'offline' | 'partial',
    /** What the backend says about the durable copy. */
    mirror: 'synced' as
      | 'synced'
      | 'failed'
      | 'pending'
      | 'not-configured'
      | 'rejected'
      | 'outcome-unknown'
      | 'absent',
  },
}));

vi.mock('@/services/api', () => ({
  apiFetch: async (_path: string, options: { body?: { events?: Array<{ id: string }> } }) => {
    const events = options.body?.events ?? [];
    if (api.behaviour.mode === 'offline') {
      throw new Error('Cannot reach the VigilGrace backend');
    }
    api.calls.push({ events });
    // 'absent' models a backend that predates the mirror-state field.
    const mirror =
      api.behaviour.mirror === 'absent'
        ? undefined
        : { state: api.behaviour.mirror };
    if (api.behaviour.mode === 'partial') {
      // Acknowledge only the first event, as a partially applied batch would.
      return { accepted: events.slice(0, 1).map((e) => e.id), mirror };
    }
    return { accepted: events.map((e) => e.id), mirror };
  },
}));

import type { IncidentEvent } from '@/core/incidents/incident-events';
import {
  acknowledgeEvents,
  clearIncidentLog,
  loadIncidentLog,
  loadUnsyncedEvents,
  recordIncidentEvents,
} from '@/services/incident-log';
import { drainIncidentBacklog, syncIncidentEvents } from '@/services/incident-sync';

const event = (id: string, over: Partial<IncidentEvent> = {}): IncidentEvent => ({
  id,
  alertId: 'a1',
  type: 'incident.created',
  at: '2026-10-21T10:00:00.000Z',
  ...over,
});

beforeEach(() => {
  store.clear();
  api.calls.length = 0;
  api.behaviour.mode = 'ok';
  api.behaviour.mirror = 'synced';
});

describe('incident log', () => {
  it('persists an event before anything else happens', async () => {
    await recordIncidentEvents([event('e1')]);
    expect(await loadIncidentLog()).toHaveLength(1);
  });

  it('survives a replayed event without duplicating it', async () => {
    await recordIncidentEvents([event('e1')]);
    await recordIncidentEvents([event('e1')]);
    expect(await loadIncidentLog()).toHaveLength(1);
  });

  it('keeps concurrent appends from losing events', async () => {
    await Promise.all([event('a'), event('b'), event('c'), event('d')].map((e) =>
      recordIncidentEvents([e]),
    ));
    expect(await loadIncidentLog()).toHaveLength(4);
  });

  it('reports unacknowledged events only', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);
    await acknowledgeEvents(['e1'], '2026-10-21T11:00:00.000Z');
    expect((await loadUnsyncedEvents()).map((e) => e.id)).toEqual(['e2']);
  });

  it('returns an empty log for corrupt storage', async () => {
    store.set('incidentEventLog__p0', '{broken');
    store.set('incidentEventLog__meta', '1');
    await expect(loadIncidentLog()).resolves.toEqual([]);
  });
});

describe('sync', () => {
  it('does nothing when there is nothing pending', async () => {
    const result = await syncIncidentEvents('token');
    expect(result).toMatchObject({ ok: true, attempted: 0, stillPending: 0 });
    expect(api.calls).toHaveLength(0);
  });

  it('pushes pending events and marks them synced', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);

    const result = await syncIncidentEvents('token');

    expect(result).toMatchObject({ ok: true, acknowledged: 2, stillPending: 0 });
    expect(await loadUnsyncedEvents()).toHaveLength(0);
  });

  it('keeps the whole backlog when the backend is unreachable', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);
    api.behaviour.mode = 'offline';

    const result = await syncIncidentEvents('token');

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    // Nothing lost: the local log is authoritative.
    expect((await loadUnsyncedEvents()).map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(await loadIncidentLog()).toHaveLength(2);
  });

  it('drains the backlog once connectivity returns', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mode = 'offline';
    await syncIncidentEvents('token');

    api.behaviour.mode = 'ok';
    const recovered = await syncIncidentEvents('token');

    expect(recovered).toMatchObject({ ok: true, acknowledged: 1, stillPending: 0 });
  });

  it('leaves unacknowledged events pending for the next attempt', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);
    api.behaviour.mode = 'partial';

    const result = await syncIncidentEvents('token');

    expect(result.acknowledged).toBe(1);
    expect((await loadUnsyncedEvents()).map((e) => e.id)).toEqual(['e2']);
  });

  it('reports the durable copy as synced without claiming delivery', async () => {
    await recordIncidentEvents([event('e1')]);

    const result = await syncIncidentEvents('token');

    // `cloud` is about the copy, never about whether a contact was reached.
    expect(result).toMatchObject({ ok: true, accepted: 1, acknowledged: 1, cloud: 'synced' });
  });

  it('keeps events pending when the backend stored them but the copy failed', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);
    api.behaviour.mirror = 'failed';

    const result = await syncIncidentEvents('token');

    // The backend has them (an SOS is not lost) but the cloud copy did not
    // land, so nothing may claim it did.
    expect(result).toMatchObject({ ok: true, accepted: 2, acknowledged: 0, cloud: 'failed' });
    expect((await loadUnsyncedEvents()).map((e) => e.id)).toEqual(['e1', 'e2']);
  });

  it('repairs the copy on the next attempt instead of duplicating it', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mirror = 'failed';
    await syncIncidentEvents('token');

    api.behaviour.mirror = 'synced';
    const repaired = await syncIncidentEvents('token');

    expect(repaired).toMatchObject({ acknowledged: 1, stillPending: 0, cloud: 'synced' });
    // The resend carries the SAME event id, which the backend and the mirror
    // both treat as a no-op for storage.
    expect(api.calls[1].events.map((e) => e.id)).toEqual(['e1']);
  });

  it('treats a pending copy as not yet stored', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mirror = 'pending';

    const result = await syncIncidentEvents('token');

    expect(result).toMatchObject({ cloud: 'pending', acknowledged: 0 });
    expect(await loadUnsyncedEvents()).toHaveLength(1);
  });

  it('does not retry forever when no mirror is configured', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mirror = 'not-configured';

    const result = await syncIncidentEvents('token');

    // Nothing to mirror, so there is nothing to keep retrying.
    expect(result).toMatchObject({ cloud: 'not-configured', acknowledged: 1, stillPending: 0 });
  });

  it('keeps a rejected copy durable instead of dropping it', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mirror = 'rejected';

    const result = await syncIncidentEvents('token');

    // The cloud says another account owns the incident. Retrying cannot fix
    // that, but the record is still evidence and must not be deleted.
    expect(result).toMatchObject({ cloud: 'rejected', acknowledged: 0 });
    expect(await loadUnsyncedEvents()).toHaveLength(1);
  });

  it('treats a timed-out copy as unconfirmed, not as stored', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mirror = 'outcome-unknown';

    const result = await syncIncidentEvents('token');

    // No answer is not proof: keep it pending so an idempotent replay settles it.
    expect(result).toMatchObject({ cloud: 'outcome-unknown', acknowledged: 0 });
    expect(await loadUnsyncedEvents()).toHaveLength(1);
  });

  it('coalesces concurrent drains so one backlog is not sent twice', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);

    const [first, second] = await Promise.all([
      syncIncidentEvents('token'),
      syncIncidentEvents('token'),
    ]);

    // The two callers share one request; the SOS path and the reconnect drain
    // fire together routinely.
    expect(api.calls).toHaveLength(1);
    expect(second).toBe(first);
    expect(await loadUnsyncedEvents()).toHaveLength(0);
  });

  it('accepts an older backend that does not report the copy', async () => {
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mirror = 'absent';

    const result = await syncIncidentEvents('token');

    // Unknown is not the same as failed: it must not strand a permanent backlog.
    expect(result).toMatchObject({ cloud: 'unknown', acknowledged: 1 });
  });

  it('re-sending after a partial ack does not duplicate the timeline', async () => {
    await recordIncidentEvents([event('e1'), event('e2')]);
    api.behaviour.mode = 'partial';
    await syncIncidentEvents('token');

    api.behaviour.mode = 'ok';
    await syncIncidentEvents('token');

    // The log still holds exactly two events; the mirror saw e1 twice, which its
    // idempotency key absorbs.
    expect(await loadIncidentLog()).toHaveLength(2);
    expect(await loadUnsyncedEvents()).toHaveLength(0);
  });
});

describe('backlog drain on reconnect', () => {
  const signedIn = () => {
    store.set('auth_token', 'session-token');
    store.set(
      'auth_user',
      JSON.stringify({ id: 'u1', email: 'a@example.invalid', name: 'A', createdAt: '' }),
    );
  };

  it('does nothing without a session', async () => {
    await recordIncidentEvents([event('e1')]);

    await expect(drainIncidentBacklog()).resolves.toBeNull();
    // Nothing was sent, and nothing was acknowledged away.
    expect(api.calls).toHaveLength(0);
    expect(await loadUnsyncedEvents()).toHaveLength(1);
  });

  it('drains a backlog left by an offline SOS once a route returns', async () => {
    signedIn();
    await recordIncidentEvents([event('e1'), event('e2')]);
    api.behaviour.mode = 'offline';
    await syncIncidentEvents('session-token');
    expect(await loadUnsyncedEvents()).toHaveLength(2);

    api.behaviour.mode = 'ok';
    const result = await drainIncidentBacklog();

    expect(result).toMatchObject({ ok: true, acknowledged: 2, stillPending: 0 });
    expect(await loadUnsyncedEvents()).toHaveLength(0);
  });

  it('leaves the backlog alone when the route is still down', async () => {
    signedIn();
    await recordIncidentEvents([event('e1')]);
    api.behaviour.mode = 'offline';

    const result = await drainIncidentBacklog();

    expect(result?.ok).toBe(false);
    expect(await loadUnsyncedEvents()).toHaveLength(1);
  });
});

describe('sign-out', () => {
  it('clears the log so one account cannot read another’s incidents', async () => {
    await recordIncidentEvents([event('e1')]);
    await clearIncidentLog();
    expect(await loadIncidentLog()).toEqual([]);
  });
});
