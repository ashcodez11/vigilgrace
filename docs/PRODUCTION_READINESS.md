# Production readiness — SOS delivery, safe routing, places, support page

Last updated: 2026-10-23.

This document separates three things that are easy to blur together:

1. **Implemented and verified locally** — tests and a running server assert it.
2. **Implemented but waiting on an external credential or build** — the code path
   is real, but it cannot be called "working in production" yet.
3. **Not built** — stated plainly so nobody assumes it exists.

Nothing here claims a live SMS was delivered or a live route was calculated:
neither has been tested with real credentials in this round, by design.

## 1. Current status

| Capability | Code | Verified how | Production verdict |
| --- | --- | --- | --- |
| SMS adapter selection, credential validation, refusal when unconfigured | `backend/server/src/delivery/*` | `node --test test/providers.test.js test/readiness.test.js test/textbee.test.js` | Ready; needs provider credentials |
| Provider readiness separated from `/health` | `/ready` (503 when SMS cannot deliver) | `test/readiness.test.js`, live `curl /ready` → 503 with next action | Ready |
| Delivery ledger, idempotency, `outcome_unknown` handling | `delivery/dispatcher.js`, `routes/alerts.js` | `test/alerts.test.js`, `test/textbee.test.js` | Ready |
| Geocoding/routing proxy (Geoapify) with key kept server-side | `src/geo/geoapify.js`, `src/routes/geo.js` | `test/geo.test.js` (fixture provider, no network) | Ready; needs `GEOAPIFY_API_KEY` |
| Place + facility data and opening hours (OpenStreetMap/Overpass) | `src/geo/places.js`, `src/geo/opening-hours.js` | `test/geo.test.js`, `test/opening-hours.test.js` | Code ready; **live lookups currently refused upstream** (public Overpass at capacity). Self-host `OVERPASS_URL` before launch |
| Versioned safety estimate with refusal state and per-component sources | `src/geo/safety-score.js` | `test/geo.test.js` (unit + HTTP) | Ready |
| Safe Routes screen, route options, time selector, states | `src/app/(app)/safe-routes.tsx` | typecheck + web export + unit tests of pure helpers | Needs a development build for the map |
| Public support directory (`/support`) | `src/routes/support.js`, `shared/support-resources.json` | `test/support.test.js` + live server + browser DOM checks | Ready |
| In-app emergency directory | `src/app/(app)/support.tsx`, `src/content/support-resources.ts` | `tests/support-resources.test.ts` | Ready |

## 2. What was actually run

```bash
cd backend/server && node --test test/     # 197 pass, 0 fail
npx tsc --noEmit                           # clean
npx expo lint                              # clean
npx vitest run                             # 408 pass, 5 skipped
npx expo export --platform web             # succeeds; safe-routes and support route exported
npx expo config --type public              # plugin list resolves, includes @maplibre/maplibre-react-native
```

Live checks against a locally started backend:

- `GET /health` → `smsProvider: "unknown"` (no provider configured on this box).
- `GET /ready` → **503** with `problems: ["No SMS provider is configured."]` and a
  next action. A healthy process is not reported as a ready emergency path.
- `GET /support` → 200, `text/html`, 13 `tel:` links, strict CSP.
- Browser DOM at 360 px: no horizontal overflow, single-column entries, 52 px dial
  targets, skip link only visible on focus.

Not run (and why): no live Geoapify request (no key), no live SMS (stop rule +
no credentials), no Android build (no SDK/emulator in this environment).

## 3. External prerequisites

| Need | Variable / action | Where to get it |
| --- | --- | --- |
| Routing + destination search | `GEOAPIFY_API_KEY` | <https://myprojects.geoapify.com/> — free tier is metered |
| Real SMS | one of `twilio`, `webhook`, `textbee` plus its credentials | Twilio console; your webhook; TextBee dashboard (see `docs/TEXTBEE_GATEWAY.md`) |
| Map rendering on a device | a development build (native MapLibre) | `npx expo run:android` or `eas build --profile development` |
| Map tiles at scale | `EXPO_PUBLIC_MAP_STYLE_URL` pointing at your own/commercial style | MapLibre style provider |
| HTTPS in production | reverse proxy / hosting with a certificate | your deployment platform |

Secrets belong in `backend/server/.env` (gitignored) or the platform's secret
manager. Never prefix a secret with `EXPO_PUBLIC_`: that bundles it into the app.

## 4. Commands

