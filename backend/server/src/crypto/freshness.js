/**
 * Server mirror of the envelope freshness / replay policy documented in
 * src/core/crypto/freshness.ts. The two files must stay in sync: a client that
 * seals to a different lifetime than the server accepts produces failed SOS
 * alerts, which is the worst possible failure mode for this app.
 *
 * RULES (normative wording lives in the client module):
 *   CLOCK_SKEW_MS    = 120000  tolerate unsynchronised device clocks
 *   ENVELOPE_TTL_MS  = 900000  a seal is acceptable for 15 minutes from `iat`
 *   accept iff  iat <= now + skew   and   exp >= now - skew   (`now` = server clock)
 *   REPLAY_WINDOW_MS = TTL + 2*skew  how long consumed material is remembered
 *   KEY_RETENTION_MS = 7 days   retired server KEM keys still decrypt
 *   SIGNER_GRACE_MS  = 7 days   a rotated device signing key is still accepted
 *
 * The client's clock is a claim, never a source of truth: `now` here is always
 * the server's own clock, which is why a device with a broken clock cannot
 * widen its own acceptance window.
 */

export const CLOCK_SKEW_MS = 120_000;
export const ENVELOPE_TTL_MS = 900_000;
export const REPLAY_WINDOW_MS = ENVELOPE_TTL_MS + 2 * CLOCK_SKEW_MS;
export const KEY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SIGNER_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Pure, injectable-clock freshness test. Same arithmetic as the client. */
export function checkFreshness(input, nowMs, skewMs = CLOCK_SKEW_MS) {
  const iat = input?.iat;
  const exp = input?.exp;
  if (!Number.isFinite(iat) || !Number.isFinite(exp)) {
    return { ok: false, reason: 'missing-timestamps', ageMs: null };
  }
  // Same ordering as the client: a beyond-skew future stamp reports
  // `issued-in-future` even when its (rewritten) exp is also in the past.
  if (iat > nowMs + skewMs) return { ok: false, reason: 'issued-in-future', ageMs: nowMs - iat };
  if (exp < iat || exp < nowMs - skewMs)
    return { ok: false, reason: 'expired', ageMs: nowMs - iat };
  return { ok: true, reason: 'ok', ageMs: nowMs - iat };
}

/**
 * Bounded replay memory: entries expire after `windowMs`, and the map is
 * size-capped so a flood of unique digests cannot grow it without bound.
 * Oldest-first eviction is sufficient here because every entry is stamped from
 * one monotonic verifier clock.
 */
export class ReplayCache {
  constructor(windowMs = REPLAY_WINDOW_MS, maxEntries = 50_000) {
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  get size() {
    return this.entries.size;
  }

  prune(nowMs) {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(key);
    }
  }

  /** Look without recording: used to answer a duplicate instead of re-sending. */
  peek(key, nowMs) {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  /** Returns the previously stored value, or records `value` and returns undefined. */
  consume(key, value, nowMs) {
    this.prune(nowMs);
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > nowMs) return hit.value;
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: nowMs + this.windowMs });
    return undefined;
  }

  clear() {
    this.entries.clear();
  }
}
