/**
 * Incident mirror status for the UI.
 *
 * The device log is the system of record, so this store only ever reports what
 * is actually known: "pending" means the record exists locally and the cloud
 * copy has not been confirmed. It deliberately holds no incident content — a
 * count and a state, nothing that could leak onto a lock screen.
 */

import { create } from 'zustand';

import { loadUnsyncedEvents } from '@/services/incident-log';
import { drainIncidentBacklog, type SyncResult } from '@/services/incident-sync';

export type SyncState = 'idle' | 'syncing' | 'synced' | 'pending' | 'failed' | 'rejected';

/**
 * Derive what the user should see from one sync result.
 *
 * Pure and exported so the mapping is testable without a store or a network.
 * `pending` is not a failure: it is the honest statement that the durable copy
 * has not been confirmed yet.
 */
export function describeSyncResult(result: SyncResult | null): {
  state: SyncState;
  detail: string | null;
} {
  if (!result) return { state: 'idle', detail: null };

  if (result.cloud === 'rejected') {
    return {
      state: 'rejected',
      detail: 'This history is linked to a different account on the server, so it was not copied.',
    };
  }
  if (!result.ok) {
    return { state: 'failed', detail: 'The server could not be reached. Nothing was lost.' };
  }
  if (result.cloud === 'outcome-unknown') {
    return {
      state: 'pending',
      detail: 'The server did not confirm the copy. It will be retried.',
    };
  }
  if (result.cloud === 'failed') {
    return { state: 'pending', detail: 'The copy has not been stored yet. It will be retried.' };
  }
  if (result.stillPending > 0) {
    return { state: 'pending', detail: 'Some records are still waiting to be copied.' };
  }
  return { state: 'synced', detail: null };
}

interface SyncStatusState {
  state: SyncState;
  /** Local events not yet confirmed as copied. */
  pending: number;
  lastAt: number | null;
  detail: string | null;
  /** Drain the backlog now. Never throws; returns null without a session. */
  run: () => Promise<SyncResult | null>;
  /** Re-read the local backlog without touching the network. */
  refresh: () => Promise<void>;
  reset: () => void;
}

export const useSyncStore = create<SyncStatusState>((set) => ({
  state: 'idle',
  pending: 0,
  lastAt: null,
  detail: null,

  run: async () => {
    set({ state: 'syncing' });
    let result: SyncResult | null = null;
    try {
      result = await drainIncidentBacklog();
    } finally {
      // Even if the drain threw, the count must reflect what is actually stored.
      const pending = result ? result.stillPending : (await loadUnsyncedEvents()).length;
      set({ pending, lastAt: Date.now(), ...describeSyncResult(result) });
    }
    return result;
  },

  refresh: async () => {
    const pending = (await loadUnsyncedEvents()).length;
    set({ pending });
  },

  reset: () => set({ state: 'idle', pending: 0, lastAt: null, detail: null }),
}));
