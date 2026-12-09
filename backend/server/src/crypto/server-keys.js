/**
 * Server post-quantum key material for sealed alert envelopes, with rotation.
 *
 * Two options, in order of preference:
 *  1. `VIGILGRACE_SERVER_KEY_SEED` (hex ≥ 64 chars, or base64 ≥ 32 bytes) — the
 *     keypairs are derived deterministically from it, so they survive a wiped
 *     data directory and survive being deployed on ephemeral storage. The seed
 *     itself never appears in logs or API responses. `VIGILGRACE_SERVER_KEY_EPOCH`
 *     (integer ≥ 1, default 1) selects which derived key is active, so rotating
 *     means bumping the epoch — the previous derived keys stay in the keyring.
 *  2. First start without a seed: generate fresh keypairs with the OS CSPRNG and
 *     persist them in the (0600, gitignored) data file.
 *
 * ROTATION AND MESSAGES ALREADY IN FLIGHT
 * A client caches the server KEM public key for up to 24 h (SERVER_KEYS_TTL_MS in
 * src/services/sos-service.ts). If rotation deleted the old secret key, every
 * envelope sealed with the cached public key would fail to decapsulate — an
 * emergency lost to a housekeeping task. So:
 *   - each key has a `kid` (first 8 bytes of SHA-256 over the KEM public key),
 *   - the envelope carries the `kid` it was sealed to, inside the signature,
 *   - retired keys are kept in `store.data.keyring` for KEY_RETENTION_MS (7 days,
 *     i.e. far longer than the 24 h cache plus the 15 min freshness window) and
 *     still decrypt,
 *     after that they are dropped, and an envelope naming them is refused as
 *     `unsupported-key-version`,
 *   - an unknown `kid` (never issued) is refused as `unknown-key-version`, which
 *     the client treats as "my cache is stale": it refreshes the published key
 *     once and re-seals with the SAME alertId, so nothing is duplicated.
 *
 * Only the PUBLIC halves are ever returned by an HTTP route. The secret halves
 * are what let the server open sealed envelopes, so they are treated as
 * credentials: never logged, never returned, never committed.
 */

import { createHash, randomBytes } from 'node:crypto';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';

import { keyIdForKemPublicKey, toBase64 } from './envelope.js';
import { KEY_RETENTION_MS } from './freshness.js';

const ALGORITHMS = Object.freeze({
  kem: 'ml-kem-768',
  signature: 'ml-dsa-65',
  aead: 'aes-256-gcm',
  hash: 'sha-256',
});

function seedFromEnv(env) {
  const raw = String(env.VIGILGRACE_SERVER_KEY_SEED || '').trim();
  if (!raw) return null;
  let bytes;
  if (/^[0-9a-fA-F]{64,}$/.test(raw) && raw.length % 2 === 0) {
    bytes = Buffer.from(raw, 'hex');
  } else {
    try {
      bytes = Buffer.from(raw, 'base64');
    } catch {
      return null;
    }
  }
  return bytes && bytes.length >= 32 ? bytes : null;
}

function epochFromEnv(env) {
  const raw = Number.parseInt(String(env.VIGILGRACE_SERVER_KEY_EPOCH ?? '1'), 10);
  return Number.isFinite(raw) && raw >= 1 ? raw : 1;
}

/** Expanded seeds: ML-KEM-768 needs 64 bytes (d||z), ML-DSA-65 needs 32. */
function deriveSeeds(root, epoch = 1) {
  const expand = (label, length) => {
    let out = Buffer.alloc(0);
    let counter = 0;
    while (out.length < length) {
      counter += 1;
      out = Buffer.concat([
        out,
        createHash('sha256').update(root).update(`${label}:v${epoch}:${counter}`).digest(),
      ]);
    }
    return new Uint8Array(out.subarray(0, length));
  };
  return {
    kem: expand('vigilgrace/server/kem', ml_kem768.lengths.seed),
    dsa: expand('vigilgrace/server/dsa', ml_dsa65.lengths.seed),
  };
}

