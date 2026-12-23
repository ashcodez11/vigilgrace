/**
 * Regression suite for the on-device failure
 *
 *   crypto.getRandomValues() must be defined
 *
 * which appeared on a physical Android phone (Expo Go / Hermes) while every
 * Node test passed. The cause is `@noble/post-quantum`'s ML-DSA-65 signing:
 * with no `extraEntropy` option, `ml_dsa65.sign()` draws 32 bytes from
 * `globalThis.crypto.getRandomValues`. Hermes has no Web Crypto object at all,
 * Node does — so the defect was invisible to vitest and fatal on the phone.
 *
 * The suite therefore *removes* Web Crypto from the runtime instead of relying
 * on it, and checks three things:
 *   1. the library's default signing path is the exact thing that fails;
 *   2. sealing/signing succeed anyway, because entropy is injected from the
 *      expo-crypto CSPRNG (never Math.random, never a constant);
 *   3. the expo-crypto-backed Web Crypto shim installs when (and only when) the
 *      runtime lacks one.
 *
 * Statistical assertions here are sanity checks on length/non-repetition, not
 * evidence of cryptographic quality — that comes from the platform CSPRNG.
 */

import { randomBytes } from 'node:crypto';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ sealShouldFail: false, submits: 0 }));
const secureStore = new Map<string, string>();

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-device', () => ({ isDevice: true }));
vi.mock('expo-constants', () => ({
  default: { expoConfig: { extra: { apiBaseUrl: 'http://127.0.0.1:9' } } },
}));
vi.mock('expo-crypto', () => ({
  getRandomBytes: (length: number) => new Uint8Array(randomBytes(length)),
  randomUUID: () => '11111111-1111-4111-8111-111111111111',
}));
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => secureStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    secureStore.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    secureStore.delete(key);
  },
}));
vi.mock('expo-location', () => ({
  getForegroundPermissionsAsync: async () => ({ granted: false, canAskAgain: false, status: 'denied' }),
  requestForegroundPermissionsAsync: async () => ({ granted: false, canAskAgain: false, status: 'denied' }),
  getCurrentPositionAsync: async () => null,
  getLastKnownPositionAsync: async () => null,
}));
vi.mock('@/services/incident-log', () => ({ recordIncidentEvents: async () => {} }));
vi.mock('@/services/backend', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    payload: unknown;
    constructor(message: string, status: number, payload: unknown) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.payload = payload;
    }
  },
  fetchServerCrypto: async () => ({
    kemPublicKeyB64: 'AA==',
    sigPublicKeyB64: 'AA==',
    algorithms: { kem: 'ml-kem-768', signature: 'ml-dsa-65', aead: 'aes-256-gcm', hash: 'sha-256' },
    keyId: 'test-key',
  }),
  submitAlertEnvelope: async () => {
    state.submits += 1;
    throw new Error('submit should not be reached when sealing fails');
  },
}));
vi.mock('@/core/crypto/envelope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/crypto/envelope')>();
  return {
    ...actual,
    sealAlertEnvelope: (options: Parameters<typeof actual.sealAlertEnvelope>[0]) => {
      if (state.sealShouldFail) throw new Error('crypto.getRandomValues() must be defined');
      return actual.sealAlertEnvelope(options);
    },
  };
});

import { fromBase64, toBase64 } from '@/core/crypto/bytes';
import {
  openAlertEnvelope,
  sealAlertEnvelope,
  verifyEnvelopeSignature,
} from '@/core/crypto/envelope';
import {
  NONCE_BYTES,
  SIGN_ENTROPY_BYTES,
  generateKemKeyPair,
  generateSignatureKeyPair,
  sign,
  verify,
} from '@/core/crypto/pqc';
import type { EmergencyAlertPayload, UserProfile } from '@/core/types';
import { cryptoRandom, installWebCryptoRandom } from '@/services/random';
import { saveSession } from '@/services/session';
import { dispatchSos } from '@/services/sos-service';

/** Deterministic RNG — for reproducible key material only, never for sealing assertions. */
function seededRandom(seed = 7) {
  let s = seed >>> 0;
  return (len: number) => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      s = (s * 1664525 + 1013904223) >>> 0;
      out[i] = (s >>> 24) & 0xff;
    }
    return out;
  };
}

/** Hermes has no `globalThis.crypto`; emulate that instead of assuming Node. */
const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

function hideWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', {
    value: undefined,
    configurable: true,
    writable: true,
  });
}

function restoreWebCrypto(): void {
  if (cryptoDescriptor) {
    Object.defineProperty(globalThis, 'crypto', cryptoDescriptor);
  } else {
    Reflect.deleteProperty(globalThis as unknown as Record<string, unknown>, 'crypto');
  }
}

const payload: EmergencyAlertPayload = {
  alertId: '3f1c5f0e-0000-4000-8000-00000000beef',
  userId: 'user-1',
  createdAt: '2026-10-22T09:00:00.000Z',
  trigger: 'manual',
  location: null,
  message: 'SOS',
};

