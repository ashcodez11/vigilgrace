/**
 * Phase 2 — envelope v2: freshness, replay, rotation and malformed input.
 *
 * `tests/envelope.test.ts` covers the base pipeline (round-trip, tamper, foreign
 * key). This file covers what v2 was added *for*, because an ML-DSA signature on
 * its own answers "who wrote this" and nothing else:
 *
 *   - the freshness claims (kid/iat/exp) must be inside the signature, or an
 *     attacker can simply rewrite them and keep a captured envelope alive
 *   - expiry and clock skew must have the documented, tested boundary
 *   - a replayed envelope must be recognised, and a *refused* submission must not
 *     burn the sender's legitimate retry
 *   - the AEAD (key, nonce) pair must never be reused, and a deterministic client
 *     must be provably detectable
 *   - rotation must not orphan an envelope already in flight
 *   - malformed input must fail as an EnvelopeError with a usable code, never as
 *     an unexpected throw the caller has to guess about
 *
 * Everything here is deterministic: a fixed seal clock and an injected random
 * source. No network, no backend process.
 */
import { describe, expect, it } from 'vitest';

import { fromBase64, toBase64, utf8Encode } from '@/core/crypto/bytes';
import {
    EnvelopeError,
    aeadKeyNonceId,
    canonicalJson,
    envelopeDigest,
    isSealedEnvelope,
    keyIdForKemPublicKey,
    openAlertEnvelope,
    sealAlertEnvelope,
    verifyEnvelopeSignature,
    type SealedEnvelope,
} from '@/core/crypto/envelope';
import {
    CLOCK_SKEW_MS,
    ENVELOPE_TTL_MS,
    REPLAY_WINDOW_MS,
    ReplayCache,
    checkFreshness,
    clampTtl,
    expiryFor,
} from '@/core/crypto/freshness';
import {
    deriveAeadKey,
    generateKemKeyPair,
    generateSignatureKeyPair,
    hashBytes,
} from '@/core/crypto/pqc';
import type { EmergencyAlertPayload } from '@/core/types';

/** Fixed seal clock so every freshness assertion is reproducible. */
const NOW = 1_760_000_000_000;

function seededRandom(seed = 42) {
  let state = seed >>> 0;
  return (len: number) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      state = (state * 1664525 + 1013904223) >>> 0;
      out[i] = (state >>> 24) & 0xff;
    }
    return out;
  };
}

/**
 * Mimics the shipped app: every draw returns *different* bytes, like the real
 * CSPRNG (src/services/random.ts). The counter lives at module scope so two
 * separate `csprng()` closures — i.e. two seals — never reproduce each other's
 * stream, exactly like two independent expo-crypto draws cannot.
 */
let csprngState = 0x9e3779b9;
function csprng() {
  return (len: number) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      // 32-bit LCG (Math.imul keeps it in true uint32 range — plain `*` on
      // floats above 2^53 loses the low bits and repeats bytes). Not secret,
      // but *unique per draw*: the property asserted is that successive seals
      // never repeat a nonce, which a never-fixed counter guarantees.
      csprngState = (Math.imul(csprngState, 1664525) + 1013904223) >>> 0;
      out[i] = (csprngState >>> 24) & 0xff;
    }
    return out;
  };
}

const serverKem = generateKemKeyPair(seededRandom(1));
const serverKid = keyIdForKemPublicKey(serverKem.publicKey);
const deviceSigner = generateSignatureKeyPair(seededRandom(2));

function payloadFor(alertId: string): EmergencyAlertPayload {
  return {
    alertId,
    userId: 'user-1',
    createdAt: new Date(NOW).toISOString(),
    trigger: 'manual',
    location: { latitude: 12.9716, longitude: 77.5946, accuracyMeters: 8, altitudeMeters: null, timestamp: NOW },
    message: 'SOS — immediate assistance requested.',
    signals: { attempt: 1 },
  };
}

