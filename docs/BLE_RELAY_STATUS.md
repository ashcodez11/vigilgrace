# BLE Relay — Status, Research and Claim Boundaries

_Date: 2026-10-21. Supersedes any earlier pendant/relay wording._

## What exists today

| Layer | State |
| --- | --- |
| Relay **packet format** (`src/core/relay/relay-protocol.ts`) | Implemented and unit-tested (25 tests, `tests/relay-protocol.test.ts`) |
| Session-key provisioning flow | **Not implemented** (design: backend distributes a 32-byte per-SOS key to verified contacts) |
| Native BLE transport (advertiser / scanner / GATT) | **Not implemented. No dependency chosen.** |
| Phone-to-phone or mesh delivery | **Never demonstrated.** No device-level test has moved a packet over the air. |

The only permitted product wording is:

> "A relay protocol module is implemented and unit-tested. Phone-to-phone relay
> is not available in this build."

No screen, notification, README or store listing may describe BLE relay, mesh
networking or "SOS works offline via nearby phones" as an available feature.
The previous BLE pendant path was removed on 2026-10-18 (see
`docs/AGENT_HANDOFF.md`) and nothing in this repo replaces its transport.

## What the protocol guarantees (tested, offline)

- **Authenticated**: 12-byte truncated HMAC-SHA-256 over every field, keyed by a
  32-byte session key unknown to third parties. Wrong key, tampered byte,
  unknown version/trigger/hop → refused with a named reason.
- **Minimal**: 37 bytes. Carries no identity, no alert text, no evidence
  reference.
- **Expiring**: absolute `issuedAt + ttl` window, ttl clamped to 30–1530 s,
  30 s clock-skew tolerance. Relaying (`advanceRelayHop`) preserves seq and the
  original window — a hop **never extends a packet's life**.
- **Replay-protected**: ledger keyed `(keyId, seq, hop)`, time-pruned and
  size-capped (default 20 000 entries).
- **Coarse location only**: lat/lon quantised to 0.001° (~111 m) cells with a
  declared 160 m error bound. Exact coordinates are never encoded.
- **Bounded propagation**: hop budget 3, decremented and re-signed per hop.

## Library research (why no dependency was added)

Constraints checked before selecting anything:

1. **Expo SDK 57 compatibility.** The de-facto standard `react-native-ble-plx`
   does not track Expo SDK releases; SDK 54+ support lives in a community fork,
   and the original is Flow-typed with new-architecture gaps. Adding it would
   make `npx expo start` (Expo Go) fail and pin the project to an unofficial
   branch — unacceptable for a safety app.
2. **Development build requirement.** Any real BLE library requires a custom
   dev build / EAS build (`expo run:android|ios`), not Expo Go. That is fine
   for later device verification but means nothing here can be claimed from CI
   alone.
3. **Permissions.** Android 12+: `BLUETOOTH_SCAN`/`BLUETOOTH_CONNECT`, plus
   location-adjacent rules (`neverForLocation` is NOT claimable because the SOS
   fix uses location separately). iOS: `NSBluetoothAlwaysUsageDescription`,
   and CoreBluetooth central-peripheral role distinctions matter.
4. **Background-operation limits.** iOS aggressively kills background
   scanning/advertising and throttles state restoration; Android 12+ requires
   a foreground service with a `connectedDevice`/`location` type and OEM
   battery-optimisation whitelisting. A "your phone will relay SOSes while the
   app is closed" claim cannot be honoured on either platform's stock
   settings, so the feature must be designed around what survives, measured on
   real devices — not around the spec sheet.
5. **Payload reality.** Legacy advertising is 31 bytes total, extended
   advertising ~255, a single GATT ATT write 127–517 depending on negotiation.
   This is exactly why the 3–7 KB post-quantum envelope cannot ride BLE and the
   37-byte symmetric packet exists.

**Decision:** ship the protocol module only. Choose a transport (candidate:
`react-native-ble-plx` community fork behind an EAS dev build, evaluated on
real hardware) in a separate, device-verified milestone. Do not add the
dependency until that evaluation runs, because an unverifiable native module
in a safety app is worse than none.

## Requirements before any relay claim may be upgraded

1. Session-key provisioning endpoint + client flow (backend, authenticated).
2. Transport behind an interface (`RelayTransport`) with Android and iOS dev
   builds.
3. Device-level tests: two real phones, N×M matrix of OS versions, packets
   received, deduped (ledger), and hop-2 reachability — with logs archived.
4. Battery/foreground-service audit for the relaying phone.
5. Updated claim boundary in this file and every UI surface.
