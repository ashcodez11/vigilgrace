/**
 * SOS RELAY PROTOCOL — a transport-independent packet format for phone-to-phone
 * relay of an active emergency, NOT a working BLE feature.
 *
 * READ THIS LABEL FIRST
 * There is NO native BLE transport in this app: no scanner, no advertiser, no
 * connection, and no device-level test has ever run a packet over the air.
 * Until a transport exists and is verified on real devices, everything the app
 * can honestly claim is "the relay protocol is implemented and unit-tested".
 * No screen, notification or marketing claim may describe relay as available.
 *
 * WHY A SEPARATE FORMAT (and not the alert envelope)
 * The sealed alert envelope (src/core/crypto/envelope.ts) is 3–7 KB: ML-KEM-768
 * ciphertexts and ML-DSA-65 signatures are that large. BLE payloads are tens of
 * bytes (31 legacy advertising, ~255 extended, up to ~517 over a GATT write).
 * A relay packet therefore uses a symmetric construction: a short-lived session
 * key that the SOS user's device provisions to its *verified contacts* through
 * the authenticated backend channel (out of scope for this module), and every
 * relay node already holds that key. Public-key post-quantum signatures do not
 * fit the medium; the security properties that DO matter on the medium —
 * authentication against a key the attacker lacks, expiry, replay protection and
 * a hop limit — are all enforced here.
 *
 * WHAT A PACKET CARRIES (37 bytes) and WHAT IT DELIBERATELY OMITS
 *   Layout: v(1) | keyId(4) | seq(4) | issuedAt(4) | ttl(2) | hop(1)
 *           | trigger(1) | gridLat(4) | gridLon(4) | tag(12)
 *   - keyId:        which session key signed it (first 4 bytes of SHA-256(key))
 *   - seq:          per-session sequence number (replay detection)
 *   - issuedAt/ttl: absolute validity window, max 25.5 minutes by construction
 *   - hop:          remaining relay budget, set at origin, decremented per hop
 *   - coarse grid:  lat/lon quantised to ~111 m cells (0.001°), plus an explicit
 *                   error bound. EXACT COORDINATES ARE NEVER ENCODED — a stranger
 *                   with a radio learns "an emergency is active somewhere in this
 *                   city block", not "at flat 4, door 7".
 *   - HMAC-SHA-256 tag over all of the above, truncated to 12 bytes.
 * It omits the identity of the person, the alert text, any evidence reference,
 * and the precise location. A receiver that wants details resolves the alertId
 * through the authenticated backend, not through the radio.
 *
 * THREAT MODEL BOUNDARIES (stated so nobody over-claims later)
 *   - A neighbour WITHOUT the session key cannot forge a packet (tag check) and
 *     cannot read more than the grid cell (nothing else is in there).
 *   - A holder of the key CAN mint new packets — that is the trust the user
 *     extends to their verified contacts by provisioning the key; the key is
 *     scoped to one SOS session and dies with its expiry.
 *   - Replay of the same (keyId, seq, hop) inside the validity window is
 *     rejected via the replay cache; re-broadcast with a decremented hop is a
 *     legitimately different tag and is accepted once per hop.
 *   - The tag is truncated to 12 bytes: forgery probability is 2^-96 per attempt
 *     AND a forged packet still needs a fresh (keyId, seq) that collides with a
 *     live session, and it can only ever announce the attacker's own fake
 *     emergency — it cannot read or alter real ones.
 */

import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_PACKET_BYTES = 37;
/** Origin hop budget: how many phone-to-phone hops a packet may travel. */
export const RELAY_MAX_HOPS = 3;
/** Shortest validity a packet may request. */
export const RELAY_MIN_TTL_SEC = 30;
/** Longest validity: 25.5 min (uint16 seconds), so no relayed packet outlives the alert freshness policy. */
export const RELAY_MAX_TTL_SEC = 1530;
/** Clock-skew tolerance for relay validity, seconds. Tighter than the envelope's (2 min) because relayed packets are re-stamped every hop. */
export const RELAY_CLOCK_SKEW_SEC = 30;
/** Grid quantisation: 0.001° ≈ 111 m at mid latitudes. */
export const RELAY_GRID_DEG = 0.001;
export const RELAY_GRID_ERROR_METERS = 160; // generous upper bound for one cell
/** Truncated HMAC tag length in bytes. */
const TAG_BYTES = 12;

const TAG_OFFSET = RELAY_PACKET_BYTES - TAG_BYTES;