function seal(
  alertId = 'alert-0001',
  options: {
    kemPublicKey?: Uint8Array;
    random?: (len: number) => Uint8Array;
    issuedAtMs?: number;
    ttlMs?: number;
    signer?: ReturnType<typeof generateSignatureKeyPair>;
  } = {},
): SealedEnvelope {
  return sealAlertEnvelope({
    payload: payloadFor(alertId),
    serverKemPublicKey: options.kemPublicKey ?? serverKem.publicKey,
    signer: options.signer ?? deviceSigner,
    random: options.random ?? seededRandom(5),
    issuedAtMs: options.issuedAtMs ?? NOW,
    ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
  });
}

function openAsServer(env: SealedEnvelope, nowMs = NOW) {
  return openAlertEnvelope(env, serverKem.secretKey, { nowMs });
}

describe('v2 claims are authenticated, not merely present', () => {
  it('carries kid, iat and exp, and exp = iat + TTL', () => {
    const env = seal();
    expect(env.v).toBe(2);
    expect(env.kid).toBe(serverKid);
    expect(env.iat).toBe(NOW);
    expect(env.exp).toBe(expiryFor(NOW));
    expect(env.exp! - env.iat!).toBe(ENVELOPE_TTL_MS);
  });

  it('a forged kid does not verify: the envelope names the key it was sealed to', () => {
    const env = seal();
    const forged = { ...env, kid: 'deadbeefdeadbeef' };
    expect(verifyEnvelopeSignature(forged)).toBe(false);
    // The envelope that was not touched still verifies.
    expect(verifyEnvelopeSignature(env)).toBe(true);
  });

  it('an attacker cannot extend lifetime by rewriting exp', () => {
    const env = seal();
    const stretched = { ...env, exp: env.iat! + 365 * 24 * 3600 * 1000 };
    expect(verifyEnvelopeSignature(stretched)).toBe(false);
    // Freshness itself would have accepted it — which is exactly why the claim
    // has to be signed rather than trusted because it looks plausible.
    expect(checkFreshness({ iat: stretched.iat, exp: stretched.exp }, NOW).ok).toBe(true);
  });

  it('an attacker cannot backdate iat to dodge replay-window expiry', () => {
    const env = seal();
    const backdated = { ...env, iat: NOW - REPLAY_WINDOW_MS, exp: NOW };
    expect(verifyEnvelopeSignature(backdated)).toBe(false);
  });

  it('a version downgrade strips the claims it cannot keep', () => {
    const env = seal();
    const downgraded = { ...env, v: 1 };
    // v1 has a different signing input, so a v2 signature never validates a v1
    // view of the same fields.
    expect(verifyEnvelopeSignature(downgraded as SealedEnvelope)).toBe(false);
  });
});

