/**
 * Backend connection state for the whole app.
 *
 * One store, one probe in flight. Screens read `status` to render an honest
 * banner and call `refresh()` for the retry button; nothing here blocks the
 * manual SOS path, which is designed to work with this store permanently
 * offline.
 */

import { create } from 'zustand';

import { checkConnection, type ConnectionCheck } from '@/services/connection';
import { useSyncStore } from './sync-store';

export type ConnectionStatus = 'unknown' | 'checking' | 'online' | 'offline';

interface ConnectionState {
  status: ConnectionStatus;
  result: ConnectionCheck | null;
  lastCheckedAt: number | null;
  /** Coalesces concurrent callers onto one probe instead of racing several. */
  refresh: () => Promise<ConnectionCheck | null>;
  reset: () => void;
}

let inFlight: Promise<ConnectionCheck | null> | null = null;

export const useConnectionStore = create<ConnectionState>((set) => ({
  status: 'unknown',
  result: null,
  lastCheckedAt: null,

  refresh: async () => {
    if (inFlight) return inFlight;
    set({ status: 'checking' });
    inFlight = checkConnection()
      .then((result) => {
        set({
          status: result.ok ? 'online' : 'offline',
          result,
          lastCheckedAt: Date.now(),
        });
        // A route just opened. If an earlier SOS finished while the device was
        // offline its timeline is still local-only; this is the retry that gets
        // it mirrored, and it updates the visible sync status. Fire-and-forget:
        // a probe must not wait on the mirror.
        if (result.ok) void useSyncStore.getState().run();
        return result;
      })
      .catch(() => {
        // checkConnection is written not to throw; this is defence in depth so
        // a future change there cannot leave the UI stuck on "checking".
        set({ status: 'offline', lastCheckedAt: Date.now() });
        return null;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  },

  reset: () => {
    inFlight = null;
    set({ status: 'unknown', result: null, lastCheckedAt: null });
  },
}));
