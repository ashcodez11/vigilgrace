/**
 * Emergency contact escalation policy (pure logic, unit-tested).
 *
 * THE POLICY, STATED PLAINLY
 *  - Contacts are tried in the user's saved priority order (1 first).
 *  - Each contact gets ONE attempt. VigilGrace cannot observe whether a call was
 *    answered — `tel:` only hands a number to the OS — so a "retry" would be a
 *    second guess, not a second attempt at the same person.
 *  - A contact is skipped when it has no dialable number.
 *  - At most `maxContacts` contacts are tried (default 5): an escalation chain
 *    that never ends is not a plan, it is a loop.
 *  - The next contact is offered after `ringTimeoutMs` (default 25 s) or when the
 *    user says the first one did not pick up.
 *
 * What this module deliberately does NOT claim: that a call connected, was
 * answered, or reached voicemail. Those are facts only the carrier has.
 */

import type { EmergencyContact } from '../types';

export interface EscalationPolicy {
  /** Contacts tried before escalation stops. */
  maxContacts: number;
  /** How long to wait before offering the next contact. */
  ringTimeoutMs: number;
}

export const DEFAULT_ESCALATION_POLICY: EscalationPolicy = Object.freeze({
  maxContacts: 5,
  ringTimeoutMs: 25_000,
});

export interface CallAttempt {
  contactId: string;
  name: string;
  phone: string;
  /** 1-based saved priority. */
  priority: number;
  /** 1-based position in this escalation, which may skip undialable contacts. */
  step: number;
}

/** A number the dialer can use: digits with an optional leading +. */
export function isDialable(phone: string): boolean {
  const digits = String(phone ?? '').replace(/[^\d]/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

/**
 * Build the ordered call plan from saved contacts.
 *
 * Sorting is stable on (priority, original index), so two contacts that somehow
 * share a priority keep a deterministic order instead of flipping between calls.
 */
export function planEscalation(
  contacts: EmergencyContact[],
  policy: EscalationPolicy = DEFAULT_ESCALATION_POLICY,
): CallAttempt[] {
  return contacts
    .map((contact, index) => ({
      contact,
      priority: Number.isInteger(contact.priority) ? (contact.priority as number) : index + 1,
      index,
    }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .filter((entry) => isDialable(entry.contact.phone))
    .slice(0, Math.max(0, policy.maxContacts))
    .map((entry, index) => ({
      contactId: entry.contact.id,
      name: entry.contact.name,
      phone: entry.contact.phone,
      priority: entry.priority,
      step: index + 1,
    }));
}

/**
 * The next contact to offer, given who has already been tried.
 *
 * Returns null when the plan is exhausted — the UI then says so instead of
 * silently redialling the first person.
 */
export function nextAttempt(plan: CallAttempt[], attemptedIds: string[]): CallAttempt | null {
  const tried = new Set(attemptedIds);
  return plan.find((attempt) => !tried.has(attempt.contactId)) ?? null;
}

/** Wording for the button/step label. Never implies the call connected. */
export function attemptLabel(attempt: CallAttempt, total: number): string {
  return `Call ${attempt.name} (priority ${attempt.priority}, ${attempt.step} of ${total})`;
}

/** Wording after the dialer was handed a number. */
export const DIALER_OPENED_NOTE =
  'The dialer was opened. VigilGrace cannot tell whether the call connected, was answered, or was cancelled.';