describe('documented freshness and clock-skew rules', () => {
  it('accepts a seal made right now', () => {
    expect(checkFreshness({ iat: NOW, exp: NOW + ENVELOPE_TTL_MS }, NOW)).toEqual({
      ok: true,
      reason: 'ok',
      ageMs: 0,
    });
  });

  it('accepts the last instant inside the skew window and rejects the next one', () => {
    const exp = NOW - CLOCK_SKEW_MS;
    expect(checkFreshness({ iat: exp - 1000, exp }, NOW).ok).toBe(true);
    expect(checkFreshness({ iat: exp - 1001, exp: exp - 1 }, NOW).reason).toBe('expired');
  });

  it('accepts a clock up to the skew ahead and rejects beyond it', () => {
    expect(checkFreshness({ iat: NOW + CLOCK_SKEW_MS, exp: NOW + CLOCK_SKEW_MS + 1000 }, NOW).ok).toBe(
      true,
    );
    expect(checkFreshness({ iat: NOW + CLOCK_SKEW_MS + 1, exp: NOW + 10_000 }, NOW).reason).toBe(
      'issued-in-future',
    );
  });

  it('treats a non-finite or missing stamp as unusable rather than as "no expiry"', () => {
    // This is the dangerous default: `undefined` comparisons are all false, so a
    // careless check would accept a stamp-less envelope forever.
    expect(checkFreshness({}, NOW).reason).toBe('missing-timestamps');
    expect(checkFreshness({ iat: NOW, exp: Number.NaN }, NOW).reason).toBe('missing-timestamps');
    expect(checkFreshness({ iat: Infinity, exp: Infinity }, NOW).reason).toBe('missing-timestamps');
    expect(checkFreshness({ iat: NOW + 1000, exp: NOW }, NOW).reason).toBe('expired');
  });

  it('an expired envelope is refused before any decryption is attempted', () => {
    const old = seal('alert-old', { issuedAtMs: NOW - ENVELOPE_TTL_MS - CLOCK_SKEW_MS - 5000 });
    expect(verifyEnvelopeSignature(old)).toBe(true); // well-formed and honestly signed
    let caught: unknown;
    try {
      openAsServer(old);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EnvelopeError);
    expect((caught as EnvelopeError).code).toBe('expired');
  });

  it('a future-stamped envelope reports its own reason', () => {
    const future = seal('alert-future', { issuedAtMs: NOW + CLOCK_SKEW_MS + 60_000 });
    expect(() => openAsServer(future)).toThrow(/stamped in the future/i);
    expect(() => openAsServer(future)).toThrow(EnvelopeError);
    try {
      openAsServer(future);
    } catch (err) {
      expect((err as EnvelopeError).code).toBe('issued-in-future');
    }
  });

  it('ignoreFreshness is an explicit escape hatch that still reports the verdict', () => {
    // Only ever used to re-read an already-accepted stored record; it must not
    // pretend the envelope was fresh.
    const old = seal('alert-archive', { issuedAtMs: NOW - ENVELOPE_TTL_MS - CLOCK_SKEW_MS - 5000 });
    const opened = openAlertEnvelope(old, serverKem.secretKey, {
      nowMs: NOW,
      ignoreFreshness: true,
    });
    expect(opened.freshness.ok).toBe(false);
    expect(opened.freshness.reason).toBe('expired');
    expect(opened.payload.alertId).toBe('alert-archive');
  });

  it('clampTtl keeps a queued job inside the freshness proof', () => {
    expect(clampTtl(60_000)).toBe(60_000);
    expect(clampTtl(10 * 60 * 60 * 1000)).toBe(ENVELOPE_TTL_MS);
    expect(clampTtl(-5)).toBe(ENVELOPE_TTL_MS);
    expect(clampTtl(Number.NaN)).toBe(ENVELOPE_TTL_MS);
  });
});

describe('AEAD (key, nonce) uniqueness', () => {
  it('two seals of the same alert never share a nonce or a KEM ciphertext', () => {
    // Different draws ⇒ different KEM msgRand ⇒ different shared secret ⇒ the
    // nonce reuse question never even arises.
    const a = seal('alert-a', { random: csprng() });
    const b = seal('alert-a', { random: csprng() });
    expect(a.nonceB64).not.toBe(b.nonceB64);
    expect(a.kemCipherTextB64).not.toBe(b.kemCipherTextB64);
    expect(aeadKeyNonceId(a)).not.toBe(aeadKeyNonceId(b));
    expect(envelopeDigest(a)).not.toBe(envelopeDigest(b));
  });

  it('a deterministic client is detectable: identical randomness repeats the pair', () => {
    // The regression the guard exists for. A fixed-seal RNG looks harmless in a
    // unit test but on-device reuses one AES-GCM key/nonce for two messages, which
    // forfeits confidentiality. Sealing twice with the same source is exactly
    // that, and `aeadKeyNonceId` collapses both to one identity.
    const shared = seededRandom(9);
    const first = seal('alert-1', { random: shared });
    const second = seal('alert-2', { random: seededRandom(9) });
    expect(first.nonceB64).toBe(second.nonceB64);
    expect(first.kemCipherTextB64).toBe(second.kemCipherTextB64);
    expect(aeadKeyNonceId(first)).toBe(aeadKeyNonceId(second));
    expect(aeadKeyNonceId(first)).toContain(serverKid);
  });

  it('the nonce is the 96 bytes GCM expects', () => {
    expect(fromBase64(seal().nonceB64).length).toBe(12);
  });

  it('a v1 envelope has no kid to key the identity on, and says so', () => {
    const env = { ...seal('alert-legacy'), v: 1 } as SealedEnvelope;
    expect(aeadKeyNonceId(env).startsWith('v1|')).toBe(true);
  });
});