describe('randomness without Web Crypto (Hermes runtime)', () => {
  const serverKem = generateKemKeyPair(seededRandom(11));
  const signer = generateSignatureKeyPair(seededRandom(13));

  afterEach(() => {
    restoreWebCrypto();
  });

  it("reproduces the device failure: noble's default ML-DSA signing needs Web Crypto", () => {
    hideWebCrypto();
    const message = new Uint8Array([1, 2, 3]);
    expect(() => ml_dsa65.sign(message, signer.secretKey)).toThrow(
      /getRandomValues must be defined/,
    );
  });

  it('signs with injected CSPRNG entropy and verifies, with no global crypto at all', () => {
    hideWebCrypto();
    const message = new Uint8Array([1, 2, 3]);
    const signature = sign(message, signer.secretKey, cryptoRandom);
    expect(signature.length).toBe(ml_dsa65.lengths.signature);
    expect(verify(signature, message, signer.publicKey)).toBe(true);
    // A tampered message must not verify — the signature is still real crypto.
    expect(verify(signature, new Uint8Array([1, 2, 4]), signer.publicKey)).toBe(false);
  });

  it('uses one fresh entropy block per signature (hedged, not a constant)', () => {
    const entropyLengths: number[] = [];
    const counting = (len: number) => {
      entropyLengths.push(len);
      return cryptoRandom(len);
    };
    const first = sign(new Uint8Array([9]), signer.secretKey, counting);
    const second = sign(new Uint8Array([9]), signer.secretKey, counting);
    expect(entropyLengths).toEqual([SIGN_ENTROPY_BYTES, SIGN_ENTROPY_BYTES]);
    expect(SIGN_ENTROPY_BYTES).toBe(32);
    // Hedged signing: same message, different entropy → different signature,
    // both of which verify.
    expect(toBase64(first)).not.toBe(toBase64(second));
    expect(verify(second, new Uint8Array([9]), signer.publicKey)).toBe(true);
  });

  it('seals and opens an alert envelope with no global crypto', () => {
    hideWebCrypto();
    const envelope = sealAlertEnvelope({
      payload,
      serverKemPublicKey: serverKem.publicKey,
      signer,
      random: cryptoRandom,
    });

    expect(fromBase64(envelope.nonceB64).length).toBe(NONCE_BYTES);
    expect(verifyEnvelopeSignature(envelope)).toBe(true);

    const opened = openAlertEnvelope(envelope, serverKem.secretKey, { nowMs: Date.now() });
    expect(opened.payload.alertId).toBe(payload.alertId);
    expect(opened.payload.message).toBe('SOS');
  });

  it('never reuses a nonce across two seals of the same payload', () => {
    const a = sealAlertEnvelope({
      payload,
      serverKemPublicKey: serverKem.publicKey,
      signer,
      random: cryptoRandom,
    });
    const b = sealAlertEnvelope({
      payload,
      serverKemPublicKey: serverKem.publicKey,
      signer,
      random: cryptoRandom,
    });
    expect(a.nonceB64).not.toBe(b.nonceB64);
    expect(a.ctB64).not.toBe(b.ctB64);
    expect(a.sigB64).not.toBe(b.sigB64);
  });
});

describe('expo-crypto-backed Web Crypto shim', () => {
  afterEach(() => {
    restoreWebCrypto();
  });

  it('installs getRandomValues when the runtime has none, and noble then works unmodified', () => {
    const signer = generateSignatureKeyPair(seededRandom(17));
    hideWebCrypto();

    expect(installWebCryptoRandom()).toBe(true);
    const target = globalThis.crypto as Crypto;
    expect(typeof target.getRandomValues).toBe('function');

    const buffer = new Uint8Array(32);
    expect(target.getRandomValues(buffer)).toBe(buffer);
    const second = new Uint8Array(32);
    target.getRandomValues(second);
    expect(toBase64(buffer)).not.toBe(toBase64(second));

    // The point of the shim: library defaults that reach for Web Crypto work.
    expect(() => ml_dsa65.sign(new Uint8Array([4]), signer.secretKey)).not.toThrow();
  });

  it('enforces the 64 KiB Web Crypto quota instead of silently truncating', () => {
    hideWebCrypto();
    installWebCryptoRandom();
    expect(() => globalThis.crypto.getRandomValues(new Uint8Array(65_537))).toThrow(RangeError);
  });

  it('leaves a real Web Crypto implementation untouched', () => {
    const original = globalThis.crypto?.getRandomValues;
    expect(typeof original).toBe('function');
    expect(installWebCryptoRandom()).toBe(false);
    expect(globalThis.crypto.getRandomValues).toBe(original);
  });

  it('reports the exact requested byte length from the injected source', () => {
    expect(cryptoRandom(12).length).toBe(NONCE_BYTES);
    expect(cryptoRandom(32).length).toBe(SIGN_ENTROPY_BYTES);
  });
});

describe('a sealing failure is reported as permanent, not retried as transport', () => {
  const user: UserProfile = {
    id: 'user-1',
    email: 'owner@example.test',
    name: 'Owner',
    createdAt: '2026-10-01T00:00:00.000Z',
  };

  beforeEach(async () => {
    secureStore.clear();
    state.submits = 0;
    state.sealShouldFail = false;
    await saveSession('test-token', user);
  });

  it('returns a rejection with an actionable message and never calls the backend', async () => {
    state.sealShouldFail = true;
    const outcome = await dispatchSos({ alertId: payload.alertId, source: 'manual' });

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind === 'rejected') {
      expect(outcome.error).toMatch(/secure randomness/i);
      expect(outcome.error).toMatch(/getRandomValues/);
    }
    // `rejected` is terminal in SosMachine: one attempt, no retry ladder.
    expect(state.submits).toBe(0);
  });
});
