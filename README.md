# VigilGrace — Women Safety Communication System

Expo (SDK 57) / React Native app with a small Node.js backend. The app raises a
cancellable SOS, seals the alert with post-quantum cryptography, has the backend
message **verified** emergency contacts, and records per-contact delivery
results the UI reports honestly.

## What is implemented

| Area | Status |
| --- | --- |
| Manual SOS with countdown / cancel / send-now, retry with backoff | Implemented, unit + e2e tested |
| Sealed alert envelope (ML-KEM-768 → HKDF → AES-256-GCM, ML-DSA-65 signature) | Implemented, tested |
| Backend alert intake, signature/key/owner checks, idempotent `alertId` | Implemented, backend tested |
| Retry of a **recorded** failed alert (re-attempts only unreached contacts) | Implemented, backend tested |
| Emergency contacts CRUD + OTP verification; only verified contacts are alerted | Implemented, backend tested |
| SMS providers: `mock` (dev only), `twilio`, `webhook`, TextBee Android gateway (`textbee`) | Implemented and unit/integration tested; **no real SMS sent yet** — see [docs/TEXTBEE_GATEWAY.md](docs/TEXTBEE_GATEWAY.md) |
| Shake-to-SOS (foreground only, cooldown + debounce) | Implemented, detector tested; device sensor untested this round |
| Voice-distress acoustic prototype (foreground only, corroboration required by default) | Prototype, analyzer tested |
| Evidence metadata (SHA-256 digests, audio stays on device) | Implemented, tested |
| Dual themes, tab navigation, history, security status | Implemented |
| Safe Routes & Nearby Places: fastest / safer / balanced routes, walk + drive, departure time, mapped places + opening status | Implemented, backend tested; map needs a **development build** (MapLibre native), routing needs `GEOAPIFY_API_KEY` |
| Emergency help directory in the app and a public `/support` page | Implemented, every entry carries its official source; dataset validated in tests |

### Explicitly not claimed

- No background, lock-screen or power-button activation. Accelerometer and
  microphone monitoring stop when the app is backgrounded.
- No wearable or Bluetooth trigger. The earlier BLE pendant experiment was
  removed on 2026-10-18; there is no pairing UI, BLE permission or pendant
  route in the app.
- No end-to-end encryption against the backend: the server must decrypt an
  alert to send SMS, so it is inside the trust boundary.
- Hashes prove integrity, not authorship; authenticity comes from the ML-DSA
  signature on the sealed envelope.
- Mock delivery sends nothing. A "SIMULATED" result is not evidence a message
  reached a person.

## Setup

```bash
npm install
npm --prefix backend/server install
```

Backend (mock SMS, dev only):

```bash
VIGILGRACE_SMS_PROVIDER=mock VIGILGRACE_ALLOW_MOCK=1 PORT=4001 npm run backend:start
```

Backend with a real SMS gateway (TextBee, your own Android phone):

```bash
cd backend/server
cp .env.example .env        # then set, in .env only:
#   VIGILGRACE_SMS_PROVIDER=textbee
#   TEXTBEE_API_KEY=...
#   TEXTBEE_DEVICE_ID=...
npm start
```

The key never leaves the backend. A timeout is reported as "outcome unknown" and
is never retried automatically, so a contact is not texted twice. Contract, test
steps and current limits: [docs/TEXTBEE_GATEWAY.md](docs/TEXTBEE_GATEWAY.md).

App:

```bash
npm run web          # preview in a browser
npm run start:go     # Expo Go on a phone, over the LAN (exp:// URL)
npx expo run:android # development build for device testing
```

Because `expo-dev-client` is a direct dependency, a bare `npm start` starts the
dev server in **development-build** mode and advertises a
`vigilgrace://expo-development-client/?url=...` link, which Expo Go cannot open.
`npm run start:go` pins `--go --lan` so the link is an `exp://<lan-ip>:8081` URL.
If the dev server restarts, an app that was already running keeps the stale
bundle and shows "Cannot connect to Expo CLI": reload it (press `r`, or shake →
Reload) — Expo's HMR client does not reconnect on its own.

The app talks to the backend on port 4001. How that address is chosen:

