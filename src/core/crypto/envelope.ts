/**
 * Sealed emergency-alert envelope.
 *
 * Pipeline (correct separation of cryptographic roles):
 *   payload --AES-256-GCM--> ciphertext      (message confidentiality)
 *   shared secret --HKDF-SHA-256--> AEAD key (key derivation from ML-KEM output)
 *   ML-KEM-768 encapsulation --------------> transport of the shared secret
 *   ML-DSA-65 signature --------------------> authenticity + integrity
 *   SHA-256 payload hash ------------------> evidence integrity / audit
 *
 * The envelope is transport-agnostic JSON (base64 binary fields) so it can be
 * POSTed over HTTPS to the backend, which decapsulates with its private
 * ML-KEM key, verifies the ML-DSA signature against the user's registered
 * public key, decrypts, and checks the payload hash.
 *
 * VERSION 2 adds the properties a signature alone cannot provide (see
 * src/core/crypto/freshness.ts for the policy):
 *   kid — which server KEM key this was sealed to, so the server can rotate keys
 *         without orphaning envelopes that are already in flight
 *   iat — when it was sealed (server clock is never trusted from the client)
 *   exp — when it stops being acceptable, so a captured envelope dies
 *
 * HONEST SCOPE: this seals an alert so that only the VigilGrace backend can read
 * it and the backend can prove which device signed it. It is *server-sealed*, not
 * end-to-end encryption to the emergency contact: the backend holds the KEM secret
 * key, decrypts the alert and sends the contact an SMS in the clear. A contact's
 * device cannot authenticate or decrypt this envelope today, so the app must not
 * describe this path as E2EE.
 */

import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';

import type { EmergencyAlertPayload } from '../types';
import { fromBase64, toBase64, utf8Decode, utf8Encode, type RandomSource } from './bytes';
import { ENVELOPE_TTL_MS, checkFreshness, expiryFor, type FreshnessReason } from './freshness';
import {
    CONTENT_HASH_ALGORITHM,
    KEM_ALGORITHM,
    SIGNATURE_ALGORITHM,
    SYMMETRIC_ALGORITHM,
    aeadDecrypt,
    aeadEncrypt,
    decapsulate,
    deriveAeadKey,
    encapsulate,
    hashBytes,
    sign,
    verify,
    type AeadKey,
    type SignatureKeyPair,
} from './pqc';

export const ENVELOPE_VERSION = 2;
/** Format still readable while older installs are in the field. Never sealed. */
export const LEGACY_ENVELOPE_VERSION = 1;

export interface SealedEnvelope {
  v: number;
  alertId: string;
  kem: typeof KEM_ALGORITHM;
  sigAlg: typeof SIGNATURE_ALGORITHM;
  aead: typeof SYMMETRIC_ALGORITHM;
  hashAlg: typeof CONTENT_HASH_ALGORITHM;
  /** id of the server KEM public key this envelope is sealed to (v2+ only). */
  kid?: string;
  /** seal time, ms epoch (v2+ only). */
  iat?: number;
  /** last instant the server should accept this envelope, ms epoch (v2+ only). */
  exp?: number;
  kemCipherTextB64: string;
  nonceB64: string;
  ctB64: string;
  sigB64: string;
  signerPubB64: string;
  payloadHashB64: string;
}

/**
 * Compute the short id of a server KEM public key: first 8 bytes of its
 * SHA-256, hex. Deterministic, non-secret, and stable across client and server
 * so a cached key can be recognised after a rotation.
 */