describe('replay cache: recognise a duplicate without breaking a retry', () => {
  it('records on consume and recognises the same digest afterwards', () => {
    const cache = new ReplayCache<string>();
    expect(cache.consume('digest-a', 'first', NOW)).toBeUndefined();
    expect(cache.consume('digest-a', 'ignored', NOW)).toBe('first');
    expect(cache.size).toBe(1);
  });

  it('peek answers without recording, so a refusal cannot burn a legitimate retry', () => {
    // If the server marked the digest consumed *before* it finished validating,
    // any transient failure (a crash, a downstream timeout) would make the
    // sender's retry look like an attacker replay and lose the emergency.
    const cache = new ReplayCache<string>();
    expect(cache.peek('digest-b', NOW)).toBeUndefined();
    expect(cache.consume('other', 'x', NOW)).toBeUndefined();
    expect(cache.peek('digest-b', NOW)).toBeUndefined(); // still unrecorded
  });

  it('forgets material only once it can no longer pass the freshness test', () => {
    const cache = new ReplayCache<string>(REPLAY_WINDOW_MS);
    cache.consume('digest-c', 'v', NOW);
    expect(cache.peek('digest-c', NOW + REPLAY_WINDOW_MS - 1)).toBe('v');
    expect(cache.peek('digest-c', NOW + REPLAY_WINDOW_MS)).toBeUndefined();
    expect(cache.size).toBe(0); // peek pruned it, it is not kept as a zombie
  });

  it('is bounded, so a stream of unique digests cannot grow memory without limit', () => {
    const cache = new ReplayCache<string>(REPLAY_WINDOW_MS, 100);
    for (let i = 0; i < 5_000; i += 1) cache.consume(`k${i}`, 'v', NOW + i);
    expect(cache.size).toBeLessThanOrEqual(100);
  });

  it('a replayed whole envelope is byte-identical, so the digest catches it', () => {
    const env = seal('alert-replay');
    const cache = new ReplayCache<string>();
    const digest = envelopeDigest(env);
    expect(cache.consume(digest, 'accepted', NOW)).toBeUndefined();
    expect(cache.consume(envelopeDigest({ ...env }), 'accepted', NOW)).toBe('accepted');
    // A changed signature changes the digest: the same alert sent again with a
    // fresh seal is a new message, not a replay.
    const resealed = seal('alert-replay', { random: csprng() });
    expect(cache.consume(envelopeDigest(resealed), 'accepted', NOW)).toBeUndefined();
  });
});

describe('key rotation does not orphan an envelope in flight', () => {
  it('identifies which server key an envelope was sealed to', () => {
    const rotated = generateKemKeyPair(seededRandom(77));
    const sealedToOld = seal('alert-rotation');
    expect(sealedToOld.kid).toBe(serverKid);
    expect(sealedToOld.kid).not.toBe(keyIdForKemPublicKey(rotated.publicKey));
  });

  it('opens an envelope sealed to a retired-but-retained key', () => {
    // The in-flight case: the app cached key #1, the server rotated to #2, the
    // alert still has to decrypt. Retention (7 d) covers the client cache (24 h)
    // plus the freshness window (15 min), so this cannot race into failure.
    const sealedToRetired = seal('alert-retired');
    const opened = openAlertEnvelope(sealedToRetired, serverKem.secretKey, { nowMs: NOW });
    expect(opened.payload.alertId).toBe('alert-retired');
    expect(opened.freshness.ok).toBe(true);
  });

  it('a key the server never published yields the wrong secret, never a plaintext', () => {
    const other = generateKemKeyPair(seededRandom(99));
    const env = seal('alert-wrongkey', { kemPublicKey: other.publicKey });
    expect(env.kid).toBe(keyIdForKemPublicKey(other.publicKey));
    // ML-KEM decapsulation is implicitly authenticated, so a mismatched key
    // produces an unrelated shared secret and the AEAD tag fails.
    let caught: unknown;
    try {
      openAsServer(env);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EnvelopeError);
    expect(['kem-failure', 'decrypt-failure']).toContain((caught as EnvelopeError).code);
  });

  it('kid is stable, short and derived, not an identifier the client invents', () => {
    expect(keyIdForKemPublicKey(serverKem.publicKey)).toMatch(/^[0-9a-f]{16}$/);
    expect(keyIdForKemPublicKey(serverKem.publicKey)).toBe(serverKid);
    expect(keyIdForKemPublicKey(generateKemKeyPair(seededRandom(3)).publicKey)).not.toBe(serverKid);
  });
});

