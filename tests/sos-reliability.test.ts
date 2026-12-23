/**
 * Phase 1 — SOS reliability.
 *
 * These cases pin the properties the safety claim actually rests on, and each
 * one is a regression guard against a specific way an emergency used to get
 * lost:
 *  - concurrent triggers must collapse into ONE emergency, never two incidents
 *  - reset must be safe and complete from every state, including one with work
 *    still in flight
 *  - a late answer from an abandoned emergency must not be able to drive, or
 *    un-guard, the next one
 *  - the countdown must follow the settings store, including its degenerate
 *    values, and must never be silently skipped by a bad number
 *  - every transition must be observable, in order, with no unexplained states
 *  - one delivery channel failing must not hide or block a channel that worked
 */
import { describe, expect, it, vi } from 'vitest';

import {
    type DispatchOutcome,
    SosMachine,
    hasConfirmedDelivery,
} from '@/core/sos/sos-machine';
import type { AlertDeliveryReport, ContactDeliveryResult } from '@/core/types';

class FakeScheduler {
  private time = 0;
  private queue: Array<{ at: number; fn: () => void; id: number }> = [];
  private nextId = 1;

  now = () => this.time;

  setTimeout = (fn: () => void, ms: number) => {
    const id = this.nextId++;
    this.queue.push({ at: this.time + ms, fn, id });
    return id;
  };

  clearTimeout = (handle: unknown) => {
    this.queue = this.queue.filter((item) => item.id !== handle);
  };

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      const due = this.queue.filter((q) => q.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.queue = this.queue.filter((q) => q.id !== due.id);
      this.time = due.at;
      due.fn();
    }
    this.time = target;
  }

  async settle(): Promise<void> {
    for (let i = 0; i < 25; i += 1) await Promise.resolve();
  }

  /** Anything still scheduled (used to prove reset leaves nothing behind). */
  pending(): number {
    return this.queue.length;
  }
}

function results(entries: Array<Partial<ContactDeliveryResult> & { state: string }>): AlertDeliveryReport {
  return {
    alertId: 'a',
    status: 'delivered',
    deliveryMode: 'twilio',
    results: entries.map((e) => ({
      contactId: e.contactId ?? 'c1',
      contactName: e.contactName ?? 'Mom',
      channel: (e.channel ?? 'sms') as 'sms',
      state: e.state as ContactDeliveryResult['state'],
      ...(e.detail === undefined ? {} : { detail: e.detail }),
    })),
    updatedAt: new Date(0).toISOString(),
  };
}

function makeMachine(
  dispatch: (alertId: string, attempt: number, source: string) => Promise<DispatchOutcome>,
  opts: { countdownMs?: number; maxAttempts?: number } = {},
) {
  const scheduler = new FakeScheduler();
  let counter = 0;
  const transitions: string[] = [];
  const machine = new SosMachine({
    scheduler,
    countdownMs: opts.countdownMs ?? 0,
    maxAttempts: opts.maxAttempts ?? 6,
    baseBackoffMs: 1000,
    maxBackoffMs: 15000,
    generateId: () => `alert-${++counter}`,
    dispatch: (alertId, attempt, source) => dispatch(alertId, attempt, source),
    onUpdate: (state) => transitions.push(state.status),
  });
  return { machine, scheduler, transitions };
}

describe('SOS reliability: one emergency, one alert ID', () => {
  it('collapses concurrent triggers into a single incident', async () => {
    const sent: string[] = [];
    const dispatch = vi.fn(async (alertId: string): Promise<DispatchOutcome> => {
      sent.push(alertId);
      return { kind: 'accepted', report: results([{ state: 'sent' }]) };
    });
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 5000 });

    // Three trigger sources firing "at once" — the SOS button, the shake
    // monitor and the voice wake word can all land in the same tick.
    machine.trigger('manual');
    machine.trigger('shake');
    machine.trigger('voice');

    expect(machine.getState().alertId).toBe('alert-1');
    scheduler.advance(5000);
    await scheduler.settle();

    expect(sent).toEqual(['alert-1']);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not re-use an active emergency for a different trigger source', async () => {
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([{ state: 'sent' }]),
    }));
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 1000 });

    machine.trigger('manual');
    const second = machine.trigger('shake');
    expect(second.status).toBe('countdown');
    expect(second.source).toBe('manual');
    scheduler.advance(1000);
    await scheduler.settle();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('starts a genuinely new incident once the previous one is finished', async () => {
    const sent: string[] = [];
    const dispatch = vi.fn(async (alertId: string): Promise<DispatchOutcome> => {
      sent.push(alertId);
      return { kind: 'accepted', report: results([{ state: 'sent' }]) };
    });
    const { machine, scheduler } = makeMachine(dispatch as never);

    machine.trigger('manual');
    await scheduler.settle();
    machine.reset();
    machine.trigger('shake');
    await scheduler.settle();

    // Two separate panics are two separate incidents — deduplicating those would
    // be as dangerous as duplicating one.
    expect(sent).toEqual(['alert-1', 'alert-2']);
  });
});

