/**
 * Relay protocol tests — Phase 4 acceptance for the BLE relay PACKET FORMAT.
 *
 * Scope honesty: these tests prove the protocol rules (authentication, expiry,
 * replay, hop limit, coarse location) in pure TypeScript. There is NO BLE
 * transport in the app yet, so nothing here — and no downstream claim — may
 * say phone-to-phone relay "works". See the header of
 * src/core/relay/relay-protocol.ts.
 */

import { describe, expect, it } from 'vitest';

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

import {
    InMemoryReplayLedger,
    RELAY_CLOCK_SKEW_SEC,
    RELAY_GRID_DEG,
    RELAY_GRID_ERROR_METERS,
    RELAY_MAX_HOPS,
    RELAY_MAX_TTL_SEC,
    RELAY_MIN_TTL_SEC,
    RELAY_PACKET_BYTES,
    advanceRelayHop,
    decodeRelayPacket,
    encodeRelayPacket,
    makeRelaySessionKey,
    type RelaySessionKey,
} from '../src/core/relay/relay-protocol';

const KEY_BYTES = new Uint8Array(32).fill(7);
const OTHER_KEY_BYTES = new Uint8Array(32).fill(8);
const SESSION = makeRelaySessionKey(KEY_BYTES);
const OTHER_SESSION = makeRelaySessionKey(OTHER_KEY_BYTES);

const NOW = 1_800_000_000; // arbitrary unix seconds
const LAT = 12.9716; // Bengaluru, a raw GPS fix
const LON = 77.5946;

const TAG_LEN = 12;
const BODY_LEN = RELAY_PACKET_BYTES - TAG_LEN;

function encode(overrides: Partial<Parameters<typeof encodeRelayPacket>[0]> = {}) {
  return encodeRelayPacket({
    session: SESSION,
    seq: 1,
    issuedAtSec: NOW,
    latitude: LAT,
    longitude: LON,
    ...overrides,
  });
}

function decode(packet: Uint8Array, session: RelaySessionKey = SESSION, nowSec = NOW, ledger?: InMemoryReplayLedger) {
  return decodeRelayPacket(packet, { session, nowSec, ledger });
}

/**
 * Sign an arbitrary 22-byte body with the REAL key. This models a field
 * change made by someone who holds the session key (or simply lets us build
 * packets the encode() API refuses to build) so the decoder's structural
 * checks — version, trigger, hop, keyId — are exercised independently of the
 * tag check. An attacker without the key can never produce these.
 */
function signBody(body: Uint8Array): Uint8Array {
  const packet = new Uint8Array(RELAY_PACKET_BYTES);
  packet.set(body.subarray(0, BODY_LEN), 0);
  packet.set(hmac(sha256, KEY_BYTES, packet.subarray(0, BODY_LEN)).subarray(0, TAG_LEN), BODY_LEN);
  return packet;
}

function bodyOf(packet: Uint8Array): Uint8Array {
  return packet.slice(0, BODY_LEN);
}

describe('packet encoding', () => {
  it('produces exactly 34 bytes and round-trips every field', () => {
    const packet = encode({ seq: 42, ttlSec: 600, hop: 2, trigger: 'shake' });
    expect(packet).toHaveLength(RELAY_PACKET_BYTES);
    const result = decode(packet);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fields.seq).toBe(42);
    expect(result.fields.ttlSec).toBe(600);
    expect(result.fields.hop).toBe(2);
    expect(result.fields.trigger).toBe('shake');
    expect(result.fields.keyId).toBe(
      Array.from(SESSION.keyId).map((b) => b.toString(16).padStart(2, '0')).join(''),
    );
  });

  it('rejects malformed inputs at encode time', () => {
    expect(() => encode({ seq: -1 })).toThrow(/uint32/);
    expect(() => encode({ seq: 0x1_0000_0000 })).toThrow(/uint32/);
    expect(() => encode({ seq: 1.5 })).toThrow(/uint32/);
    expect(() => encode({ hop: 0 })).toThrow(/hop/);
    expect(() => encode({ hop: RELAY_MAX_HOPS + 1 })).toThrow(/hop/);
    expect(() => makeRelaySessionKey(new Uint8Array(16))).toThrow(/32 bytes/);
  });

  it('clamps ttl into the protocol bounds instead of failing silently', () => {
    const low = decode(encode({ ttlSec: 1 }));
    expect(low.ok && low.fields.ttlSec).toBe(RELAY_MIN_TTL_SEC);
    const high = decode(encode({ ttlSec: 999_999 }));
    expect(high.ok && high.fields.ttlSec).toBe(RELAY_MAX_TTL_SEC);
  });

  it('carries a 4-byte key label, never the key itself', () => {
    expect(SESSION.keyId).toHaveLength(4);
    // no prefix of the packet equals the key material
    const packet = encode();
    for (let i = 0; i + 32 <= RELAY_PACKET_BYTES; i += 1) {
      expect(packet.subarray(i, i + 32).every((b, j) => b === KEY_BYTES[j])).toBe(false);
    }
  });
});