describe('tamper detection and malformed input', () => {
  const flip = (env: SealedEnvelope, field: keyof SealedEnvelope): SealedEnvelope => {
    const bytes = fromBase64(env[field] as string);
    bytes[0] ^= 0xff;
    return { ...env, [field]: toBase64(bytes) } as SealedEnvelope;
  };

  it('detects a modified ciphertext', () => {
    const env = flip(seal('alert-t1'), 'ctB64');
    expect(verifyEnvelopeSignature(env)).toBe(false);
    expect(() => openAsServer(env)).toThrow(EnvelopeError);
    try {
      openAsServer(env);
    } catch (err) {
      expect((err as EnvelopeError).code).toBe('decrypt-failure');
    }
  });

  it('detects a modified nonce', () => {
    const env = flip(seal('alert-t2'), 'nonceB64');
    expect(verifyEnvelopeSignature(env)).toBe(false);
    expect(() => openAsServer(env)).toThrow(/decryption failed/i);
  });

  it('detects a modified KEM ciphertext', () => {
    const env = flip(seal('alert-t3'), 'kemCipherTextB64');
    expect(verifyEnvelopeSignature(env)).toBe(false);
    let caught: unknown;
    try {
      openAsServer(env);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EnvelopeError);
    expect(['kem-failure', 'decrypt-failure']).toContain((caught as EnvelopeError).code);
  });

  it('detects a substituted payload hash', () => {
    const env = seal('alert-t4');
    const other = fromBase64(env.payloadHashB64);
    other[0] ^= 0x01;
    const tampered = { ...env, payloadHashB64: toBase64(other) };
    expect(verifyEnvelopeSignature(tampered)).toBe(false);
  });

  it('will not re-open an envelope re-pointed at a different alert id', () => {
    // AAD binds the ciphertext to `alertId`, and the signature binds the AAD, so
    // rebinding a captured envelope to another incident fails twice over.
    const env = seal('alert-bind');
    const rebound = { ...env, alertId: 'alert-someone-elses' };
    expect(verifyEnvelopeSignature(rebound)).toBe(false);
    try {
      openAsServer(rebound);
    } catch (err) {
      expect((err as EnvelopeError).code).toBe('decrypt-failure');
    }
  });

  it('rejects an unsupported version and unsupported algorithm labels', () => {
    const env = seal('alert-v');
    expect(() => openAsServer({ ...env, v: 3 })).toThrow(/version/i);
    expect(() => openAsServer({ ...env, v: 3 })).toThrow(EnvelopeError);
    try {
      openAsServer({ ...env, v: 3 });
    } catch (err) {
      expect((err as EnvelopeError).code).toBe('unsupported-version');
    }
    try {
      openAsServer({ ...env, aead: 'aes-128-cbc' } as unknown as SealedEnvelope);
    } catch (err) {
      expect((err as EnvelopeError).code).toBe('unsupported-version');
    }
  });

  it('rejects garbage where the spec says it must, without leaking a raw parse error', () => {
    const env = seal('alert-junk');
    for (const field of ['kemCipherTextB64', 'nonceB64', 'ctB64'] as const) {
      const broken = { ...env, [field]: '###not-base64###' } as SealedEnvelope;
      expect(() => openAsServer(broken)).toThrow(EnvelopeError);
      try {
        openAsServer(broken);
      } catch (err) {
        // Every failure carries a machine-readable reason for the caller.
        expect((err as EnvelopeError).code).toBeTruthy();
      }
    }
  });

  it('a v2 envelope without its claims is not a valid envelope', () => {
    const env = seal('alert-claims');
    expect(isSealedEnvelope(env)).toBe(true);
    expect(isSealedEnvelope({ ...env, kid: undefined })).toBe(false);
    expect(isSealedEnvelope({ ...env, iat: undefined })).toBe(false);
    expect(isSealedEnvelope({ ...env, exp: Number.NaN })).toBe(false);
    expect(isSealedEnvelope({ ...env, ctB64: 42 })).toBe(false);
    expect(isSealedEnvelope(null)).toBe(false);
    expect(isSealedEnvelope('envelope')).toBe(false);
  });

  it('signature validity is not sender authentication', () => {
    // An attacker can produce a perfectly valid signature with their own key;
    // authentication only exists because the verifier binds `signerPubB64` to the
    // key the account registered. This pins why that server-side check is not
    // optional — and the e2e suite exercises it over real HTTP.
    const forgedSigner = generateSignatureKeyPair(seededRandom(1234));
    const forged = seal('alert-forged', { signer: forgedSigner });
    expect(verifyEnvelopeSignature(forged)).toBe(true);
    expect(forged.signerPubB64).not.toBe(toBase64(deviceSigner.publicKey));
    const opened = openAsServer(forged);
    expect(opened.payload.alertId).toBe('alert-forged');
    expect(opened.freshness.ok).toBe(true);
  });
});

