# Persistence & Supabase — Decision Record

_Date: 2026-10-21. Referenced from `backend/server/src/util/store.js`._

## Decision

**Keep the Node.js backend as the system of record. Do NOT adopt Supabase in
this release.** `backend/supabase/` remains an empty scaffold (`migrations/`,
`functions/shared/` contain no files) and no application code references the
Supabase SDK. It is a placeholder for the revisit condition below, nothing more.

## What the Node backend actually is today

- Custom post-quantum intake: ML-KEM-768 encapsulation + ML-DSA-65 signature
  verification + AES-256-GCM opening per alert (`src/crypto/envelope.js`), with
  kid/iat/exp claims, freshness policy and two durable replay ledgers
  (whole-envelope digest + AEAD key-nonce identity).
- Fixed-window, per-route-class rate limiting with env overrides
  (`src/util/rate-limit.js`).
- Durable delivery dispatcher: idempotency key `(alertId, contactId, channel)`,
  bounded retry/backoff ladder, honest terminal states, provider receipts only
  via `POST /delivery/receipt` (`src/delivery/dispatcher.js`).
- JSON file store with atomic temp-file publish, forced `0600` mode and a
  pid lock that refuses a second writer (`src/util/store.js`).
- 37 passing `node:test` tests over loopback HTTP, including signed-envelope,
  freshness, replay, rate-limit and deletion cases.

## Supabase comparison

| Dimension | Node backend (today) | Supabase (if adopted) |
| --- | --- | --- |
| PQC envelope verification | In-process, tested | Must run in an Edge/Deno function — `@noble/post-quantum` bundles into edge-runtime are unverified; the verification code **still lives server-side**, so RLS buys nothing for the security-critical step |
| Row-level security | Owner scoping in route code, tested | Genuine strength **for data access**, but the alert path is a write-verify-transform pipeline, not ad-hoc reads |
| Delivery queue/dispatcher | Implemented with backoff + receipts | Would be re-implemented in Postgres + pg_cron/Edge functions; no SMS/OTP provider integration exists for it |
| Auth | Session tokens + registered device keys (kid binding) | Supabase Auth would replace the custom OTP flow that the contact-verification UX depends on |
| Evidence storage | Deliberately absent — artifacts stay on device, metadata only | Public bucket tempting; wrong default for a safety app (see below) |
| Ops | Single file, single node, honest limits | Managed Postgres, migrations, RLS policies to write and audit |
| Migration risk | — | Every currently-green test (client + backend) touches this pipeline |

The honest pro-Supabase argument is the one already noted in `store.js`:
**real concurrency**. The JSON store is single-writer by design; a second
process is refused rather than corrupting data. That is a limitation, but the
answer to it is a database, not necessarily Supabase — plain Postgres behind
the same Node server preserves the tested pipeline and fixes the limitation.

## Revisit conditions (any one triggers re-evaluation)

1. Multiple backend instances or regions are required.
2. Third-party responders (police NGO dashboard etc.) need scoped read access
   — then RLS earns its keep.
3. Evidence upload (bytes, not metadata) is ever designed — then a private
   bucket with signed URLs and server-side encryption becomes real work.

If adopted later, the non-negotiables: migrations under version control,
least-privilege RLS (no `anon` select on any user table), service-role key
only inside server code (never in the app bundle), storage buckets private by
default.

## Evidence: actual behavior (audit, 2026-10-21)

**Capture.** Consent-gated in settings (`evidenceRecordingConsent`), max 30 s,
microphone only, into the app's cache directory (`use-evidence-recorder.ts`).
**There is no call-recording feature and none is claimed** — cellular call
recording is not legally available on the primary target platform and the app
does not attempt it. Recording law varies by jurisdiction; the consent gate is
a floor, not a legal defence.

**Upload.** Artifact bytes never leave the device in this build:
`sos-service.ts` attaches metadata with `uploaded: false`, and
`sanitizeEvidenceRecord` on the server rejects any request containing
`content`/`audio`/`bytes`/`contentForHash` with a 400. Because there is no
binary upload, "encrypted before upload" is moot today; if upload is ever
added it must be client-side encrypted (the backend deliberately cannot see
artifact content — only the SHA-256 digest), with bounded retries under an
idempotency key in the same style as the dispatcher's `(alertId, contactId,
channel)`.

**Integrity.** Each record carries SHA-256 over the bytes (`buildEvidenceRecord`
recomputes; a supplied digest is dropped, never trusted) and the whole alert
payload — evidence metadata included — is inside the ML-DSA-signed envelope, so
the chain is: signature verifies → payload hash matches → record hash matches
the artifact on the user's device.

**Retention & deletion.**
- Device: clips live in the OS cache directory and **can be purged by the OS at
  any time**; the digest attached at SOS time remains verifiable against a clip
  that still exists. This is a known durability limit, not a bug.
- Server: alert records (metadata + full envelope for audit) persist until
  deleted. As of today deletion is explicit and owner-scoped:
  `DELETE /alerts/:id` and `DELETE /alerts` remove the rows, cancel pending
  delivery jobs, and answer with a note that messages already handed to a
  provider cannot be recalled. Client wrappers: `deleteAlert` /
  `clearAlertHistory` in `src/services/backend.ts`.
- Not yet implemented (explicit gap): any automatic TTL. A deployment that
  needs one should add a nightly `store` sweep, not rely on Supabase.