export type RelayTrigger = 'manual' | 'shake' | 'voice' | 'test';
const TRIGGER_CODES: Record<RelayTrigger, number> = { manual: 1, shake: 2, voice: 3, test: 4 };
const TRIGGER_NAMES = ['', 'manual', 'shake', 'voice', 'test'] as const;

export interface RelaySessionKey {
  /** Full 32-byte symmetric key material. */
  bytes: Uint8Array;
  /** First 4 bytes of SHA-256(bytes): the public label that identifies the session. */
  keyId: Uint8Array;
}

export interface RelayPacketFields {
  version: number;
  keyId: string; // hex, 8 chars
  seq: number;
  issuedAtSec: number;
  ttlSec: number;
  hop: number;
  trigger: RelayTrigger;
  /** Quantised position: ~0.001° cells. Never the raw fix. */
  gridLatitude: number;
  gridLongitude: number;
  tag: string; // hex, 24 chars
}

export type RelayReject =
  | 'too-short'
  | 'bad-version'
  | 'unknown-key'
  | 'bad-tag'
  | 'expired'
  | 'issued-in-future'
  | 'hop-limit'
  | 'bad-trigger'
  | 'replay';

export interface ReplayLedger {
  /** Return true when this identity was already seen at `nowSec`; record it otherwise. */
  checkAndRecord(identity: string, expiresAtSec: number, nowSec: number): boolean;
}

/** Derive the session label from key material (does not secrecy-test the input). */
export function makeRelaySessionKey(bytes: Uint8Array): RelaySessionKey {
  if (bytes.length !== 32) throw new Error('relay session key must be 32 bytes');
  return { bytes, keyId: sha256(bytes).subarray(0, 4) };
}

function quantiseGrid(value: number, min: number, max: number): number {
  const clamped = Math.min(max, Math.max(min, value));
  // Floor to the cell origin: two points in the same cell encode identically,
  // and the encoding can never move a point more than one cell.
  return Math.floor(clamped / RELAY_GRID_DEG) * RELAY_GRID_DEG;
}

function tagPacket(key: Uint8Array, body: Uint8Array): Uint8Array {
  return hmac(sha256, key, body).subarray(0, TAG_BYTES);
}

/**
 * Encode one relay packet. `grid` position is derived HERE from the raw fix by
 * quantisation — callers never get to pass exact coordinates into the bytes.
 */
