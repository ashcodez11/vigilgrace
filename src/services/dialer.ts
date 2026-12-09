/**
 * Device dialer / SMS composer.
 *
 * The line this module exists to draw: **opening the dialer is not a call.**
 * `tel:` hands a number to the OS and returns immediately. The user may cancel,
 * the SIM may have no signal, the number may be wrong. Nothing here can observe
 * whether a call connected, was answered, or was even dialled — so nothing here
 * reports one. That is why there is no `callSucceeded` anywhere in this file.
 *
 * Server-side automatic calling is a different thing entirely and lives in the
 * backend dispatcher (`VIGILGRACE_VOICE_CALL_PROVIDER=twilio`), which can only
 * ever report `provider_accepted` — a carrier accepting the call request is not
 * a human answering.
 */

import { Linking, Platform } from 'react-native';

import { recordIncidentEvents } from './incident-log';

/** Digits, `+`, and the punctuation a dialer accepts. Anything else is refused. */
const SAFE_NUMBER = /^\+?[0-9 ()-]{3,20}$/;

export interface DialerResult {
  /** True when the OS accepted the `tel:` intent. Says nothing about the call. */
  opened: boolean;
  /** Set when the intent could not be handed to the OS. */
  reason?: string;
}

/** Strip formatting to the form the OS expects; returns null when unusable. */
export function normalizeDialNumber(phone: string): string | null {
  const raw = String(phone ?? '').trim();
  if (!SAFE_NUMBER.test(raw)) return null;
  const digits = raw.replace(/[^\d+]/g, '');
  const plus = digits.startsWith('+');
  const bare = digits.replace(/\+/g, '');
  if (bare.length < 3) return null;
  return `${plus ? '+' : ''}${bare}`;
}

/**
 * Hand a number to the device dialer.
 *
 * Records a `dialer.opened` timeline event when an alert is in progress, so the
 * record shows what the user was offered — not that a call happened.
 */
export async function openDialer(
  phone: string,
  options: { alertId?: string | null } = {},
): Promise<DialerResult> {
  const number = normalizeDialNumber(phone);
  if (!number) {
    return { opened: false, reason: 'That phone number cannot be dialled.' };
  }

  try {
    const supported = await Linking.canOpenURL(`tel:${number}`);
    if (!supported) {
      return { opened: false, reason: 'This device has no app that can make calls.' };
    }
    await Linking.openURL(`tel:${number}`);
  } catch (err) {
    return {
      opened: false,
      reason: err instanceof Error ? err.message : 'The dialer could not be opened.',
    };
  }

  const alertId = options.alertId;
  if (alertId) {
    void recordIncidentEvents([
      {
        id: `${alertId}-dialer-${Date.now()}`,
        alertId,
        type: 'dialer.opened',
        at: new Date().toISOString(),
        channel: 'call',
        // `attempted`, never `provider_accepted` or `delivered`: the OS opened a
        // dialer. Whether a call exists at all is unknown to this app.
        status: 'attempted',
        detail: 'Device dialer opened from VigilGrace. No call state is observable.',
      },
    ]);
  }

  return { opened: true };
}

export interface SmsComposerResult {
  opened: boolean;
  reason?: string;
}

/**
 * Open the device messaging app with a draft. The user still has to send it, and
 * VigilGrace cannot see whether they did.
 */
export async function openSmsComposer(
  phone: string,
  body: string,
  options: { alertId?: string | null } = {},
): Promise<SmsComposerResult> {
  const number = normalizeDialNumber(phone);
  if (!number) {
    return { opened: false, reason: 'That phone number cannot be messaged.' };
  }

  // iOS uses `&body=` on the sms scheme; Android's is `?body=`.
  const separator = Platform.OS === 'ios' ? '&' : '?';
  const url = `sms:${number}${separator}body=${encodeURIComponent(body.slice(0, 300))}`;

  try {
    await Linking.openURL(url);
  } catch (err) {
    return {
      opened: false,
      reason: err instanceof Error ? err.message : 'The messaging app could not be opened.',
    };
  }

  const alertId = options.alertId;
  if (alertId) {
    void recordIncidentEvents([
      {
        id: `${alertId}-composer-${Date.now()}`,
        alertId,
        type: 'dialer.opened',
        at: new Date().toISOString(),
        channel: 'sms',
        status: 'attempted',
        detail: 'SMS composer opened with a draft. Sending is not observable by VigilGrace.',
      },
    ]);
  }

  return { opened: true };
}
