# TextBee SMS gateway (Android) — integration notes

TextBee lets one Android phone act as an SMS gateway: you install the TextBee
app, link it to a TextBee account, and your server asks TextBee's API to send an
SMS, which the phone actually transmits through its own SIM.

This document records the contract the backend implements, how to enable it, and
what has **not** been verified yet. The implementation lives in
`backend/server/src/delivery/providers.js` (mode `textbee`).

## Verified API contract

Read on 2026-10-22 from:

- https://textbee.dev/docs/api-reference
- https://textbee.dev/docs/sending-sms/sending-sms
- https://textbee.dev/docs/faq
- https://textbee.dev/docs/webhooks
- https://textbee.dev/docs/webhooks/events
- https://textbee.dev/docs/receiving-sms
- https://textbee.dev/docs/self-hosting
- https://textbee.dev/openapi.json

### Send one message

```http
POST https://api.textbee.dev/api/v1/gateway/send-sms
x-api-key: <API key from the TextBee dashboard>
Content-Type: application/json

{
  "recipients": ["+9198XXXXXXXX"],
  "message": "VigilGrace SOS: ...",
  "deviceId": "<id shown in the TextBee Android app>"
}
```

| Field | Required | Notes |
|---|---|---|
| `recipients` | yes | Array of **E.164** numbers (`+`, country code, no spaces). |
| `message` | yes | Body text. Long bodies may be split into segments. |
| `deviceId` | no | Which phone sends. Omitting it lets TextBee choose the default / most recently seen device, which is why this integration always sends it. |
| `siMSubscriptionId` | no | Dual-SIM selection; not used here. |
| `scheduledAt` | no | ISO-8601, up to 72 h ahead; not used here. |

Success (queued):

```json
{ "data": { "success": true, "message": "SMS added to queue for processing",
            "smsBatchId": "…", "recipientCount": 1 } }
```

`200` means **queued/accepted, not delivered**. Delivery is only knowable from
the batch/message history or from a webhook.

Documented status codes for this endpoint:

| Status | Meaning | Treatment here |
|---|---|---|
| 200 | accepted | `provider_accepted` (`sent` on the wire) |
| 400 | no enabled device / device disabled / email unverified / cannot push to phone | permanent failure, actionable text |
| 401 | missing, invalid or revoked API key | permanent failure |
| 404 | `deviceId` not on this account | permanent failure |
| 429 | daily/monthly/batch plan limit — nothing sent | retryable (bounded attempt ladder) |
| 5xx | server error ("retry later" per the FAQ) | retryable (bounded) |

No send-side idempotency key is documented. Webhooks carry an `idempotencyKey`,
but that is for *inbound* event delivery and must not be confused with send
deduplication. Therefore **a timeout is never retried automatically**.

Rate limits (FAQ): Free 50/day and 300/month, Pro unlimited daily with 5,000/month,
Scale 25,000/month, plus a per-batch cap. Our sends are serialised in-process
(one request in flight), and the phone applies its own configured 5-second gap
between messages.

## Configuration

Backend only, in `backend/server/.env` (gitignored):

```dotenv
VIGILGRACE_SMS_PROVIDER=textbee
TEXTBEE_API_KEY=...
TEXTBEE_DEVICE_ID=...
# optional
TEXTBEE_BASE_URL=https://api.textbee.dev   # self-hosted instance
TEXTBEE_TIMEOUT_MS=15000
```

Never put either value in an `EXPO_PUBLIC_*` variable, in
`config/local.config.json`, or in the app. The mobile app never talks to TextBee;
it only talks to this backend.

Unknown provider names are fatal at startup: the process refuses to start rather
than guess. An **unset** provider is still a supported state — SOS intake, local
event durability and the Supabase mirror keep working, and every SMS attempt is
refused with HTTP 503 and an explanation instead of being faked.

## Delivery semantics in VigilGrace

- Only **verified, owner-scoped** contacts get an SMS (`verifiedRecipients` in
  `backend/server/src/routes/alerts.js`).
- `mock` stays the default for tests and local development.
- Emergency sends are independent channels in the dispatcher queue: a TextBee
  failure cannot block the webhook/push/call channels, alert intake, local
  persistence or the cloud mirror.
- Events recorded per channel: `queued`, `attempted` (= outcome unknown),
  `provider_accepted`, `delivered` (only with a provider reference / receipt),
  `failed`, `simulated`, `skipped`.
- A TextBee **timeout or unreadable 200** becomes `outcome_unknown`: terminal in
  the queue, never auto-retried, and shown to the user as "Outcome unknown"
  rather than "Failed". Settle it with the phone's own sent-message list, or a
  provider receipt via `POST /delivery/receipt`.
- The alert body contains only the user's name, the trigger, a map link built
  from a real location fix, and a short instruction. No coordinates are invented:
  without a fix the message says "Location: not available."
- Phone numbers are redacted from provider details before they are stored or
  logged.

## Inbound SMS ("Receive SMS" toggle)

TextBee supports inbound messages, but enabling the toggle in the Android app
only makes the phone record them; it does **not** connect anything to
VigilGrace. This repository has **no inbound endpoint**, and none should be added
casually. If inbound SMS is ever wanted (e.g. a contact replying "SAFE"), the
documented design would be:

1. `POST https://api.textbee.dev/api/v1/webhooks` creates a subscription with our
   public HTTPS `deliveryUrl`, a `signingSecret`, and `MESSAGE_RECEIVED`.
2. TextBee POSTs the event and signs the **raw** body with HMAC-SHA256; the
   signature arrives in `X-Signature`.
3. Our endpoint must: verify that HMAC in constant time against the stored
   secret, reject bodies older than a short window (the payload carries
   `receivedAt`), deduplicate on `idempotencyKey`, answer 2xx only after the
   event is durably stored, and never trust `sender` until it is matched to a
   known contact of a known user. Unauthenticated inbound endpoints are not
   acceptable.
4. `GET /api/v1/gateway/messages?direction=received` is the pull-based
   alternative, with the same trust requirements.

That is a separate feature (consent, retention, abuse handling) and is
deliberately out of scope for the SOS phase.

## Testing

Automated (no network, mock provider default):

```bash
npm run backend:test
```

The TextBee unit tests replace `globalThis.fetch`; the integration test points
`TEXTBEE_BASE_URL` at a loopback HTTP server that speaks the real wire contract,
so the exact URL, header and body shape are asserted without contacting TextBee.

Opt-in live check — sends **one** clearly labelled test SMS and nothing else:

```bash
cd backend/server
TEXTBEE_LIVE_TEST=1 TEXTBEE_LIVE_TEST_NUMBER=+91XXXXXXXXXX node scripts/textbee-live-test.mjs
```

It refuses to run without both variables, never sends an SOS, and never prints
the API key or the full number.

## Not verified yet

- No real SMS has been sent from this repository to date. The gateway is
  configured on the device, but the API key, device id, plan limits, SIM state
  and actual handset delivery are unverified until the live script is run
  deliberately.
- The 5-second in-app send delay and TextBee's per-batch pacing have not been
  observed end to end.
- Delivery receipts (the only path to `delivered`) require a webhook subscriber
  or a manual check of the phone; neither is wired up.
- Inbound SMS: not implemented.