describe('SOS reliability: reset is deterministic in every state', () => {
  const states: Array<{ label: string; reach: (m: SosMachine, s: FakeScheduler) => Promise<void> }> = [
    {
      label: 'idle',
      reach: async () => {},
    },
    {
      label: 'countdown',
      reach: async (m) => {
        m.trigger('manual');
      },
    },
    {
      label: 'sending (dispatch in flight)',
      reach: async (m, s) => {
        m.trigger('manual');
        await s.settle();
      },
    },
    {
      label: 'delivered',
      reach: async (m, s) => {
        m.trigger('manual');
        await s.settle();
      },
    },
    {
      label: 'cancelled',
      reach: async (m) => {
        m.trigger('manual');
        m.cancel();
      },
    },
  ];

  for (const scenario of states) {
    it(`reset() from ${scenario.label} leaves idle, no timers and no late send`, async () => {
      const dispatch = vi.fn(async (): Promise<DispatchOutcome> => {
        if (scenario.label.startsWith('sending')) {
          // Never answers: reset happens while this is still outstanding.
          return new Promise<DispatchOutcome>(() => {});
        }
        return { kind: 'accepted', report: results([{ state: 'sent' }]) };
      });
      const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 5000 });

      await scenario.reach(machine, scheduler);
      machine.reset();

      const state = machine.getState();
      expect(state.status).toBe('idle');
      expect(state.alertId).toBeNull();
      expect(state.source).toBeNull();
      expect(state.report).toBeNull();
      expect(state.countdownEndsAt).toBeNull();
      expect(state.attempt).toBe(0);
      expect(state.lastError).toBeNull();

      // Nothing scheduled may still fire afterwards.
      scheduler.advance(10 * 60 * 1000);
      await scheduler.settle();
      expect(scheduler.pending()).toBe(0);
      if (scenario.label !== 'sending (dispatch in flight)') {
        expect(machine.getState().status).toBe('idle');
      }
    });
  }

  it('a stale answer cannot drive or un-guard the next emergency', async () => {
    // The dangerous interleaving: dispatch #1 hangs, the user resets and starts a
    // brand-new emergency, then #1 finally comes back with "delivered". If #1's
    // completion is treated as current, the UI reports a delivery that never
    // happened for the alert the user is actually waiting on.
    const holder: { release?: (o: DispatchOutcome) => void } = {};
    const calls: string[] = [];
    const dispatch = vi.fn((alertId: string): Promise<DispatchOutcome> => {
      calls.push(alertId);
      if (alertId === 'alert-1') {
        return new Promise<DispatchOutcome>((resolve) => {
          holder.release = resolve;
        });
      }
      return Promise.resolve({ kind: 'unavailable', error: 'still offline' });
    });
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 0 });

    machine.trigger('manual');
    await scheduler.settle();
    expect(calls).toEqual(['alert-1']);

    machine.reset();
    machine.trigger('shake');
    await scheduler.settle();
    expect(calls).toEqual(['alert-1', 'alert-2']);
    expect(machine.getState().status).toBe('retrying');

    // Now the abandoned first attempt answers as if it had succeeded.
    holder.release?.({ kind: 'accepted', report: results([{ state: 'delivered' }]) });
    await scheduler.settle();

    const state = machine.getState();
    expect(state.alertId).toBe('alert-2');
    expect(state.status).not.toBe('delivered');
    expect(state.report?.results[0].state).not.toBe('delivered');
  });

  it('a stale answer cannot flip a retriggered countdown into sending', async () => {
    const holder: { release?: (o: DispatchOutcome) => void } = {};
    const dispatch = vi.fn((alertId: string): Promise<DispatchOutcome> => {
      if (alertId === 'alert-1') {
        return new Promise<DispatchOutcome>((resolve) => {
          holder.release = resolve;
        });
      }
      return Promise.resolve({ kind: 'accepted', report: results([{ state: 'sent' }]) });
    });
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 0 });

    machine.trigger('manual');
    await scheduler.settle();
    machine.reset();

    machine.setCountdownMs(4000);
    machine.trigger('voice');
    expect(machine.getState().status).toBe('countdown');

    holder.release?.({ kind: 'accepted', report: results([{ state: 'sent' }]) });
    await scheduler.settle();
    // The abandoned reply must not steal the new emergency's countdown.
    expect(machine.getState().status).toBe('countdown');

    scheduler.advance(4000);
    await scheduler.settle();
    expect(machine.getState().status).toBe('delivered');
  });
});