describe('location privacy — exact coordinates are never broadcast', () => {
  it('quantises to ~0.001° cells: two nearby fixes in one cell encode identically', () => {
    const a = encode({ latitude: 12.97161, longitude: 77.59462 });
    const b = encode({ latitude: 12.97190, longitude: 77.59480 });
    expect(a).toEqual(b);
  });

  it('never encodes the raw fix, and the decoded cell is within the stated error bound', () => {
    const result = decode(encode({ latitude: LAT, longitude: LON }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fields.gridLatitude).not.toBe(LAT);
    expect(result.fields.gridLongitude).not.toBe(LON);
    // degrees error within the metre budget the packet advertises
    expect(Math.abs(result.approximate.latitude - LAT)).toBeLessThanOrEqual(
      RELAY_GRID_ERROR_METERS / 111_000,
    );
    expect(Math.abs(result.approximate.longitude - LON)).toBeLessThanOrEqual(
      RELAY_GRID_ERROR_METERS / 111_000,
    );
    expect(result.approximate.errorMeters).toBe(RELAY_GRID_ERROR_METERS);
    // grid origin lands on the cell lattice
    expect(Math.round(result.fields.gridLatitude / RELAY_GRID_DEG) * RELAY_GRID_DEG).toBeCloseTo(
      result.fields.gridLatitude,
      9,
    );
  });

  it('clamps out-of-range coordinates instead of wrapping around', () => {
    const north = decode(encode({ latitude: 95 }));
    expect(north.ok && north.fields.gridLatitude).toBeLessThanOrEqual(90);
    const east = decode(encode({ longitude: 200 }));
    expect(east.ok && east.fields.gridLongitude).toBeLessThanOrEqual(180);
  });
});

describe('authentication', () => {
  it('refuses a packet sealed to a different session key', () => {
    expect(decode(encode(), OTHER_SESSION)).toEqual({ ok: false, reason: 'bad-tag' });
  });

  it('refuses any single-byte tamper of the signed body', () => {
    const base = encode();
    for (const index of [5, 9, 13, 15, 16, 17, 21]) {
      const packet = base.slice();
      packet[index] ^= 0xff;
      expect(decode(packet)).toEqual({ ok: false, reason: 'bad-tag' });
    }
  });

  it('rejects wrong length before touching the key', () => {
    expect(decode(encode().subarray(0, RELAY_PACKET_BYTES - 1))).toEqual({ ok: false, reason: 'too-short' });
    expect(decode(new Uint8Array(0))).toEqual({ ok: false, reason: 'too-short' });
    expect(decode(new Uint8Array(RELAY_PACKET_BYTES + 1))).toEqual({ ok: false, reason: 'too-short' });
  });

  it('rejects an unsupported protocol version', () => {
    const body = bodyOf(encode());
    body[0] = 9;
    expect(decode(signBody(body))).toEqual({ ok: false, reason: 'bad-version' });
  });

  it('detects keyId mismatch even when the tag validates (defence in depth)', () => {
    // A caller supplying a session whose keyId label was built from other
    // material must not accept the packet: the tag passes (same key bytes) but
    // the identity binding fails.
    const spoofed: RelaySessionKey = { bytes: KEY_BYTES, keyId: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) };
    expect(decode(encode(), spoofed)).toEqual({ ok: false, reason: 'unknown-key' });
  });

  it('rejects an unknown trigger code even with a valid tag', () => {
    const body = bodyOf(encode());
    body[16] = 0; // not a trigger
    expect(decode(signBody(body))).toEqual({ ok: false, reason: 'bad-trigger' });
    body[16] = 42;
    expect(decode(signBody(body))).toEqual({ ok: false, reason: 'bad-trigger' });
  });

  it('rejects an out-of-range hop even with a valid tag', () => {
    const body = bodyOf(encode());
    body[15] = 0;
    expect(decode(signBody(body))).toEqual({ ok: false, reason: 'hop-limit' });
    body[15] = RELAY_MAX_HOPS + 1;
    expect(decode(signBody(body))).toEqual({ ok: false, reason: 'hop-limit' });
  });
});

