/**
 * Sync-status store.
 *
 * The UI must never claim more than is known: "pending" is the honest state for
 * a record that exists on the device and has not been confirmed in the cloud,
 * and a timeout is not a failure. These tests pin that mapping, plus the reset
 * that keeps a second account from seeing the first account's backlog.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const services = vi.hoisted(() => ({
  /** What the drain returns; null models "no session". */
  drained: null as unknown,
  /** How many events the local log still holds. */
  pending: 0,
}));

vi.mock('@/services/incident-log', () => ({
  loadUnsyncedEvents: async () => new Array(services.pending).fill({ id: 'e1' }),
}));

vi.mock('@/services/incident-sync', () => ({
  drainIncidentBacklog: async () => services.drained,
}));

import type { SyncResult } from '@/services/incident-sync';
import { describeSyncResult, useSyncStore } from '@/state/sync-store';

function result(over: Partial<SyncResult> = {}): SyncResult {
  return {
    ok: true,
    attempted: 1,
    accepted: 1,
    acknowledged: 1,
    stillPending: 0,
    cloud: 'synced',
    ...over,
  };
}

beforeEach(() => {
  services.drained = null;
  services.pending = 0;
  useSyncStore.getState().reset();
});

describe('describeSyncResult', () => {
  it('is idle without a session', () => {
    expect(describeSyncResult(null)).toEqual({ state: 'idle', detail: null });
  });

  it('says synced only when nothing is left pending', () => {
    expect(describeSyncResult(result())).toEqual({ state: 'synced', detail: null });
  });

  it('reports a pending backlog as pending, not as a failure', () => {
    const described = describeSyncResult(result({ acknowledged: 0, stillPending: 2 }));
    expect(described.state).toBe('pending');
    expect(described.detail).toMatch(/waiting/i);
  });

  it('does not call a timed-out copy a failure', () => {
    const described = describeSyncResult(
      result({ acknowledged: 0, stillPending: 1, cloud: 'outcome-unknown' }),
    );
    // Truthful: unconfirmed. Never "failed", which would imply it is lost.
    expect(described.state).toBe('pending');
    expect(described.detail).toMatch(/did not confirm/i);
  });

  it('reports an unreachable server as failed, and says nothing was lost', () => {
    const described = describeSyncResult(result({ ok: false, acknowledged: 0, stillPending: 1 }));
    expect(described.state).toBe('failed');
    expect(described.detail).toMatch(/Nothing was lost/i);
  });

  it('reports a cross-account rejection distinctly', () => {
    const described = describeSyncResult(
      result({ acknowledged: 0, stillPending: 1, cloud: 'rejected' }),
    );
    expect(described.state).toBe('rejected');
    expect(described.detail).toMatch(/different account/i);
  });

  it('never includes incident content in the label', () => {
    const described = describeSyncResult(result({ stillPending: 3, cloud: 'failed' }));
    expect(JSON.stringify(described)).not.toMatch(/alert|incident\.|contact/i);
  });
});

describe('useSyncStore', () => {
  it('records the drain outcome and the remaining backlog', async () => {
    services.drained = result({ acknowledged: 0, stillPending: 2 });
    services.pending = 2;

    await useSyncStore.getState().run();

    expect(useSyncStore.getState()).toMatchObject({ state: 'pending', pending: 2 });
    expect(useSyncStore.getState().lastAt).not.toBeNull();
  });

  it('reflects the local count when there is no session', async () => {
    services.drained = null;
    services.pending = 0;

    await useSyncStore.getState().run();

    expect(useSyncStore.getState()).toMatchObject({ state: 'idle', pending: 0 });
  });

  it('refreshes the pending count without a network call', async () => {
    services.pending = 4;

    await useSyncStore.getState().refresh();

    expect(useSyncStore.getState().pending).toBe(4);
  });

  it('resets so one account cannot see another’s backlog', async () => {
    services.drained = result({ acknowledged: 0, stillPending: 5 });
    services.pending = 5;
    await useSyncStore.getState().run();
    expect(useSyncStore.getState().pending).toBe(5);

    useSyncStore.getState().reset();

    expect(useSyncStore.getState()).toMatchObject({
      state: 'idle',
      pending: 0,
      lastAt: null,
      detail: null,
    });
  });
});