function generateKeyMaterial(seeds) {
  const kem = ml_kem768.keygen(seeds?.kem ?? new Uint8Array(randomBytes(ml_kem768.lengths.seed)));
  const dsa = ml_dsa65.keygen(seeds?.dsa ?? new Uint8Array(randomBytes(ml_dsa65.lengths.seed)));
  return {
    kid: keyIdForKemPublicKey(kem.publicKey),
    kemPublicKeyB64: toBase64(kem.publicKey),
    kemSecretKeyB64: toBase64(kem.secretKey),
    sigPublicKeyB64: toBase64(dsa.publicKey),
    sigSecretKeyB64: toBase64(dsa.secretKey),
    algorithms: ALGORITHMS,
    createdAt: new Date().toISOString(),
  };
}

/** Drop retired keys that can no longer be needed by any acceptable envelope. */
function pruneKeyring(store, nowMs = Date.now()) {
  store.data.keyring = (store.data.keyring ?? []).filter(
    (entry) => !entry.retiredAt || Date.parse(entry.retiredAt) + KEY_RETENTION_MS > nowMs,
  );
}

function ensureKeyringEntry(store, keys, epoch, nowMs = Date.now()) {
  const existing = (store.data.keyring ?? []).find((e) => e.kid === keys.kid);
  if (existing) return existing;
  const entry = {
    kid: keys.kid,
    epoch,
    kemPublicKeyB64: keys.kemPublicKeyB64,
    kemSecretKeyB64: keys.kemSecretKeyB64,
    sigPublicKeyB64: keys.sigPublicKeyB64,
    activatedAt: new Date(nowMs).toISOString(),
    retiredAt: null,
    source: keys.source,
  };
  store.data.keyring = [entry, ...(store.data.keyring ?? [])];
  return entry;
}

/**
 * Load the active server keypair, creating it on first use. When a seed is
 * configured the derived keys are authoritative (a stale file copy is replaced).
 */
export function loadOrCreateServerKeys(store, env = process.env, { nowMs } = {}) {
  const clock = nowMs ?? Date.now();
  const seed = seedFromEnv(env);
  const epoch = epochFromEnv(env);
  const existing = store.data.serverKeys;

  if (seed) {
    const derived = generateKeyMaterial(deriveSeeds(seed, epoch));
    if (
      !existing ||
      existing.kemPublicKeyB64 !== derived.kemPublicKeyB64 ||
      existing.epoch !== epoch
    ) {
      // The previous active key becomes retired-but-usable, never deleted.
      if (existing?.kemSecretKeyB64) {
        const retired = ensureKeyringEntry(store, existing, existing.epoch ?? 1, clock);
        retired.retiredAt = new Date(clock).toISOString();
      }
      store.data.serverKeys = {
        ...derived,
        source: 'seed',
        epoch,
        rotatedAt: existing ? new Date(clock).toISOString() : derived.createdAt,
      };
      ensureKeyringEntry(store, store.data.serverKeys, epoch, clock);
      store.save();
    }
    pruneKeyring(store, clock);
    return store.data.serverKeys;
  }

  if (existing && existing.kemPublicKeyB64 && existing.kemSecretKeyB64 && existing.sigPublicKeyB64) {
    if (!existing.kid) {
      existing.kid = keyIdForKemPublicKey(
        new Uint8Array(Buffer.from(existing.kemPublicKeyB64, 'base64')),
      );
    }
    ensureKeyringEntry(store, existing, existing.epoch ?? 1, clock);
    pruneKeyring(store, clock);
    store.save();
    return existing;
  }
  const generated = generateKeyMaterial(null);
  store.data.serverKeys = {
    ...generated,
    source: 'generated',
    epoch,
    rotatedAt: generated.createdAt,
  };
  ensureKeyringEntry(store, store.data.serverKeys, epoch, clock);
  store.save();
  return store.data.serverKeys;
}

