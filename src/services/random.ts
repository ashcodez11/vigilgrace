import * as Crypto from 'expo-crypto';

import type { RandomSource } from '@/core/crypto/bytes';

/**
 * Cryptographically secure randomness for the PQC layer.
 * expo-crypto backs this with the platform CSPRNG (SecRandom / /dev/urandom),
 * which also sidesteps Hermes' lack of globalThis.crypto.getRandomValues.
 */
export const cryptoRandom: RandomSource = (length: number) => Crypto.getRandomBytes(length);

export function randomHex(bytes: number): string {
  return Array.from(cryptoRandom(bytes))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function uuid(): string {
  return Crypto.randomUUID();
}

/**
 * Web Crypto's getRandomValues is capped at 64 KiB per call.
 * @see https://www.w3.org/TR/WebCryptoAPI/#Crypto-method-getRandomValues
 */
const WEB_CRYPTO_QUOTA_BYTES = 65_536;

interface CryptoLike {
  getRandomValues?: (array: ArrayBufferView) => ArrayBufferView;
  randomUUID?: () => string;
}

/**
 * Give Hermes a Web Crypto `crypto.getRandomValues` backed by expo-crypto.
 *
 * WHY THIS EXISTS
 * `@noble/post-quantum` ML-DSA signing is *hedged* by default: `ml_dsa65.sign()`
 * with no `extraEntropy` option draws 32 bytes from `globalThis.crypto
 * .getRandomValues`. Hermes has no Web Crypto object at all, so on the phone
 * every signature threw `crypto.getRandomValues() must be defined` — while the
 * same code passed under Node/vitest, where `globalThis.crypto` exists. That was
 * a real gap, not a test artefact: any library that reaches for Web Crypto
 * (including our own future call sites) hit the same wall.
 *
 * Its own random source is never invented here: bytes come from expo-crypto,
 * i.e. the platform CSPRNG, never Math.random.
 *
 * A runtime that already has a working implementation is left completely alone,
 * so Node, the browser preview and iOS keep their native Web Crypto. Calling
 * this more than once is a no-op. Returns true only when it installed something.
 */
export function installWebCryptoRandom(): boolean {
  const scope = globalThis as unknown as { crypto?: CryptoLike };
  const existing = scope.crypto;
  if (typeof existing?.getRandomValues === 'function') return false;

  const target: CryptoLike = existing ?? {};
  target.getRandomValues = ((array: ArrayBufferView): ArrayBufferView => {
    if (!ArrayBuffer.isView(array)) {
      throw new TypeError('crypto.getRandomValues expects a TypedArray or DataView');
    }
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    if (bytes.length > WEB_CRYPTO_QUOTA_BYTES) {
      throw new RangeError(
        `crypto.getRandomValues: byte length ${bytes.length} exceeds the ${WEB_CRYPTO_QUOTA_BYTES}-byte quota`,
      );
    }
    bytes.set(Crypto.getRandomBytes(bytes.length));
    return array;
  }) as CryptoLike['getRandomValues'];

  if (typeof target.randomUUID !== 'function') {
    target.randomUUID = () => Crypto.randomUUID();
  }

  try {
    scope.crypto = target;
  } catch {
    // A frozen global: define the property instead of assigning it.
    try {
      Object.defineProperty(scope, 'crypto', {
        value: target,
        configurable: true,
        writable: true,
        enumerable: false,
      });
    } catch {
      // Nothing else to try — the crypto layer injects its own entropy, so
      // sealing still works even without this global (see pqc.sign).
      return false;
    }
  }
  return true;
}

// Installed as a side effect of importing the randomness module, so any caller
// that can reach a RandomSource also has the Web Crypto shim in place.
installWebCryptoRandom();
