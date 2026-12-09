/**
 * Incident event model.
 *
 * The load-bearing property: the log may never claim more than the evidence
 * supports. A `delivered` status without a provider reference is the exact
 * overstatement this app must never make.
 */
import { describe, expect, it } from 'vitest';

import {
  appendEvents,
  buildTimeline,
  channelStatusLabel,
  isTerminalSuccess,
  markSynced,
  normalizeChannelStatus,
  parseIncidentEvents,
  transitionEvents,
  unsyncedEvents,
  type IncidentEvent,
} from '@/core/incidents/incident-events';
import type { SosState } from '@/core/sos/sos-machine';

const event = (over: Partial<IncidentEvent> = {}): IncidentEvent => ({
  id: 'e1',
  alertId: 'a1',
  type: 'incident.created',
  at: '2026-10-21T10:00:00.000Z',
  ...over,
});

describe('normalizeChannelStatus', () => {
  it('never reports delivered without a provider reference', () => {
    expect(normalizeChannelStatus('delivered', { providerRef: null })).toBe('provider_accepted');
    expect(normalizeChannelStatus('delivered', {})).toBe('provider_accepted');
  });

  it('keeps delivered when a reference backs it', () => {
    expect(normalizeChannelStatus('delivered', { providerRef: 'SM123' })).toBe('delivered');
  });

  it('leaves simulated and skipped alone', () => {
    expect(normalizeChannelStatus('simulated')).toBe('simulated');
    expect(normalizeChannelStatus('skipped')).toBe('skipped');
  });

  it('treats an un-attempted acceptance claim as still queued', () => {
    expect(normalizeChannelStatus('provider_accepted', { attempted: false })).toBe('queued');
  });

  it('downgrades an unattempted success to attempted', () => {
    expect(normalizeChannelStatus('attempted')).toBe('attempted');
  });
});

describe('channelStatusLabel', () => {
  it('says plainly that a simulated result sent nothing', () => {
    expect(channelStatusLabel('simulated')).toMatch(/nothing was sent/);
  });

  it('does not call provider acceptance "delivered"', () => {
    expect(channelStatusLabel('provider_accepted')).toMatch(/unconfirmed/);
  });
});

describe('isTerminalSuccess', () => {
  it('counts simulated as stuck, not failed', () => {
    expect(isTerminalSuccess('simulated')).toBe(true);
    expect(isTerminalSuccess('failed')).toBe(false);
    expect(isTerminalSuccess('queued')).toBe(false);
  });
});

describe('appendEvents', () => {
  it('drops a replayed event and keeps the original', () => {
    const list = appendEvents([event()], [event({ at: '2026-10-21T11:00:00.000Z' })]);
    expect(list).toHaveLength(1);
    expect(list[0]!.at).toBe('2026-10-21T10:00:00.000Z');
  });

  it('appends new events in order', () => {
    const list = appendEvents([event()], [event({ id: 'e2', at: '2026-10-21T10:05:00.000Z' })]);
    expect(list.map((e) => e.id)).toEqual(['e1', 'e2']);
  });

  it('caps the log, dropping the oldest', () => {
    let list: IncidentEvent[] = [];
    for (let i = 0; i < 8; i += 1) {
      list = appendEvents(list, [event({ id: `e${i}` })], 5);
    }
    expect(list).toHaveLength(5);
    expect(list[0]!.id).toBe('e3');
  });
});

describe('sync watermark', () => {
  it('reports only unacknowledged events', () => {
    const list = [event(), event({ id: 'e2', syncedAt: '2026-10-21T10:00:00.000Z' })];
    expect(unsyncedEvents(list).map((e) => e.id)).toEqual(['e1']);
  });

  it('stamps acknowledged ids without touching the rest', () => {
    const stamped = markSynced([event(), event({ id: 'e2' })], ['e2'], '2026-10-21T12:00:00.000Z');
    expect(stamped[0]!.syncedAt).toBeUndefined();
    expect(stamped[1]!.syncedAt).toBe('2026-10-21T12:00:00.000Z');
  });

  it('does not overwrite an existing watermark', () => {
    const stamped = markSynced(
      [event({ syncedAt: '2026-10-21T09:00:00.000Z' })],
      ['e1'],
      '2026-10-21T12:00:00.000Z',
    );
    expect(stamped[0]!.syncedAt).toBe('2026-10-21T09:00:00.000Z');
  });
});