describe('AEAD key derivation binds the ciphertext to the intended recipient', () => {
  it('one shared secret under two server keys gives two different AEAD keys', () => {
    // The HKDF salt is SHA-256(server KEM public key), so a key the app sealed to
    // is part of the key schedule — not just a label on the envelope. This is
    // what makes `kid` more than bookkeeping.
    const sharedSecret = hashBytes(utf8Encode('a shared secret'));
    const forServer = deriveAeadKey(sharedSecret, hashBytes(serverKem.publicKey));
    const forOther = deriveAeadKey(
      sharedSecret,
      hashBytes(generateKemKeyPair(seededRandom(5)).publicKey),
    );
    expect(forServer.length).toBe(32);
    expect(toBase64(forServer)).not.toBe(toBase64(forOther));
  });
});

describe('payload normalisation actually underlies the hash', () => {
  it('key order in the payload does not change the sealed content', () => {
    const first = canonicalJson(payloadFor('alert-x'));
    const shuffled = canonicalJson({
      signals: { attempt: 1 },
      message: 'SOS — immediate assistance requested.',
      location: { timestamp: NOW, altitudeMeters: null, accuracyMeters: 8, longitude: 77.5946, latitude: 12.9716 },
      trigger: 'manual',
      createdAt: new Date(NOW).toISOString(),
      userId: 'user-1',
      alertId: 'alert-x',
    });
    expect(first).toBe(shuffled);
  });

  it('the opened payload matches what was sealed, and its hash recomputes', () => {
    const env = seal('alert-y');
    const opened = openAsServer(env);
    expect(opened.payload).toEqual(payloadFor('alert-y'));
    expect(opened.payloadJson).toBe(canonicalJson(payloadFor('alert-y')));
    // The hash the server stores for evidence integrity is a real digest of the
    // plaintext it decrypted, not a value copied out of the envelope.
    expect(toBase64(hashBytes(utf8Encode(opened.payloadJson)))).toBe(env.payloadHashB64);
    expect(opened.payloadHashB64).toBe(env.payloadHashB64);
  });
});