export function keyIdForKemPublicKey(publicKey: Uint8Array): string {
  return Array.from(hashBytes(publicKey))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * Deterministic signing input, mirrored byte-for-byte by the backend.
 * v1 keeps its historical field list; v2 appends kid|iat|exp so that the key
 * version and the freshness claims are covered by the signature.
 */
function signingInput(env: Omit<SealedEnvelope, 'sigB64'>): Uint8Array {
  const base = [
    env.v,
    env.alertId,
    env.kem,
    env.sigAlg,
    env.aead,
    env.hashAlg,
    env.kemCipherTextB64,
    env.nonceB64,
    env.ctB64,
    env.signerPubB64,
    env.payloadHashB64,
  ];
  if (env.v >= 2) {
    if (typeof env.kid !== 'string' || !env.kid) throw new Error('v2 envelope requires kid');
    if (typeof env.iat !== 'number' || typeof env.exp !== 'number') {
      throw new Error('v2 envelope requires iat and exp');
    }
    base.push(env.kid, String(env.iat), String(env.exp));
  }
  return utf8Encode(base.join('|'));
}

/** AAD binds the ciphertext to its alert id and format version. */
function aadFor(alertId: string, version: number = ENVELOPE_VERSION): Uint8Array {
  return utf8Encode(`vigilgrace/sos/envelope/v${version}|${alertId}`);
}

export interface SealOptions {
  payload: EmergencyAlertPayload;
  serverKemPublicKey: Uint8Array;
  signer: SignatureKeyPair;
  random: RandomSource;
  /** Seal clock. Injectable so tests are deterministic. */
  issuedAtMs?: number;
  /** Freshness lifetime; clamped to ENVELOPE_TTL_MS by the policy. */
  ttlMs?: number;
  /** Override the derived key id (tests only). */
  serverKeyId?: string;
}

export function sealAlertEnvelope(options: SealOptions): SealedEnvelope {
  const { payload, serverKemPublicKey, signer, random } = options;
  const issuedAtMs = options.issuedAtMs ?? Date.now();
  const ttlMs = options.ttlMs ?? ENVELOPE_TTL_MS;
  const exp = expiryFor(issuedAtMs, ttlMs);
  const kid = options.serverKeyId ?? keyIdForKemPublicKey(serverKemPublicKey);
  const plaintextBytes = utf8Encode(canonicalJson(payload));
  const { cipherText, sharedSecret } = encapsulate(serverKemPublicKey, random);
  const salt = hashBytes(serverKemPublicKey);
  const key: AeadKey = deriveAeadKey(sharedSecret, salt);
  const aad = aadFor(payload.alertId, ENVELOPE_VERSION);
  const { nonce, ciphertext } = aeadEncrypt(key, plaintextBytes, aad, random);
  const payloadHash = hashBytes(plaintextBytes);

  const unsigned: Omit<SealedEnvelope, 'sigB64'> = {
    v: ENVELOPE_VERSION,
    alertId: payload.alertId,
    kem: KEM_ALGORITHM,
    sigAlg: SIGNATURE_ALGORITHM,
    aead: SYMMETRIC_ALGORITHM,
    hashAlg: CONTENT_HASH_ALGORITHM,
    kid,
    iat: issuedAtMs,
    exp,
    kemCipherTextB64: toBase64(cipherText),
    nonceB64: toBase64(nonce),
    ctB64: toBase64(ciphertext),
    signerPubB64: toBase64(signer.publicKey),
    payloadHashB64: toBase64(payloadHash),
  };

  const signature = sign(signingInput(unsigned), signer.secretKey, random);
  return { ...unsigned, sigB64: toBase64(signature) };
}

export class EnvelopeError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'unsupported-version'
      | 'bad-signature'
      | 'kem-failure'
      | 'decrypt-failure'
      | 'payload-hash-mismatch'
      | 'expired'
      | 'issued-in-future'
      | 'replay-detected'
      | 'unknown-key-version'
      | 'malformed',
  ) {
    super(message);
    this.name = 'EnvelopeError';
  }
}

/** Verify the ML-DSA signature. Caller must check signerPub against registration. */
export function verifyEnvelopeSignature(env: SealedEnvelope): boolean {
  try {
    const { sigB64, ...unsigned } = env;
    return verify(fromBase64(sigB64), signingInput(unsigned), fromBase64(env.signerPubB64));
  } catch {
    return false;
  }
}

/**
 * Stable identity of a whole envelope (signature included). Used by the server's
 * replay cache: two submissions with the same digest are the same message, so
 * the second can be answered from the first verdict instead of re-delivering.
 */