export function encodeRelayPacket(params: {
  session: RelaySessionKey;
  seq: number;
  issuedAtSec: number;
  ttlSec?: number;
  hop?: number;
  trigger?: RelayTrigger;
  latitude: number;
  longitude: number;
}): Uint8Array {
  const ttl = Math.max(RELAY_MIN_TTL_SEC, Math.min(RELAY_MAX_TTL_SEC, Math.round(params.ttlSec ?? 300)));
  const hop = params.hop ?? RELAY_MAX_HOPS;
  if (!Number.isInteger(params.seq) || params.seq < 0 || params.seq > 0xffffffff) {
    throw new Error('relay seq must be a uint32');
  }
  if (!Number.isInteger(hop) || hop < 1 || hop > RELAY_MAX_HOPS) {
    throw new Error(`relay hop must be an integer in 1..${RELAY_MAX_HOPS}`);
  }
  const body = new Uint8Array(TAG_OFFSET);
  const view = new DataView(body.buffer);
  view.setUint8(0, RELAY_PROTOCOL_VERSION);
  body.set(params.session.keyId, 1); // keyId: 1..4
  view.setUint32(5, params.seq, false);
  view.setUint32(9, params.issuedAtSec >>> 0, false);
  view.setUint16(13, ttl, false);
  body[15] = hop;
  body[16] = TRIGGER_CODES[params.trigger ?? 'manual'];
  // grid lat/lon: int32 of (value * 1e6) fits the quantised cell origin exactly
  // with room to spare; 4 bytes each.
  view.setInt32(17, Math.round(quantiseGrid(params.latitude, -90, 90) * 1e6), false);
  view.setInt32(21, Math.round(quantiseGrid(params.longitude, -180, 180) * 1e6), false);

  const packet = new Uint8Array(RELAY_PACKET_BYTES);
  packet.set(body, 0);
  packet.set(tagPacket(params.session.bytes, body), TAG_OFFSET);
  return packet;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export interface DecodeContext {
  /** The session key the receiver expects (per known user/contact). */
  session: RelaySessionKey;
  /** Receiver clock in seconds. Sender stamps are claims, never truth. */
  nowSec: number;
  skewSec?: number;
  /** Required for replay protection; see InMemoryReplayLedger. */
  ledger?: ReplayLedger;
}

/**
 * Verify authenticity + freshness + replay, and decode. The packet is only
 * returned when every check passed; each rejection names its own reason so the
 * transport layer can count failures without guessing.
 */
export function decodeRelayPacket(
  packet: Uint8Array,
  ctx: DecodeContext,
): { ok: true; fields: RelayPacketFields; approximate: { latitude: number; longitude: number; errorMeters: number } } | { ok: false; reason: RelayReject } {
  if (packet.length !== RELAY_PACKET_BYTES) return { ok: false, reason: 'too-short' };
  if (packet[0] !== RELAY_PROTOCOL_VERSION) return { ok: false, reason: 'bad-version' };

  const body = packet.subarray(0, TAG_OFFSET);
  const tag = packet.subarray(TAG_OFFSET);
  if (!constantTimeEqual(tag, tagPacket(ctx.session.bytes, body))) {
    return { ok: false, reason: 'bad-tag' };
  }

  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const keyId = hex(packet.subarray(1, 5));
  if (keyId !== hex(ctx.session.keyId)) return { ok: false, reason: 'unknown-key' };
  const seq = view.getUint32(5, false);
  const issuedAtSec = view.getUint32(9, false);
  const ttlSec = view.getUint16(13, false);
  const hop = packet[15];
  const triggerName = TRIGGER_NAMES[packet[16]];
  if (!triggerName) return { ok: false, reason: 'bad-trigger' };
  const trigger: RelayTrigger = triggerName;
  const gridLatitude = view.getInt32(17, false) / 1e6;
  const gridLongitude = view.getInt32(21, false) / 1e6;

  const skew = ctx.skewSec ?? RELAY_CLOCK_SKEW_SEC;
  if (issuedAtSec > ctx.nowSec + skew) return { ok: false, reason: 'issued-in-future' };
  if (issuedAtSec + ttlSec + skew <= ctx.nowSec) return { ok: false, reason: 'expired' };
  if (hop < 1 || hop > RELAY_MAX_HOPS) return { ok: false, reason: 'hop-limit' };

  if (ctx.ledger) {
    // One identity per (keyId, seq, hop): the same announcement may legitimately
    // arrive once per hop level (re-signed en route), but never twice at the
    // same level. It is forgotten as soon as the packet can no longer be fresh.
    const identity = `${keyId}|${seq}|${hop}`;
    if (ctx.ledger.checkAndRecord(identity, issuedAtSec + ttlSec, ctx.nowSec)) {
      return { ok: false, reason: 'replay' };
    }
  }

  return {
    ok: true,
    fields: { version: RELAY_PROTOCOL_VERSION, keyId, seq, issuedAtSec, ttlSec, hop, trigger, gridLatitude, gridLongitude, tag: hex(tag) },
    approximate: { latitude: gridLatitude, longitude: gridLongitude, errorMeters: RELAY_GRID_ERROR_METERS },
  };
}

/**
 * A relaying contact re-signs the announcement with one hop less. The seq and
 * validity window are preserved — relaying must not extend a packet's life.
 * Returns null when the packet may not be relayed further (hop 1, or expired).
 */
export function advanceRelayHop(packet: Uint8Array, session: RelaySessionKey, nowSec: number): Uint8Array | null {
  const decoded = decodeRelayPacket(packet, { session, nowSec });
  if (!decoded.ok) return null;
  const f = decoded.fields;
  if (f.hop <= 1) return null;
  if (f.issuedAtSec + f.ttlSec <= nowSec) return null;
  return encodeRelayPacket({
    session,
    seq: f.seq,
    issuedAtSec: f.issuedAtSec,
    ttlSec: f.ttlSec,
    hop: f.hop - 1,
    trigger: f.trigger,
    latitude: f.gridLatitude,
    longitude: f.gridLongitude,
  });
}

/**
 * Bounded replay memory for a receiver: entries self-evict once their packet can
 * no longer pass the freshness test, and the cap stops a flood of unique (but
 * well-tagged — e.g. by a compromised contact key) packets from growing memory.
 */
export class InMemoryReplayLedger implements ReplayLedger {
  private entries = new Map<string, number>();

  constructor(private readonly maxEntries = 20_000) {}

  get size(): number {
    return this.entries.size;
  }

  checkAndRecord(identity: string, expiresAtSec: number, nowSec: number): boolean {
    for (const [key, expiry] of this.entries) {
      if (expiry + RELAY_CLOCK_SKEW_SEC <= nowSec) this.entries.delete(key);
    }
    const seen = this.entries.get(identity);
    if (seen !== undefined) return true;
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(identity, expiresAtSec);
    return false;
  }

  clear(): void {
    this.entries.clear();
  }
}