| Runtime | Loopback config (`localhost:4001`) becomes |
|---|---|
| Android emulator | `http://10.0.2.2:4001` (the emulator's host alias) |
| Physical Android/iOS on a development build | the LAN host the Expo dev server reports, e.g. `http://192.168.1.2:4001` |
| iOS simulator / web | `http://localhost:4001` unchanged |

A physical phone cannot reach the computer through `localhost` or `10.0.2.2`.
Start Expo on the LAN (the default; not `--localhost` or `--tunnel`) and the
address is derived automatically. To pin it explicitly, set
`EXPO_PUBLIC_API_URL` / `extra.apiBaseUrl` / `config/local.config.json`, or use
Settings → Backend (a "Test connection" button reports what actually answered).

### Cleartext HTTP on Android

Android 9+ blocks plain HTTP by default. Debug builds opt out wholesale
(`android/app/src/debug/AndroidManifest.xml`). Release and EAS `preview` APKs
inherit `android/app/src/main/res/xml/network_security_config.xml` instead, which
keeps cleartext **disabled** and re-enables it only for the listed local
hosts (`localhost`, `127.0.0.1`, `10.0.2.2`, and the current dev machine IP).

That file has no CIDR support, so if the computer's LAN address changes
(`ipconfig getifaddr en0`), update the matching `<domain>` entry and rebuild.
Anything beyond local development must be served over HTTPS.

### When the app cannot reach the backend

The app no longer reports a single flat failure. Contacts, Settings and the
dashboard show a classified reason with actions:

| Shown | Meaning | Fix |
|---|---|---|
| Nothing listening | The host answered but nothing is on that port | Start the backend |
| No route | Wrong network or a changed LAN address | Same Wi-Fi; re-check the address |
| Timed out | No answer within 4 s | Wake the computer, verify the network |
| Plain HTTP blocked | Android release APK refused cleartext | Use `npx expo run:android` or HTTPS |
| Not the backend | Something else answered on that port | Correct the URL |

The check probes the configured address, then the last address that actually
worked, then the dev-server host — so a router that hands out a new LAN IP
recovers without the user retyping anything. "Test connection" in Settings runs
the same probe.

### Maps (Safe Routes & Nearby Places)

The map is rendered by `@maplibre/maplibre-react-native` (native SDK). It is
**not available in Expo Go** and not on web: the app shows an explicit notice in
those runtimes instead of a blank or fake map. Build a development app to use
it:

```bash
npx expo run:android                     # local, needs Android SDK
eas build --platform android --profile development   # cloud build
```

Routing and destination search are proxied by the backend, which holds
`GEOAPIFY_API_KEY` (see `backend/server/.env.example`). Without it those
endpoints answer `503 geo-not-configured` — never an empty result set. Place
data and opening hours come from OpenStreetMap's Overpass API and need no key.

Tiles default to the public OpenStreetMap raster style, which is fine for
low-volume use **with attribution** but not for app-scale traffic. Set
`EXPO_PUBLIC_MAP_STYLE_URL` to a self-hosted or commercial MapLibre style before
shipping widely; attribution stays visible either way.

The public support directory is served at `/support` by the backend
(`backend/server/src/routes/support.js`) from the same dataset the app bundles
(`shared/support-resources.json`). It needs no account, sets no cookies and runs
no scripts.

Never commit `config/local.config.json`, `backend/server/.env`,
`backend/server/data/`, signing keys, or real contact numbers.

## Verification

```bash
npm run typecheck    # tsc --noEmit
npm run lint         # expo lint
npm test             # client unit + e2e (spawns a real backend on loopback)
npm run backend:test # backend node --test
```

`tests/sos-alert-e2e.test.ts` drives the real HTTP client, envelope sealing and
`dispatchSos` against a real backend process in mock provider mode. It never
sends a real message.

## Screenshots

`docs/preview/` contains captures of the SOS countdown, cancellation, simulated
success, honest failure, contact verified/unverified/pending states, history,
trigger screens and settings. All contacts there are placeholders
(`+9190000000xx`).

## Deeper docs

- `docs/AGENT_HANDOFF.md` — architecture and prior design notes
- `docs/OTP_DELIVERY_DIAGNOSIS_2026-10-16.md` — verification-code delivery fix
- `docs/SAFETY_FEATURE_UPDATE_2026-10-18.md` — safety feature audit and fixes
- `docs/PRODUCTION_READINESS.md` — what is live, what is blocked, and the production checklist