describe('buildTimeline', () => {
  it('returns null for an empty log', () => {
    expect(buildTimeline([])).toBeNull();
  });

  it('reconstructs channels and the trigger regardless of arrival order', () => {
    const timeline = buildTimeline([
      event({
        id: 'e2',
        type: 'channel.result',
        channel: 'sms',
        status: 'simulated',
        at: '2026-10-21T10:01:00.000Z',
      }),
      event({ id: 'e1', meta: { trigger: 'manual' } }),
    ]);

    expect(timeline?.alertId).toBe('a1');
    expect(timeline?.trigger).toBe('manual');
    expect(timeline?.channels.sms).toBe('simulated');
    expect(timeline?.firstEventAt).toBe('2026-10-21T10:00:00.000Z');
    expect(timeline?.fullyUnsynced).toBe(true);
  });
});

describe('transitionEvents', () => {
  const base = (over: Partial<SosState> = {}): SosState => ({
    status: 'idle',
    source: 'manual',
    alertId: 'a1',
    countdownEndsAt: null,
    attempt: 0,
    lastError: null,
    report: null,
    updatedAt: 0,
    ...over,
  });

  let seq = 0;
  const newId = () => `gen-${(seq += 1)}`;

  it('records creation and the countdown once', () => {
    const events = transitionEvents({
      previous: base(),
      next: base({ status: 'countdown' }),
      now: 1_000,
      newId,
    });
    expect(events.map((e) => e.type)).toEqual([
      'incident.created',
      'incident.countdown_started',
    ]);
    expect(events[0]!.meta).toEqual({ trigger: 'manual' });
  });

  it('records each dispatch attempt with its number', () => {
    const events = transitionEvents({
      previous: base({ status: 'sending', attempt: 1 }),
      next: base({ status: 'retrying', attempt: 2 }),
      now: 2_000,
      newId,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'incident.dispatch_attempted' });
    expect(events[0]!.meta).toEqual({ attempt: 2 });
  });

  it('records a cancellation', () => {
    const events = transitionEvents({
      previous: base({ status: 'countdown' }),
      next: base({ status: 'cancelled' }),
      now: 3_000,
      newId,
    });
    expect(events.map((e) => e.type)).toEqual(['incident.cancelled']);
  });

  it('records a failure with its reason', () => {
    const events = transitionEvents({
      previous: base({ status: 'sending' }),
      next: base({ status: 'failed', attempt: 3, lastError: 'timeout' }),
      now: 4_000,
      newId,
    });
    expect(events[0]).toMatchObject({ type: 'incident.failed', detail: 'timeout' });
  });

  it('records one channel result per recipient and never overstates mock', () => {
    const events = transitionEvents({
      previous: base({ status: 'sending' }),
      next: base({
        status: 'delivered',
        report: {
          alertId: 'a1',
          status: 'delivered',
          deliveryMode: 'mock',
          updatedAt: '2026-10-21T10:00:00.000Z',
          results: [
            { contactId: 'c1', contactName: 'Mom', channel: 'sms', state: 'simulated' },
          ],
        },
      }),
      now: 5_000,
      newId,
    });

    const results = events.filter((e) => e.type === 'channel.result');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      channel: 'sms',
      status: 'simulated',
      contactId: 'c1',
    });
  });

  it('maps the backend legacy `sent` to provider_accepted', () => {
    const events = transitionEvents({
      previous: base({ status: 'sending' }),
      next: base({
        status: 'delivered',
        report: {
          alertId: 'a1',
          status: 'delivered',
          deliveryMode: 'twilio',
          updatedAt: '2026-10-21T10:00:00.000Z',
          results: [{ contactId: 'c1', contactName: 'Mom', channel: 'sms', state: 'sent' }],
        },
      }),
      now: 6_000,
      newId,
    });

    const result = events.find((e) => e.type === 'channel.result');
    expect(result?.status).toBe('provider_accepted');
  });

  it('emits nothing for an unchanged state', () => {
    expect(
      transitionEvents({
        previous: base({ status: 'sending' }),
        next: base({ status: 'sending' }),
        now: 7_000,
        newId,
      }),
    ).toEqual([]);
  });

  it('emits nothing without an alert id', () => {
    expect(
      transitionEvents({
        previous: base({ alertId: null }),
        next: base({ alertId: null, status: 'countdown' }),
        now: 8_000,
        newId,
      }),
    ).toEqual([]);
  });
});

describe('parseIncidentEvents', () => {
  it('returns an empty log for corrupt data', () => {
    expect(parseIncidentEvents(null)).toEqual([]);
    expect(parseIncidentEvents('{oops')).toEqual([]);
    expect(parseIncidentEvents('{"a":1}')).toEqual([]);
  });

  it('drops entries missing an id or alertId', () => {
    const raw = JSON.stringify([event(), { type: 'x', at: 'y' }, null]);
    expect(parseIncidentEvents(raw).map((e) => e.id)).toEqual(['e1']);
  });
});
