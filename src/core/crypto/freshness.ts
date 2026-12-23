/**
 * Authenticated-envelope freshness and replay policy.
 *
 * WHY THIS EXISTS
 * An ML-DSA signature proves *who* wrote an envelope and that it was not
 * tampered with. It says nothing about *when*, so a captured envelope stays
 * signature-valid forever. Without a freshness bound, a recorded envelope can be
 * replayed long after the emergency it describes — and a KEM ciphertext + nonce
 * pair that is ever reused under the same AEAD key silently breaks AES-GCM
 * confidentiality. These two properties are what this module pins down.
 *
 * DOCUMENTED RULES (the server mirrors them in
 * backend/server/src/crypto/freshness.js — change one, change the other):
 *
 *  CLOCK_SKEW_MS   = 120 000 (2 min)
 *      Tolerance for unsynchronised device clocks. An envelope may be stamped up
 *      to 2 minutes in the future and is still accepted; a certificate of the
 *      device's NTP status is not available, so a bounded, generous-enough skew
 *      is used instead of assuming synchronised clocks.
 *
 *  ENVELOPE_TTL_MS = 900 000 (15 min)
 *      `exp = iat + TTL`. Sized to survive the whole SOS retry ladder, NOT
 *      chosen for crypto strength: the state machine retries up to
 *      DEFAULT_SOS_OPTIONS.maxAttempts times with backoff capped at
 *      DEFAULT_SOS_OPTIONS.maxBackoffMs, each attempt can hold a 20 s request,
 *      and dispatchSos re-seals (new iat/exp) on every attempt. 15 minutes also
 *      bounds the durable offline queue's job lifetime, so a queued job can never
 *      outlive its own freshness proof.
 *
 *      Accept condition, with `now` the SERVER clock:
 *          iat <= now + CLOCK_SKEW_MS   and   exp >= now - CLOCK_SKEW_MS
 *      Rejection is explicit (`expired`, `issued-in-future`), never silent.
 *
 *  REPLAY_WINDOW_MS = ENVELOPE_TTL_MS + 2 * CLOCK_SKEW_MS
 *      How long consumed material is remembered. Anything older can no longer
 *      pass the accept test above, so forgetting it is safe; anything inside the
 *      window still can, so it must not be forgotten.
 *
 *  KEY_RETENTION_MS = 7 days — see server-keys rotation notes.
 *
 * AEAD NONCE UNIQUENESS (the invariant the replay cache actually protects)
 * AES-256-GCM is only secure when a (key, nonce) pair is used once. Here the key
 * is HKDF(ML-KEM shared secret), and the shared secret is a function of the KEM
 * ciphertext, so the uniqueness rule is:
 *
 *      for a given (kid, kemCipherText), the nonce MUST be unique.
 *
 * A correctly functioning client satisfies this by construction: every seal
 * draws a fresh KEM message random and a fresh 12-byte nonce from a CSPRNG
 * (src/services/random.ts → expo-crypto), so no key is ever used twice. The
 * client cannot however *prevent* a malicious or buggy client from replaying a
 * ciphertext or reusing randomness, so the server enforces the invariant and
 * rejects a violation with `replay-detected` rather than decrypting a second
 * plaintext under the same key.
 */

/** Tolerance for unsynchronised client/server clocks. */
export const CLOCK_SKEW_MS = 120_000;

/** How long a sealed envelope stays acceptable, measured from `iat`. */
export const ENVELOPE_TTL_MS = 900_000;

/** How long consumed material must be remembered (see module comment). */
export const REPLAY_WINDOW_MS = ENVELOPE_TTL_MS + 2 * CLOCK_SKEW_MS;

/**
 * How long a retired server KEM key stays usable for decryption. Must cover the
 * client's cached-key lifetime (24 h in sos-service) plus the whole freshness
 * window, so rotating the server key never orphans an envelope already in flight.
 */
export const KEY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a previously registered device signing key is still accepted after the
 * user rotates it. Covers envelopes sealed before the rotation completed.
 */
export const SIGNER_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export type FreshnessReason = 'ok' | 'missing-timestamps' | 'expired' | 'issued-in-future';

export interface FreshnessInput {
  iat?: number;
  exp?: number;
}

/**
 * Pure freshness check against a supplied clock — deterministic and testable.
 * `nowMs` is always the verifier's clock; the claimant never supplies it.
 */
export function checkFreshness(
  input: FreshnessInput,
  nowMs: number,
  skewMs: number = CLOCK_SKEW_MS,
): { ok: boolean; reason: FreshnessReason; ageMs: number | null } {
  const { iat, exp } = input;
  if (typeof iat !== 'number' || !Number.isFinite(iat) || typeof exp !== 'number' || !Number.isFinite(exp)) {
    return { ok: false, reason: 'missing-timestamps', ageMs: null };
  }
  // Future-stamp is checked before expiry so an envelope that is BOTH beyond the
  // skew and past its (rewritten) window is attributed to the claim that made it
  // unacceptable first — `issued-in-future`, not a misleading `expired`.
  if (iat > nowMs + skewMs) return { ok: false, reason: 'issued-in-future', ageMs: nowMs - iat };
  if (exp < iat || exp < nowMs - skewMs)
    return { ok: false, reason: 'expired', ageMs: nowMs - iat };
  return { ok: true, reason: 'ok', ageMs: nowMs - iat };
}

/** Stamp a seal: `iat = issuedAtMs`, `exp = iat + ttl`. */
export function expiryFor(issuedAtMs: number, ttlMs: number = ENVELOPE_TTL_MS): number {
  return issuedAtMs + ttlMs;
}

/** A bounded, monotonic-enough TTL for a queued job: never negative, never past the policy. */
export function clampTtl(requestedMs: number, maxMs: number = ENVELOPE_TTL_MS): number {
  if (!Number.isFinite(requestedMs) || requestedMs <= 0) return maxMs;
  return Math.min(Math.round(requestedMs), maxMs);
}

/**
 * Bounded LRU-ish memory for consumed material (envelope digests, KEM/nonce
 * pairs). Entries expire after `windowMs` and the map is size-capped so a
 * hostile stream of unique digests cannot grow server memory without bound.
 */
export class ReplayCache<T = true> {
  private entries = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly windowMs: number = REPLAY_WINDOW_MS,
    private readonly maxEntries = 50_000,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** Drop everything that can no longer pass the freshness test. */
  prune(nowMs: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) this.entries.delete(key);
    }
  }

  /** Look without recording: used to answer a duplicate instead of re-sending. */
  peek(key: string, nowMs: number): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  /**
   * Return the stored value when the key was already consumed inside the window,
   * otherwise record it and return undefined.
   */
  consume(key: string, value: T, nowMs: number): T | undefined {
    this.prune(nowMs);
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > nowMs) return hit.value;
    if (this.entries.size >= this.maxEntries) {
      // Oldest-first eviction: cheap, and sufficient because expiry is monotonic
      // in insertion order for a single verifier clock.
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: nowMs + this.windowMs });
    return undefined;
  }

  clear(): void {
    this.entries.clear();
  }
}
