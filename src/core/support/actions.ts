/**
 * Pure action layer for the Emergency Help screen.
 *
 * WHY THIS IS SEPARATE FROM THE SCREEN
 * Three promises are easy to break in UI code and easy to test here:
 *  1. Nothing dials without an explicit tap — and an emergency number needs a
 *     second, deliberate confirmation, because a mis-tap in a panic costs time.
 *  2. A `tel:` target is validated before it reaches the OS.
 *  3. A failed dial or failed website open produces an honest message. "Nothing
 *     happened" is never silence, and a dialer opening is never reported as a
 *     connected call.
 *
 * Nothing here imports React Native or Linking: the screen injects the opener,
 * so tests can assert exactly what was called (and that nothing was).
 */

export type LinePriority = 'emergency' | 'support';

export interface DialLine {
  id: string;
  number: string;
  tel: string;
  priority: LinePriority;
  name: string;
}

/** What a tap on a helpline should do next. */
export type CallDecision =
  | { kind: 'confirm'; lineId: string; prompt: string }
  | { kind: 'dial'; lineId: string; url: string }
  | { kind: 'invalid'; lineId: string; message: string };

/** Digits only: what a phone dialer accepts for a helpline short code. */
const DIALABLE = /^[0-9]{2,6}$/;

export function dialUrl(tel: string): string | null {
  const raw = String(tel ?? '').trim();
  // Only digits and ordinary separators: a value carrying letters or a scheme
  // is a data error, and silently stripping it into a different number could
  // dial the wrong place.
  if (!/^[0-9 ()-]+$/.test(raw)) return null;
  const cleaned = raw.replace(/[^0-9]/g, '');
  return DIALABLE.test(cleaned) ? `tel:${cleaned}` : null;
}

/**
 * Decide what a tap does.
 *
 * `confirmingId` is the line the user has already tapped once. Emergency lines
 * (112, 181, …) return `confirm` on the first tap and `dial` on the second;
 * support lines dial on the first tap. There is no path that dials without a tap.
 */
export function decideCall(line: DialLine, confirmingId: string | null): CallDecision {
  const url = dialUrl(line.tel);
  if (!url) {
    return {
      kind: 'invalid',
      lineId: line.id,
      message: `The number for ${line.name} is not in a dialable form, so nothing was opened.`,
    };
  }
  if (line.priority === 'emergency' && confirmingId !== line.id) {
    return {
      kind: 'confirm',
      lineId: line.id,
      prompt: `Call ${line.number} now? This is an emergency call to ${line.name}.`,
    };
  }
  return { kind: 'dial', lineId: line.id, url };
}

/** Honest wording after the OS accepted a dial intent. */
export const DIAL_OPENED_NOTE =
  'The phone’s dialler was opened. VigilGrace cannot tell whether the call connected, was answered, or was cancelled.';

export const DIAL_FAILED_NOTE =
  'The dialler could not be opened, so no call was placed. If this is an emergency, dial the number directly from your phone app.';

export const LINK_FAILED_NOTE =
  'That page could not be opened. You may be offline, or the site may be unreachable — the phone numbers on this screen still work without a connection.';

/**
 * Open a `tel:` or `https:` target through an injected opener.
 *
 * Never throws: the caller gets `{ ok: false, message }` and shows the honest
 * failure instead of an unhandled rejection.
 */
export async function openSafely(
  url: string,
  open: (target: string) => Promise<unknown>,
  failureMessage: string,
): Promise<{ ok: boolean; message: string | null }> {
  try {
    await open(url);
    return { ok: true, message: null };
  } catch {
    return { ok: false, message: failureMessage };
  }
}

/** https URLs only: no `javascript:`, `intent:`, or plain http. */
export function isSafeWebUrl(url: string): boolean {
  return /^https:\/\/[a-z0-9.-]+(\/|$)/i.test(url.trim());
}

/** gov.in (or a subdomain of it) is the only domain we call "official". */
export function isGovernmentUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'gov.in' || host.endsWith('.gov.in');
  } catch {
    return false;
  }
}
