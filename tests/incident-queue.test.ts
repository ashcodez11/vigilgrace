/**
 * The persistence layer behind durable SOS incidents.
 *
 * The pure model in `core/sos/pending-incidents` is tested separately; this
 * covers the part that can actually lose data — the read/modify/write cycle over
 * SecureStore, including concurrent writers and unreadable storage.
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

import type { PendingIncident } from '@/core/sos/pending-incidents';
import {
  clearAllPendingIncidents,
  clearPendingIncident,
  loadPendingIncidents,
  recordPendingIncident,
} from '@/services/incident-queue';

const incident = (over: Partial<PendingIncident> = {}): PendingIncident => ({
  alertId: 'alert-1',
  source: 'manual',
  status: 'failed',
  createdAt: 1_000,
  updatedAt: 2_000,
  attempt: 1,
  lastError: null,
  ...over,
});

beforeEach(() => {
  store.clear();
});

describe('incident queue', () => {
  it('round-trips an incident through storage', async () => {
    await recordPendingIncident(incident());
    const loaded = await loadPendingIncidents();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ alertId: 'alert-1', status: 'failed', attempt: 1 });
  });

  it('updates in place instead of duplicating the same alert', async () => {
    await recordPendingIncident(incident({ status: 'sending', attempt: 1 }));
    await recordPendingIncident(incident({ status: 'retrying', attempt: 2 }));

    const loaded = await loadPendingIncidents();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ status: 'retrying', attempt: 2, createdAt: 1_000 });
  });

  it('keeps separate emergencies separate', async () => {
    await recordPendingIncident(incident({ alertId: 'a' }));
    await recordPendingIncident(incident({ alertId: 'b' }));
    expect((await loadPendingIncidents()).map((i) => i.alertId)).toEqual(['b', 'a']);
  });

  it('removes only the acknowledged alert', async () => {
    await recordPendingIncident(incident({ alertId: 'a' }));
    await recordPendingIncident(incident({ alertId: 'b' }));
    const left = await clearPendingIncident('a');
    expect(left.map((i) => i.alertId)).toEqual(['b']);
    expect((await loadPendingIncidents()).map((i) => i.alertId)).toEqual(['b']);
  });

  it('does not resurrect a cleared incident after a later write', async () => {
    await recordPendingIncident(incident({ alertId: 'a' }));
    await clearPendingIncident('a');
    await recordPendingIncident(incident({ alertId: 'b' }));
    expect((await loadPendingIncidents()).map((i) => i.alertId)).toEqual(['b']);
  });

  it('serialises concurrent writers so none is lost', async () => {
    // Ten transitions fired without awaiting, as rapid machine updates would.
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        recordPendingIncident(incident({ alertId: `a${i}` })),
      ),
    );
    const loaded = await loadPendingIncidents();
    expect(loaded).toHaveLength(10);
  });

  it('clears everything on sign-out', async () => {
    await recordPendingIncident(incident({ alertId: 'a' }));
    await clearAllPendingIncidents();
    expect(await loadPendingIncidents()).toEqual([]);
  });

  it('returns an empty list rather than throwing on corrupt storage', async () => {
    store.set('pendingIncidents__p0', '{not json');
    store.set('pendingIncidents__meta', '1');
    await expect(loadPendingIncidents()).resolves.toEqual([]);
  });

  it('does not throw when storage rejects the write', async () => {
    const failing = vi
      .spyOn(await import('expo-secure-store'), 'setItemAsync')
      .mockRejectedValueOnce(new Error('keystore unavailable'));

    // A write failure must not stop the alert from being attempted.
    await expect(recordPendingIncident(incident())).resolves.toBeDefined();
    failing.mockRestore();
  });
});