/**
 * Rotate the server KEM/signing key outside the seed mechanism (operator action,
 * or a test simulating rotation). The outgoing key is retired into the keyring so
 * envelopes already sealed to it still open. There is deliberately no HTTP route
 * for this: an unauthenticated rotation endpoint would be a denial-of-service on
 * every cached client key.
 */
export function rotateServerKeys(store, env = process.env, { reason = 'manual', nowMs } = {}) {
  const clock = nowMs ?? Date.now();
  const previous = loadOrCreateServerKeys(store, env, { nowMs: clock });
  const seed = seedFromEnv(env);
  const nextEpoch = (previous.epoch ?? 1) + 1;
  const material = generateKeyMaterial(seed ? deriveSeeds(seed, nextEpoch) : null);
  const rotatedAt = new Date(clock).toISOString();

  const retired = ensureKeyringEntry(store, previous, previous.epoch ?? 1, clock);
  retired.retiredAt = rotatedAt;
  retired.retiredReason = reason;

  store.data.serverKeys = {
    ...material,
    source: seed ? 'seed' : 'generated',
    epoch: nextEpoch,
    rotatedAt,
    rotationReason: reason,
  };
  ensureKeyringEntry(store, store.data.serverKeys, nextEpoch, clock);
  pruneKeyring(store, clock);
  store.save();
  return store.data.serverKeys;
}

/** The only shape an HTTP route may expose. Never includes secret halves. */
export function publicServerKeys(store, env = process.env) {
  const keys = loadOrCreateServerKeys(store, env);
  return {
    kemPublicKeyB64: keys.kemPublicKeyB64,
    sigPublicKeyB64: keys.sigPublicKeyB64,
    algorithms: { ...ALGORITHMS },
    /** Which key clients should seal to; echoed back inside each envelope. */
    keyId: keys.kid,
    keyEpoch: keys.epoch ?? 1,
    keyRotatedAt: keys.rotatedAt ?? keys.createdAt,
    /** Policy the client relies on when deciding to refresh its cache. */
    keyRetentionMs: KEY_RETENTION_MS,
  };
}

/** Raw secret-half accessor for the envelope decryptor (never for responses). */
export function serverKemSecretKey(store, env = process.env) {
  const keys = loadOrCreateServerKeys(store, env);
  return new Uint8Array(Buffer.from(keys.kemSecretKeyB64, 'base64'));
}

/**
 * Resolve the key an envelope was actually sealed to.
 *
 * Returns `{ status: 'ok', secretKey, publicKey, retired }`,
 * or `{ status: 'unknown-key-version' }` for a kid this server never issued,
 * or `{ status: 'unsupported-key-version' }` for a key retired longer ago than
 * the retention window (its secret material is gone, so it cannot be opened).
 */
export function resolveServerKemKey(store, env = process.env, kid, { nowMs } = {}) {
  const clock = nowMs ?? Date.now();
  const keys = loadOrCreateServerKeys(store, env, { nowMs: clock });
  // v1 envelopes carry no kid: they were sealed to whatever key was active then.
  if (!kid) return { status: 'ok', secretKey: serverKemSecretKey(store, env), retired: false };
  if (kid === keys.kid) {
    return {
      status: 'ok',
      secretKey: new Uint8Array(Buffer.from(keys.kemSecretKeyB64, 'base64')),
      retired: false,
    };
  }
  const entry = (store.data.keyring ?? []).find((e) => e.kid === kid);
  if (!entry) return { status: 'unknown-key-version' };
  if (entry.retiredAt && Date.parse(entry.retiredAt) + KEY_RETENTION_MS <= clock) {
    return { status: 'unsupported-key-version' };
  }
  return {
    status: 'ok',
    secretKey: new Uint8Array(Buffer.from(entry.kemSecretKeyB64, 'base64')),
    retired: true,
  };
}

export { ALGORITHMS, keyIdForKemPublicKey };
