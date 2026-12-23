/**
 * SOS orchestration store: binds the pure SosMachine to real services.
 *
 * Guarantees:
 *  - a single alertId per emergency across all retries (server de-duplicates)
 *  - "delivered" is only set from backend-confirmed delivery reports
 *  - optional countdown with cancel / send-now
 *
 * Evidence audio is handled by the use-sos-controller hook: it records during
 * the countdown, then attaches hashed metadata to the accepted alert via the
 * backend's evidence endpoint (audio bytes stay on-device).
 */

import { create } from 'zustand';

import { transitionEvents } from '@/core/incidents/incident-events';
import {
    pendingAction,
    recoverableIncidents,
    toPendingIncident,
    type PendingIncident,
} from '@/core/sos/pending-incidents';
import { SosMachine, type SosState } from '@/core/sos/sos-machine';
import type { SosTriggerSource } from '@/core/types';
import {
    clearPendingIncident,
    loadPendingIncidents,
    recordPendingIncident,
} from '@/services/incident-queue';
import { recordIncidentEvents } from '@/services/incident-log';
import { notify } from '@/services/notifications';
import { dispatchSos, generateAlertId } from '@/services/sos-service';
import { useSettingsStore } from './settings-store';
import { useSyncStore } from './sync-store';

const realScheduler = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const IDLE_STATE: SosState = {
  status: 'idle',
  source: null,
  alertId: null,
  countdownEndsAt: null,
  attempt: 0,
  lastError: null,
  report: null,
  updatedAt: 0,
};

interface SosStoreState {
  state: SosState;
  machine: SosMachine | null;
  /**
   * Incidents found on disk at launch that never reached the backend. Shown so
   * an emergency is never silently lost to a process death.
   */
  recovered: PendingIncident[];

  init: () => void;
  trigger: (source: SosTriggerSource) => void;
  cancel: () => void;
  confirmNow: () => void;
  retry: () => void;
  reset: () => void;
  /** Remove a recovered record the user has acknowledged. */
  dismissRecovered: (alertId: string) => Promise<void>;
  /** Re-read the durable queue (e.g. after returning to the app). */
  refreshRecovered: () => Promise<void>;
}

function describeOutcome(state: SosState): { title: string; body: string } | null {
  switch (state.status) {
    case 'countdown':
      return { title: 'SOS countdown started', body: 'Tap CANCEL if this was accidental.' };
    case 'delivered': {
      const mock = state.report?.deliveryMode === 'mock';
      const count =
        state.report?.results.filter((r) => ['delivered', 'simulated', 'sent'].includes(r.state))
          .length ?? 0;
      return mock
        ? {
            title: 'SOS accepted — delivery SIMULATED',
            body: `The backend recorded the emergency and simulated delivery to ${count} contact(s). Mock mode: no real SMS or calls were made.`,
          }
        : {
            title: 'SOS dispatched',
            body: `The backend dispatched your alert to ${count} contact(s). Provider acceptance is not proof the message reached the handset.`,
          };
    }
    case 'failed':
      return {
        title: 'SOS FAILED',
        body: state.lastError ?? 'The alert could not be delivered. Retry from the dashboard.',
      };
    default:
      return null;
  }
}

export const useSosStore = create<SosStoreState>((set, get) => ({
  state: IDLE_STATE,
  machine: null,
  recovered: [],

  init: () => {
    if (get().machine) return;
    // Surface anything an earlier process left unfinished. Never auto-send: a
    // stored countdown may have been cancelled and a stored submission may
    // already have reached a provider.
    void get().refreshRecovered();
    const machine = new SosMachine({
      scheduler: realScheduler,
      countdownMs: useSettingsStore.getState().countdownSeconds * 1000,
      dispatch: (alertId, attempt, source) =>
        dispatchSos({ alertId, source, signals: { attempt } }),
      generateId: generateAlertId,
      onUpdate: (state) => {
        const previous = get().state;
        set({ state });

        // Local-first incident timeline. Written before any network call, so an
        // outage delays the mirror but can never lose the record.
        const events = transitionEvents({
          previous: previous.alertId === state.alertId ? previous : null,
          next: state,
          now: Date.now(),
          newId: generateAlertId,
        });
        if (events.length > 0) {
          void recordIncidentEvents(events).then(() => {
            // Mirror only at a terminal state: batching there keeps the
            // countdown/sending churn off the network entirely. The drain is
            // fire-and-forget and never awaited by the SOS path, so a cloud or
            // network failure cannot delay or block activation.
            if (['delivered', 'failed', 'cancelled'].includes(state.status)) {
              void useSyncStore.getState().run();
            }
          });
        }
        const message = describeOutcome(state);
        if (message) {
          void notify(message.title, message.body, { data: { alertId: state.alertId } });
        }

        // Durable record: written while an alert is unresolved, removed once the
        // backend owns it or the user cancelled.
        const action = pendingAction(state);
        if (action === 'save' && state.alertId) {
          const incident = toPendingIncident(state, Date.now());
          if (incident) {
            void recordPendingIncident(incident).then((list) =>
              set({ recovered: recoverableIncidents(list) }),
            );
          }
        } else if (action === 'remove' && state.alertId) {
          void clearPendingIncident(state.alertId).then((list) =>
            set({ recovered: recoverableIncidents(list) }),
          );
        }
      },
    });
    set({ machine });
  },

  trigger: (source) => {
    get().init();
    // Read the countdown setting at trigger time: changing it in Settings must
    // affect the next SOS, not only the one after an app restart.
    get().machine?.setCountdownMs(useSettingsStore.getState().countdownSeconds * 1000);
    get().machine?.trigger(source);
  },

  cancel: () => get().machine?.cancel(),
  confirmNow: () => get().machine?.confirmNow(),
  retry: () => get().machine?.retryNow(),

  reset: () => {
    get().machine?.reset();
  },

  dismissRecovered: async (alertId) => {
    const list = await clearPendingIncident(alertId);
    set({ recovered: recoverableIncidents(list) });
  },

  refreshRecovered: async () => {
    const list = await loadPendingIncidents();
    set({ recovered: recoverableIncidents(list) });
  },
}));