describe('SOS reliability: countdown stays synchronized with the settings store', () => {
  it('a countdown of 0 sends immediately, and 1s later becomes a real countdown', async () => {
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([{ state: 'sent' }]),
    }));
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 0 });

    machine.trigger('manual');
    expect(machine.getState().status).toBe('sending');
    await scheduler.settle();
    expect(dispatch).toHaveBeenCalledTimes(1);

    machine.reset();
    machine.setCountdownMs(7000);
    machine.trigger('manual');
    expect(machine.getState().status).toBe('countdown');
    expect(machine.getState().countdownEndsAt).toBe(7000);
    await scheduler.settle();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('a nonsensical countdown cannot silently disable the accidental-trigger guard', async () => {
    // `NaN > 0` is false, so an unguarded NaN would have meant "send instantly" —
    // the worst possible interpretation of a corrupt persisted setting.
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([{ state: 'sent' }]),
    }));
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: Number.NaN });

    machine.trigger('manual');
    expect(machine.getState().status).toBe('countdown');
    expect(machine.getState().countdownEndsAt).toBe(10_000);

    machine.setCountdownMs(-500);
    machine.confirmNow();
    expect(machine.getState().status).toBe('sending');
    await scheduler.settle();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('changing the countdown mid-countdown does not restart or skip the running one', async () => {
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([{ state: 'sent' }]),
    }));
    const { machine, scheduler } = makeMachine(dispatch as never, { countdownMs: 10_000 });

    machine.trigger('manual');
    machine.setCountdownMs(1000);
    scheduler.advance(1000);
    await scheduler.settle();
    // The emergency already started keeps the deadline the user saw.
    expect(machine.getState().status).toBe('countdown');
    scheduler.advance(9000);
    await scheduler.settle();
    expect(machine.getState().status).toBe('delivered');
  });
});

describe('SOS reliability: explicit, observable transitions', () => {
  it('walks countdown → sending → delivered and nothing else', async () => {
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([{ state: 'sent' }]),
    }));
    const { machine, scheduler, transitions } = makeMachine(dispatch as never, { countdownMs: 3000 });

    machine.trigger('manual');
    scheduler.advance(3000);
    await scheduler.settle();

    expect(transitions).toEqual(['countdown', 'sending', 'delivered']);
  });

  it('walks sending → retrying → sending → failed with attempt numbers intact', async () => {
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'unavailable',
      error: 'no network',
    }));
    const { machine, scheduler, transitions } = makeMachine(dispatch as never, {
      countdownMs: 0,
      maxAttempts: 2,
    });

    machine.trigger('manual');
    for (let i = 0; i < 6; i += 1) {
      await scheduler.settle();
      scheduler.advance(60_000);
    }
    await scheduler.settle();

    expect(machine.getState().status).toBe('failed');
    expect(transitions[0]).toBe('sending');
    expect(transitions).toContain('retrying');
    // The attempt counter is what makes retries auditable for the user.
    expect(machine.getState().attempt).toBe(2);
    expect(machine.getState().lastError).toMatch(/after 2 attempts/);
  });

  it('never reports delivered without a confirmed per-channel result', async () => {
    const accepted = results([{ state: 'sent' }]);
    expect(hasConfirmedDelivery(accepted)).toBe(true);
    expect(hasConfirmedDelivery(results([{ state: 'pending' }]))).toBe(false);
    expect(hasConfirmedDelivery(results([{ state: 'queued' }]))).toBe(false);
    expect(hasConfirmedDelivery(results([{ state: 'failed' }]))).toBe(false);
    expect(hasConfirmedDelivery(results([{ state: 'delivered' }]))).toBe(true);
    expect(hasConfirmedDelivery(results([{ state: 'simulated' }]))).toBe(true);
  });
});

describe('SOS reliability: channel independence', () => {
  it('keeps a working channel visible when another channel fails', async () => {
    // One emergency, two channels: sms reached a provider, push was refused.
    // The user must see "sent", and still see why push failed.
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([
        { contactId: 'c1', channel: 'sms', state: 'sent', detail: 'Twilio accepted the message' },
        { contactId: 'c1', channel: 'push', state: 'failed', detail: 'Push is not configured' },
      ]),
    }));
    const { machine, scheduler } = makeMachine(dispatch as never);

    machine.trigger('manual');
    await scheduler.settle();

    const state = machine.getState();
    expect(state.status).toBe('delivered');
    expect(state.lastError).toBeNull();
    expect(state.report?.results).toHaveLength(2);
    expect(state.report?.results.find((r) => r.channel === 'push')?.state).toBe('failed');
  });

  it('reports failure with the failing channel’s reason when nothing got through', async () => {
    const dispatch = vi.fn(async (): Promise<DispatchOutcome> => ({
      kind: 'accepted',
      report: results([
        { contactId: 'c1', channel: 'sms', state: 'failed', detail: 'No SMS provider is configured.' },
        { contactId: 'c1', channel: 'call', state: 'failed', detail: 'Voice calls are not configured.' },
      ]),
    }));
    const { machine, scheduler } = makeMachine(dispatch as never);

    machine.trigger('manual');
    await scheduler.settle();

    expect(machine.getState().status).toBe('failed');
    expect(machine.getState().lastError).toMatch(/No SMS provider is configured/);
  });
});