```bash
# dependencies
npm install
npm --prefix backend/server install

# backend (maps work without a key for places; routing/search need one)
cd backend/server && cp .env.example .env    # then edit .env
npm start                                    # http://0.0.0.0:4001

# app
npm run start:go        # Expo Go: no native map (the screen says so)
npm run start           # dev-client mode
npx expo run:android    # development APK with MapLibre, needs Android SDK
eas build --platform android --profile development   # cloud development APK
```

## 5. Production checklist

**Transport and access**

- [ ] Serve the backend over HTTPS; the app must not use plain HTTP outside LAN dev.
- [ ] Set `VIGILGRACE_ALLOWED_ORIGIN` to your web origin instead of `*`.
- [ ] Set `VIGILGRACE_TRUST_PROXY=1` only behind a proxy that overwrites
      `X-Forwarded-For`; otherwise rate-limit keys are spoofable.
- [ ] Keep `VIGILGRACE_SMS_PROVIDER` explicit. `mock` requires
      `VIGILGRACE_ALLOW_MOCK=1` and must never be set in production.

**Secrets and data**

- [ ] Provider keys only in server env/secret manager; rotate on staff change.
- [ ] `shared/support-resources.json` is deployed next to the backend (the page
      returns 503 rather than inventing numbers when it is missing).
- [ ] Back up the JSON store (`backend/server/data/`) or run the Supabase mirror
      with its own backups; a lost ledger is a lost emergency record.
- [ ] Confirm the privacy position for your jurisdiction: the backend stores
      alerts and delivery results; it does not keep a location history.

**Emergency path**

- [ ] `/ready` returns 200, and your monitoring alerts on 503.
- [ ] Run `GET /ready?live=1` once with real credentials (read-only check).
- [ ] Send **one** live test SMS to a verified number you control, with the
      owner's explicit approval, and record the provider message id.
- [ ] Verify the retry path does not duplicate a message after a timeout
      (`outcome_unknown` must be visible in `/delivery/status`).

**Maps**

- [ ] `GEOAPIFY_API_KEY` set and `/geo/status` reports `routing.configured: true`.
- [ ] Provider quota/plan suits expected traffic; both routing and Overpass
      responses are cached server-side (5 min routes, 10 min places, 24 h search).
- [ ] Replace the public OSM raster tiles or confirm your volume is within
      their usage policy; attribution stays visible.
- [ ] **Point `OVERPASS_URL` at your own Overpass instance before launch.** The
      public `overpass-api.de` answers 502 "all query workers are busy" for
      minutes at a time (measured 2026-10-22: a trivial one-node query timed out
      on three public instances). The backend now asks only for a corridor along
      the route, writes a query timeout shorter than its socket timeout, retries
      once against an optional `OVERPASS_FALLBACK_URL`, and pauses place lookups
      for 60 s after two capacity failures — but none of that substitutes for
      capacity you control.
- [ ] Decide explicitly whether a fallback endpoint is acceptable: setting
      `OVERPASS_FALLBACK_URL` sends route coordinates to that host too.
- [ ] Confirm the app's degraded path with `/geo/status` showing
      `places.state: "paused"`: routes and the estimate's refusal must both be visible.

**App release**

- [ ] Build with `expo-dev-client`/EAS; the map is absent in Expo Go by design.
- [ ] Confirm the release APK's network security config allows only HTTPS.
- [ ] Keep the `/support` page reachable without the app: it is the public
      entry point for someone who cannot install anything.

**Incident response**

- [ ] Name an operator for delivery failures and a rollback path for the
      provider configuration.
- [ ] Log retention: server logs contain recipient masking and alert ids, not
      message bodies or coordinates.
- [ ] Have a reviewed script for "provider is down": switch provider via env,
      restart, re-attempt only recorded failed alerts.

## 6. Known gaps

- **Street lighting and official incident data** are not connected. The score
  excludes lighting and says so; no crime data is used or implied.
- **Cycling and public transport** routing are refused with a typed 400 — no
  provider in this deployment supports them.
- **Transit time** is not modelled: walking/driving durations come from Geoapify.
- **Map on web** is not rendered (the React Native MapLibre package has no web
  build); the screen shows the honest fallback. The public `/support` page is a
  no-script page and deliberately does not embed a map.
- **Expo Go** cannot show the map. This is a native-module limitation, not a bug.
- **Live provider verification** (Geoapify route, real SMS) remains outstanding
  until credentials and explicit approval exist.