describe('freshness', () => {
  it('accepts at the skew boundaries and refuses just past them', () => {
    expect(decode(encode({ issuedAtSec: NOW + RELAY_CLOCK_SKEW_SEC }), SESSION, NOW).ok).toBe(true);
    expect(decode(encode({ issuedAtSec: NOW + RELAY_CLOCK_SKEW_SEC + 1 }), SESSION, NOW)).toEqual({
      ok: false,
      reason: 'issued-in-future',
    });

    const ttl = 300;
    // the window is open while issuedAt + ttl + skew > now (strict inequality)
    expect(
      decode(encode({ issuedAtSec: NOW - ttl - RELAY_CLOCK_SKEW_SEC + 1, ttlSec: ttl }), SESSION, NOW).ok,
    ).toBe(true);
    expect(
      decode(encode({ issuedAtSec: NOW - ttl - RELAY_CLOCK_SKEW_SEC, ttlSec: ttl }), SESSION, NOW),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('no packet can outlive the freshness cap by construction', () => {
    const result = decode(encode({ ttlSec: 65535, issuedAtSec: NOW - RELAY_MAX_TTL_SEC - RELAY_CLOCK_SKEW_SEC + 5 }));
    // clamped to 1530 s, so at NOW the (clamped) window is still open by 5 s…
    expect(result.ok).toBe(true);
    // …and any packet re-stamped later cannot re-open it: expiry is absolute.
    expect(
      decode(encode({ ttlSec: 65535, issuedAtSec: NOW - 1531 - RELAY_CLOCK_SKEW_SEC }), SESSION, NOW),
    ).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('replay protection', () => {
  it('accepts the first sighting of (keyId, seq, hop) and refuses the second', () => {
    const ledger = new InMemoryReplayLedger();
    const packet = encode();
    expect(decode(packet, SESSION, NOW, ledger).ok).toBe(true);
    expect(decode(packet, SESSION, NOW, ledger)).toEqual({ ok: false, reason: 'replay' });
  });

  it('accepts a new seq under the same key', () => {
    const ledger = new InMemoryReplayLedger();
    expect(decode(encode({ seq: 1 }), SESSION, NOW, ledger).ok).toBe(true);
    expect(decode(encode({ seq: 2 }), SESSION, NOW, ledger).ok).toBe(true);
  });

  it('forgets entries once their packets can no longer be fresh (bounded memory over time)', () => {
    const ledger = new InMemoryReplayLedger();
    decode(encode({ seq: 1 }), SESSION, NOW, ledger);
    decode(encode({ seq: 2 }), SESSION, NOW, ledger);
    const muchLater = NOW + RELAY_MAX_TTL_SEC + RELAY_CLOCK_SKEW_SEC + 10;
    // a freshly issued packet at the later clock triggers pruning of the old ones
    decode(encode({ seq: 3, issuedAtSec: muchLater }), SESSION, muchLater, ledger);
    expect(ledger.size).toBe(1); // only seq 3 survives pruning
  });

  it('bounds memory: a flood of unique packets cannot grow the ledger past the cap', () => {
    const ledger = new InMemoryReplayLedger(50);
    for (let seq = 0; seq < 500; seq += 1) {
      expect(decode(encode({ seq }), SESSION, NOW, ledger).ok).toBe(true);
    }
    expect(ledger.size).toBe(50);
  });

  it('without a ledger the format still verifies authenticity (transport layer must supply one)', () => {
    const packet = encode();
    expect(decode(packet, SESSION, NOW).ok).toBe(true);
    expect(decode(packet, SESSION, NOW).ok).toBe(true); // documented: no replay state here
  });
});

describe('hop limit and relaying', () => {
  it('advanceRelayHop decrements hop, preserves seq and validity window, and re-signs', () => {
    const origin = encode({ seq: 7, ttlSec: 300, hop: 3 });
    const relayed = advanceRelayHop(origin, SESSION, NOW);
    expect(relayed).not.toBeNull();
    const result = decode(relayed!);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fields.hop).toBe(2);
    expect(result.fields.seq).toBe(7);
    expect(result.fields.issuedAtSec).toBe(NOW);
    expect(result.fields.ttlSec).toBe(300);
    expect(relayed).not.toEqual(origin); // a new hop level is a distinct signed identity
  });

  it('relaying never extends life: a re-broadcast packet expires on the original schedule', () => {
    let packet = encode({ seq: 8, ttlSec: 300 });
    for (let level = 0; level < RELAY_MAX_HOPS - 1; level += 1) {
      packet = advanceRelayHop(packet, SESSION, NOW)!;
    }
    // 400 s later the window (300 s + 30 s skew) has closed at EVERY hop.
    expect(decode(packet, SESSION, NOW + 400)).toEqual({ ok: false, reason: 'expired' });
  });

  it('full chain: each hop level is accepted once, replays at the same level are refused', () => {
    const ledger = new InMemoryReplayLedger();
    let packet = encode({ seq: 9 });
    for (let level = 0; level < RELAY_MAX_HOPS; level += 1) {
      expect(decode(packet, SESSION, NOW, ledger).ok).toBe(true);
      expect(decode(packet, SESSION, NOW, ledger)).toEqual({ ok: false, reason: 'replay' });
      const next = advanceRelayHop(packet, SESSION, NOW);
      if (next === null) break;
      packet = next;
    }
    // hop budget exhausted: no further relay
    expect(advanceRelayHop(packet, SESSION, NOW)).toBeNull();
    // and the final (hop 1) announcement is still a single-use event
    expect(decode(packet, SESSION, NOW, ledger)).toEqual({ ok: false, reason: 'replay' });
  });

  it('refuses to relay at hop 1, an expired packet, or a packet from another key', () => {
    expect(advanceRelayHop(encode({ hop: 1 }), SESSION, NOW)).toBeNull();
    expect(advanceRelayHop(encode({ ttlSec: RELAY_MIN_TTL_SEC }), SESSION, NOW + 1000)).toBeNull();
    expect(advanceRelayHop(encode(), OTHER_SESSION, NOW)).toBeNull();
  });
});
