/**
 * Durable incident records.
 *
 * The property that matters: an emergency that never reached the backend must
 * survive a process death and be *reported* on the next launch — without ever
 * being re-sent automatically, and without a corrupt cache crashing the app.
 */
import { describe, expect, it } from 'vitest';

import {
  MAX_PENDING_INCIDENTS,
  describePendingIncident,
  parsePendingIncidents,
  pendingAction,
  recoverableIncidents,
  removePending,
  toPendingIncident,
  upsertPending,
  type PendingIncident,
} from '@/core/sos/pending-incidents';
import type { SosState } from '@/core/sos/sos-machine';

const baseState = (over: Partial<SosState> = {}): SosState => ({
  status: 'idle',
  source: 'manual',
  alertId: 'alert-1',
  countdownEndsAt: null,
  attempt: 0,
  lastError: null,
  report: null,
  updatedAt: 1_000,
  ...over,
});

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

describe('pendingAction', () => {
  it('removes the record once the backend owns the alert', () => {
    expect(pendingAction(baseState({ status: 'delivered' }))).toBe('remove');
  });

  it('removes the record when the user cancels', () => {
    expect(pendingAction(baseState({ status: 'cancelled' }))).toBe('remove');
  });

  it('saves while a countdown is running', () => {
    expect(pendingAction(baseState({ status: 'countdown' }))).toBe('save');
  });

  it('saves while sending and retrying', () => {
    expect(pendingAction(baseState({ status: 'sending' }))).toBe('save');
    expect(pendingAction(baseState({ status: 'retrying' }))).toBe('save');
  });

  it('saves a failed alert so it can be retried later', () => {
    expect(pendingAction(baseState({ status: 'failed' }))).toBe('save');
  });

  it('removes nothing when there is no alert id', () => {
    expect(pendingAction(baseState({ alertId: null }))).toBe('remove');
  });
});

describe('toPendingIncident', () => {
  it('never invents a record without an alert id or source', () => {
    expect(toPendingIncident(baseState({ alertId: null }), 5_000)).toBeNull();
    expect(toPendingIncident(baseState({ source: null }), 5_000)).toBeNull();
  });

  it('carries the attempt count and last error through', () => {
    const record = toPendingIncident(
      baseState({ status: 'retrying', attempt: 3, lastError: 'timeout' }),
      5_000,
    );
    expect(record).toMatchObject({ alertId: 'alert-1', attempt: 3, lastError: 'timeout' });
    expect(record?.updatedAt).toBe(5_000);
  });
});

describe('upsertPending', () => {
  it('preserves the original creation time across retries', () => {
    const first = upsertPending([], incident({ createdAt: 1_000 }));
    const second = upsertPending(first, incident({ createdAt: 9_999, status: 'retrying' }));

    expect(second).toHaveLength(1);
    expect(second[0]!.createdAt).toBe(1_000);
    expect(second[0]!.status).toBe('retrying');
  });

  it('keeps newest first', () => {
    const list = upsertPending([incident({ alertId: 'a' })], incident({ alertId: 'b' }));
    expect(list.map((i) => i.alertId)).toEqual(['b', 'a']);
  });

  it('caps the stored history', () => {
    let list: PendingIncident[] = [];
    for (let i = 0; i < MAX_PENDING_INCIDENTS + 5; i += 1) {
      list = upsertPending(list, incident({ alertId: `alert-${i}` }));
    }
    expect(list).toHaveLength(MAX_PENDING_INCIDENTS);
  });
});

describe('removePending', () => {
  it('drops only the requested incident', () => {
    const list = [incident({ alertId: 'a' }), incident({ alertId: 'b' })];
    expect(removePending(list, 'a').map((i) => i.alertId)).toEqual(['b']);
  });
});

describe('recoverableIncidents', () => {
  it('surfaces an interrupted send', () => {
    const list = [
      incident({ alertId: 'a', status: 'sending' }),
      incident({ alertId: 'b', status: 'failed' }),
      incident({ alertId: 'c', status: 'countdown' }),
    ];
    expect(recoverableIncidents(list).map((i) => i.alertId)).toEqual(['a', 'b', 'c']);
  });
});

describe('describePendingIncident', () => {
  it('says plainly that a killed countdown sent nothing', () => {
    expect(describePendingIncident(incident({ status: 'countdown' }))).toContain('never finished');
  });

  it('does not claim delivery for an interrupted send', () => {
    const text = describePendingIncident(incident({ status: 'sending', attempt: 2 }));
    expect(text).toContain('unconfirmed');
    expect(text).not.toMatch(/delivered/i);
  });
});

describe('parsePendingIncidents', () => {
  it('returns an empty list for missing or corrupt data', () => {
    expect(parsePendingIncidents(null)).toEqual([]);
    expect(parsePendingIncidents('{not json')).toEqual([]);
    expect(parsePendingIncidents('{"a":1}')).toEqual([]);
  });

  it('drops entries without a usable alert id', () => {
    const raw = JSON.stringify([
      { alertId: 'ok', createdAt: 1, updatedAt: 2, status: 'failed' },
      { createdAt: 1, updatedAt: 2 },
      null,
    ]);
    expect(parsePendingIncidents(raw).map((i) => i.alertId)).toEqual(['ok']);
  });

  it('defaults missing fields instead of throwing', () => {
    const raw = JSON.stringify([{ alertId: 'ok', createdAt: 1, updatedAt: 2 }]);
    expect(parsePendingIncidents(raw)[0]).toMatchObject({
      source: 'manual',
      status: 'failed',
      attempt: 0,
      lastError: null,
    });
  });
});