export function envelopeDigest(env: SealedEnvelope): string {
  return Array.from(hashBytes(utf8Encode(canonicalJson(env))))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Identity of the AEAD key material: (kid, KEM ciphertext, nonce). A second
 * envelope sharing this triple while differing elsewhere would decrypt a second
 * plaintext under the same key/nonce, which AES-GCM cannot tolerate.
 */
export function aeadKeyNonceId(env: SealedEnvelope): string {
  const kemHash = Array.from(hashBytes(fromBase64(env.kemCipherTextB64)))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  // `kid` is a v2 claim. A v1 envelope carries none — even if a downgraded
  // JSON still has a kid field lying around, it is not signed over at v1 and
  // must not be trusted to key the identity. Such envelopes are labelled so the
  // server can see exactly how much legacy material is still arriving.
  const kidLabel = env.v >= 2 ? env.kid ?? 'missing-kid' : 'v1';
  return `${kidLabel}|${kemHash}|${env.nonceB64}`;
}

export interface OpenOptions {
  /** Server clock for the freshness test. Required for v2 envelopes. */
  nowMs?: number;
  /** Skip the freshness test (recipient-side replay of a stored record only). */
  ignoreFreshness?: boolean;
  /** Documented clock tolerance. */
  skewMs?: number;
}

export interface OpenedEnvelope {
  payload: EmergencyAlertPayload;
  payloadJson: string;
  payloadHashB64: string;
  /** Freshness verdict for v2 envelopes; `ageMs` is how old the seal was. */
  freshness: { ok: boolean; reason: FreshnessReason; ageMs: number | null };
}

/**
 * Decapsulate + decrypt + verify payload hash + enforce freshness.
 * Signature verification is separate (verifyEnvelopeSignature) because the
 * server must compare signerPub against the key registered for the user.
 */
export function openAlertEnvelope(
  env: SealedEnvelope,
  serverKemSecretKey: Uint8Array,
  options: OpenOptions = {},
): OpenedEnvelope {
  if (env.v !== ENVELOPE_VERSION && env.v !== LEGACY_ENVELOPE_VERSION) {
    throw new EnvelopeError(`Unsupported envelope version ${env.v}`, 'unsupported-version');
  }
  if (env.kem !== KEM_ALGORITHM || env.aead !== SYMMETRIC_ALGORITHM) {
    throw new EnvelopeError('Unsupported algorithm identifiers', 'unsupported-version');
  }

  // Freshness is checked before any decryption work: an expired or
  // future-stamped envelope should never be opened at all.
  let freshness: { ok: boolean; reason: FreshnessReason; ageMs: number | null } = {
    ok: true,
    reason: 'ok',
    ageMs: null,
  };
  if (env.v >= 2) {
    const nowMs = options.nowMs ?? Date.now();
    freshness = checkFreshness({ iat: env.iat, exp: env.exp }, nowMs, options.skewMs);
    if (!freshness.ok && !options.ignoreFreshness) {
      throw new EnvelopeError(
        freshness.reason === 'issued-in-future'
          ? 'The alert envelope is stamped in the future beyond the allowed clock skew'
          : 'The alert envelope is outside its accepted lifetime',
        freshness.reason === 'issued-in-future' ? 'issued-in-future' : 'expired',
      );
    }
  }

  let sharedSecret: Uint8Array;
  try {
    sharedSecret = decapsulate(fromBase64(env.kemCipherTextB64), serverKemSecretKey);
  } catch (err) {
    throw new EnvelopeError(
      `ML-KEM decapsulation failed: ${(err as Error).message}`,
      'kem-failure',
    );
  }
  const serverKemPublic = ml_kem768.getPublicKey(serverKemSecretKey);
  const salt = hashBytes(serverKemPublic);
  const key = deriveAeadKey(sharedSecret, salt);
  let plaintextBytes: Uint8Array;
  try {
    plaintextBytes = aeadDecrypt(
      key,
      fromBase64(env.nonceB64),
      fromBase64(env.ctB64),
      aadFor(env.alertId, env.v),
    );
  } catch (err) {
    throw new EnvelopeError(
      `AES-256-GCM decryption failed: ${(err as Error).message}`,
      'decrypt-failure',
    );
  }
  const payloadHash = hashBytes(plaintextBytes);
  if (toBase64(payloadHash) !== env.payloadHashB64) {
    throw new EnvelopeError('Payload hash mismatch', 'payload-hash-mismatch');
  }
  let payloadJson: string;
  try {
    payloadJson = utf8Decode(plaintextBytes);
    const payload = JSON.parse(payloadJson) as EmergencyAlertPayload;
    if (!payload || payload.alertId !== env.alertId) {
      throw new Error('alertId mismatch inside payload');
    }
    return {
      payload,
      payloadJson,
      payloadHashB64: env.payloadHashB64,
      freshness,
    };
  } catch (err) {
    if (err instanceof EnvelopeError) throw err;
    throw new EnvelopeError(`Malformed payload: ${(err as Error).message}`, 'malformed');
  }
}

/**
 * Recover the ML-KEM public key embedded in a FIPS 203 secret key.
 * noble exposes this via ml_kem768.getPublicKey.
 */
export function kemPublicKeyFromSecretKey(secretKey: Uint8Array): Uint8Array {
  return ml_kem768.getPublicKey(secretKey);
}

export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (!value || typeof value !== 'object') return false;
  const env = value as Record<string, unknown>;
  const baseOk =
    typeof env.alertId === 'string' &&
    typeof env.kemCipherTextB64 === 'string' &&
    typeof env.nonceB64 === 'string' &&
    typeof env.ctB64 === 'string' &&
    typeof env.sigB64 === 'string' &&
    typeof env.signerPubB64 === 'string' &&
    typeof env.payloadHashB64 === 'string';
  if (!baseOk) return false;
  // v2 envelopes must carry the claims that make them verifiable for freshness.
  const version = typeof env.v === 'number' ? env.v : ENVELOPE_VERSION;
  if (version >= 2) {
    return (
      typeof env.kid === 'string' &&
      env.kid.length > 0 &&
      env.kid.length <= 64 &&
      typeof env.iat === 'number' &&
      Number.isFinite(env.iat) &&
      typeof env.exp === 'number' &&
      Number.isFinite(env.exp)
    );
  }
  return true;
}
