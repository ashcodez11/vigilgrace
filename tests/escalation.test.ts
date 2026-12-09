/**
 * Escalation policy tests: priority order, bounded attempts, and the honest
 * "dialer opened is not a call" wording.
 */
import { describe, expect, it } from 'vitest';

import type { EmergencyContact } from '@/core/types';
import {
  DEFAULT_ESCALATION_POLICY,
  attemptLabel,
  isDialable,
  nextAttempt,
  planEscalation,
} from '@/core/contacts/escalation';

function contact(overrides: Partial<EmergencyContact> & { id: string }): EmergencyContact {
  return {
    name: overrides.id,
    phone: '+919000000001',
    verified: true,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

const FIVE: EmergencyContact[] = [
  contact({ id: 'c3', name: 'Third', phone: '+919000000003', priority: 3 }),
  contact({ id: 'c1', name: 'First', phone: '+919000000001', priority: 1 }),
  contact({ id: 'c5', name: 'Fifth', phone: '+919000000005', priority: 5 }),
  contact({ id: 'c2', name: 'Second', phone: '+919000000002', priority: 2 }),
  contact({ id: 'c4', name: 'Fourth', phone: '+919000000004', priority: 4 }),
];

describe('planEscalation', () => {
  it('follows the saved priority order, not creation or array order', () => {
    const plan = planEscalation(FIVE);
    expect(plan.map((a) => a.name)).toEqual(['First', 'Second', 'Third', 'Fourth', 'Fifth']);
    expect(plan.map((a) => a.step)).toEqual([1, 2, 3, 4, 5]);
    expect(plan[0].priority).toBe(1);
  });

  it('keeps all five saved contacts and stops after the policy limit', () => {
    expect(planEscalation(FIVE)).toHaveLength(5);
    expect(planEscalation(FIVE, { ...DEFAULT_ESCALATION_POLICY, maxContacts: 3 })).toHaveLength(3);
  });

  it('falls back to list order for contacts saved before priority existed', () => {
    const legacy = [contact({ id: 'a', name: 'A' }), contact({ id: 'b', name: 'B' })];
    expect(planEscalation(legacy).map((a) => a.name)).toEqual(['A', 'B']);
  });

  it('skips an undialable number rather than offering a dead step', () => {
    const mixed = [
      contact({ id: 'x', name: 'NoNumber', phone: '12', priority: 1 }),
      contact({ id: 'y', name: 'Real', phone: '+919000000009', priority: 2 }),
    ];
    const plan = planEscalation(mixed);
    expect(plan.map((a) => a.name)).toEqual(['Real']);
    expect(plan[0].step).toBe(1);
  });
});

describe('nextAttempt', () => {
  it('escalates to the next priority contact after a failed attempt', () => {
    const plan = planEscalation(FIVE);
    expect(nextAttempt(plan, [])?.name).toBe('First');
    expect(nextAttempt(plan, ['c1'])?.name).toBe('Second');
    expect(nextAttempt(plan, ['c1', 'c2'])?.name).toBe('Third');
  });

  it('ends the escalation instead of looping back to the first contact', () => {
    const plan = planEscalation(FIVE);
    expect(nextAttempt(plan, plan.map((a) => a.contactId))).toBeNull();
  });
});

describe('honest wording', () => {
  it('labels the step without claiming a call happened', () => {
    const plan = planEscalation(FIVE);
    expect(attemptLabel(plan[0], plan.length)).toBe('Call First (priority 1, 1 of 5)');
  });

  it('validates dialable numbers without inventing international prefixes', () => {
    expect(isDialable('+919000000001')).toBe(true);
    expect(isDialable('9000000001')).toBe(true);
    expect(isDialable('')).toBe(false);
    expect(isDialable('123')).toBe(false);
  });
});
