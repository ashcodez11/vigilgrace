/**
 * Emergency alert routes: server post-quantum keys, sealed-envelope intake,
 * history, evidence metadata attachment and delivery-queue intake.
 *
 * Contract (must match src/services/backend.ts in the app):
 *   GET  /crypto/server-keys   -> {kemPublicKeyB64, sigPublicKeyB64, keyId, algorithms}
 *   POST /alerts {envelope}    -> {accepted, duplicate, report}
 *   GET  /alerts?limit=        -> {alerts:[summary]}
 *   GET  /alerts/:id           -> {report}
 *   DELETE /alerts/:id         -> {ok, deleted, cancelledRetries, note}
 *   DELETE /alerts             -> {ok, deleted, note}
 *   POST /alerts/:id/evidence  -> {ok:true, evidence}
 *
 * Safety invariants enforced here:
 *  - An alert is only recorded when its ML-DSA-65 signature verifies AND the
 *    signing key is registered for the calling user (no self-declared keys),
 *    the envelope is still inside its freshness window, and it has not been
 *    consumed before (replay / AEAD key-nonce reuse protection).
 *  - Delivery is reported as `provider_accepted` (taken by a provider),
 *    `delivered` (provider receipt) or `simulated` (explicit mock) — never as
 *    handset delivery on the strength of an acceptance alone.
 *  - Delivery goes through the dispatcher queue, so one channel failing never
 *    stops the others and a retry can never re-message a contact who was reached.
 *  - Contacts are never messaged unless they are verified; alert history and
 *    evidence are owner-scoped. Phone numbers never reach the logs.
 */

import { timingSafeEqual } from 'node:crypto';

import {
    aeadKeyNonceId,
    ENVELOPE_VERSION,
    envelopeDigest,
    EnvelopeError,
    fromBase64Strict,
    isSealedEnvelope,
    openAlertEnvelope,
    verifyEnvelopeSignature,
} from '../crypto/envelope.js';
import {
    CLOCK_SKEW_MS,
    REPLAY_WINDOW_MS,
    ReplayCache,
    SIGNER_GRACE_MS,
} from '../crypto/freshness.js';
import {
    publicServerKeys,
    resolveServerKemKey
} from '../crypto/server-keys.js';
import { resolveMode } from '../delivery/providers.js';
import { fail, json, readJson } from '../util/http.js';
import { authenticate } from './auth.js';
import { toE164 } from './contacts.js';

const CONFIRMED_STATES = Object.freeze([
  'delivered',
  'provider_accepted',
  'simulated',
  // Wire vocabulary the app already used before the dispatcher existed.
  'sent',
]);
const EVIDENCE_KINDS = Object.freeze(['audio', 'location-snapshot', 'note']);
const SHA256_B64_RE = /^[A-Za-z0-9+/]{43}=$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_EVIDENCE_RECORDS = 20;
const MAX_EVIDENCE_PER_ALERT = 50;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const TRIGGERS = Object.freeze(['manual', 'shake', 'voice', 'motion', 'relay', 'panic-app', 'test']);
const MAX_MESSAGE_CHARS = 500;
const MAX_ALERT_ID_CHARS = 128;

const NO_CONTACTS_MESSAGE =
  'No verified emergency contacts are configured, so no alert was sent. Add and verify a contact, ' +
  'then tap Retry — the same alert ID is reused, so nothing is duplicated.';

function requireUser(store, req, res, now) {
  const user = authenticate(store, req, now());
  if (!user) {
    fail(res, 401, 'Not signed in.');
    return null;
  }
  return user;
}

/** Constant-time compare for two public keys (both are attacker-controlled). */
function sameBytes(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Is this signing key one the account has ever registered?
 * The current key always matches. A retired key matches only inside
 * SIGNER_GRACE_MS, so a device that rotated its identity key cannot lose an
 * alert that was already signed and in flight.
 */
function resolveSignerKey(user, signerPub, nowMs) {
  if (user.mlDsaPublicKeyB64 && sameBytes(Buffer.from(user.mlDsaPublicKeyB64, 'base64'), signerPub)) {
    return { ok: true, retired: false };
  }
  const history = Array.isArray(user.mlDsaKeyHistory) ? user.mlDsaKeyHistory : [];
  const entry = history.find((h) => sameBytes(Buffer.from(h.keyB64, 'base64'), signerPub));
  if (!entry) return { ok: false, reason: 'unregistered' };
  if (entry.retiredAt && Date.parse(entry.retiredAt) + SIGNER_GRACE_MS <= nowMs) {
    return { ok: false, reason: 'expired-grace' };
  }
  return { ok: true, retired: true };
}

/**
 * Validate the decrypted payload's shape before anything is sent.
 * Returns { ok } or { ok:false, error } with a reason a caller can act on.
 */
export function validateAlertPayload(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'Payload is not an object.' };
  if (typeof payload.alertId !== 'string' || !payload.alertId || payload.alertId.length > MAX_ALERT_ID_CHARS) {
    return { ok: false, error: 'alertId must be a non-empty string.' };
  }
  if (typeof payload.userId !== 'string' || !payload.userId) {
    return { ok: false, error: 'userId is required.' };
  }
  if (!TRIGGERS.includes(payload.trigger)) {
    return { ok: false, error: `Unknown trigger "${String(payload.trigger).slice(0, 32)}".` };
  }
  const created = Date.parse(payload.createdAt);
  if (!Number.isFinite(created)) {
    return { ok: false, error: 'createdAt must be an ISO-8601 timestamp.' };
  }
  // A payload may claim any createdAt; the envelope's signed iat/exp are the
  // freshness authority. Here we only refuse nonsense that would corrupt history
  // ordering, with the same documented skew.
  const nowMs = Date.now();
  if (created > nowMs + CLOCK_SKEW_MS) {
    return { ok: false, error: 'createdAt is in the future beyond the allowed clock skew.' };
  }
  if (payload.message !== undefined) {
    if (typeof payload.message !== 'string' || payload.message.length > MAX_MESSAGE_CHARS) {
      return { ok: false, error: `message must be a string of at most ${MAX_MESSAGE_CHARS} characters.` };
    }
  }
  if (payload.location != null) {
    const loc = payload.location;
    const lat = Number(loc.latitude);
    const lon = Number(loc.longitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      return { ok: false, error: 'location.latitude must be between -90 and 90.' };
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      return { ok: false, error: 'location.longitude must be between -180 and 180.' };
    }
    if (loc.timestamp !== undefined && !Number.isFinite(Date.parse(String(loc.timestamp)))) {
      const numeric = Number(loc.timestamp);
      if (!Number.isFinite(numeric) || numeric <= 0) {
        return { ok: false, error: 'location.timestamp must be an ISO-8601 string or epoch milliseconds.' };
      }
    }
  }
  if (payload.evidence !== undefined && !Array.isArray(payload.evidence)) {
    return { ok: false, error: 'evidence must be an array when present.' };
  }
  return { ok: true };
}

/**
 * Evidence is metadata ONLY. Raw audio/location bytes never belong here.
 *
 * `rejectContent` is true for the direct evidence endpoint, where a caller
 * sending content gets an explicit 400. Evidence already inside a SIGNED payload
 * is mapped to metadata instead (dropping the content field) — the envelope is
 * authentic, so losing the record would lose evidence, while the content itself
 * is still never stored.
 */
function sanitizeEvidenceRecord(input, { rejectContent = true } = {}) {
  if (!input || typeof input !== 'object') return null;
  if (
    rejectContent &&
    ('bytes' in input || 'contentForHash' in input || 'content' in input || 'audio' in input)
  ) {
    return null;
  }
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id || id.length > 128) return null;
  if (!EVIDENCE_KINDS.includes(input.kind)) return null;
  const createdAt = typeof input.createdAt === 'string' ? input.createdAt : '';
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) return null;
  const sha256 = typeof input.sha256 === 'string' ? input.sha256.trim() : '';
  if (!SHA256_B64_RE.test(sha256) && !SHA256_HEX_RE.test(sha256)) return null;

  const record = {
    id,
    kind: input.kind,
    createdAt: new Date(createdAt).toISOString(),
    sha256,
    uploaded: Boolean(input.uploaded),
  };
  if (typeof input.localUri === 'string' && input.localUri.length <= 512) {
    record.localUri = input.localUri;
  }
  if (typeof input.contentType === 'string' && input.contentType.length <= 64) {
    record.contentType = input.contentType;
  }
  if (Number.isFinite(input.sizeBytes) && input.sizeBytes >= 0) {
    record.sizeBytes = Math.floor(input.sizeBytes);
  }
  return record;
}

function summaryOf(alert) {
  return {
    id: alert.id,
    status: alert.status,
    trigger: alert.trigger,
    createdAt: alert.createdAt,
    location: alert.location ? { latitude: alert.location.latitude, longitude: alert.location.longitude } : null,
    deliveryMode: alert.deliveryMode,
    payloadHashB64: alert.payloadHashB64,
    ...(alert.evidence && alert.evidence.length > 0 ? { evidence: alert.evidence } : {}),
  };
}

/**
 * Map dispatcher states onto the vocabulary the app already understands
 * (src/core/types.ts `DeliveryState`). Deliberately lossy in one direction only:
 * nothing here may upgrade a status, because the app renders these words to a
 * person in danger. `skipped`/`expired` become `failed` and keep their detail
 * text, which says what was not configured and what to do about it.
 */
function toClientState(state) {
  if (state === 'provider_accepted') return 'sent';
  if (state === 'simulated') return 'simulated';
  if (state === 'delivered') return 'delivered';
  if (state === 'queued') return 'queued';
  if (state === 'attempted') return 'pending';
  // A provider that never answered is not a failure: the message may be on its
  // way. The app renders this as "outcome unknown" and never retries it itself.
  if (state === 'outcome_unknown') return 'outcome_unknown';
  return 'failed';
}

export function registerAlertRoutes(router, ctx) {
  const { store, env, dispatcher } = ctx;
  const now = () => (ctx.now ? ctx.now() : Date.now());
  /** Serialises concurrent retries of the same alert so nobody is messaged twice. */
  const inFlightRetries = new Map();
  /**
   * Replay guards. In memory, bounded, and sized to the documented window:
   * anything older can no longer pass the freshness test, so forgetting it is
   * safe; the durable dedupe of one emergency is the alertId in the data file.
   */
  const consumedDigests = new ReplayCache(REPLAY_WINDOW_MS);
  const consumedKeyNonces = new ReplayCache(REPLAY_WINDOW_MS);
  const allowLegacyV1 = String(env.VIGILGRACE_ALLOW_LEGACY_V1 ?? '') === '1';

  /** Verified contacts, with the routable number resolved once. */
  const verifiedRecipients = (user) =>
    store.data.contacts
      .filter((c) => c.userId === user.id && c.verified)
      .map((c) => ({ id: c.id, name: c.name, to: toE164(c.phone), pushToken: c.pushToken ?? null }));

  const buildReport = (alertId, results) => {
    const confirmed = results.some((r) => CONFIRMED_STATES.includes(r.state));
    return {
      alertId,
      status: confirmed ? 'delivered' : 'failed',
      deliveryMode: resolveMode(env),
      results,
      updatedAt: new Date(now()).toISOString(),
    };
  };

  /** Run the queue for one alert and return app-shaped results. */
  async function dispatchAndCollect(alertId) {
    await dispatcher.flush({ at: now(), onlyAlertId: alertId });
    return dispatcher.resultsFor(alertId).map((r) => ({
      contactId: r.contactId,
      contactName: r.contactName,
      channel: r.channel,
      state: toClientState(r.state),
      detail: r.detail,
    }));
  }

  // Public: the app seals alerts to this KEM key. Public halves only — the
  // secret halves are what decrypt, and they never leave the server.
  router.add('GET', '/crypto/server-keys', async (req, res) =>
    json(res, 200, publicServerKeys(store, env)));

  router.add('POST', '/alerts', async (req, res) => {
    const user = requireUser(store, req, res, now);
    if (!user) return undefined;

    const body = await readJson(req);
    if (!body) return fail(res, 400, 'Malformed JSON body.');
    const envelope = body.envelope;
    if (!isSealedEnvelope(envelope)) {
      return fail(res, 400, 'Malformed alert envelope; nothing was sent.', 'malformed');
    }

    // Retries reuse the alertId, so an alert that is already recorded returns
    // its stored verdict instead of delivering twice.
    const existing = store.data.alerts.find((a) => a.id === envelope.alertId);
    if (existing) {
      if (existing.userId !== user.id) {
        return fail(res, 403, 'That alert ID belongs to another account.', 'foreign-alert-id');
      }

      // An alert recorded as FAILED is still retryable — that is exactly what
      // the app's "Retry (same alert ID)" button promises. The dispatcher only
      // re-queues jobs that never reached a provider, so contacts already
      // reached are never messaged a second time. A delivered alert stays immutable.
      if (existing.report?.status === 'failed') {
        let pending = inFlightRetries.get(existing.id);
        if (!pending) {
          pending = (async () => {
            dispatcher.requeue(existing.id, { at: now() });
            const results = await dispatchAndCollect(existing.id);
            if (results.length === 0) return;
            existing.report = buildReport(existing.id, results);
            existing.status = existing.report.status;
            existing.deliveryMode = existing.report.deliveryMode;
            store.save();
            console.log(
              `[alert] ${existing.id} retried mode=${existing.report.deliveryMode} confirmed=${existing.status === 'delivered'}`,
            );
          })().finally(() => inFlightRetries.delete(existing.id));
          inFlightRetries.set(existing.id, pending);
        }
        await pending;
        return json(res, 200, {
          accepted: true,
          duplicate: true,
          retried: true,
          report: existing.report,
        });
      }

      return json(res, 200, { accepted: true, duplicate: true, report: existing.report });
    }

    if (!user.mlDsaPublicKeyB64) {
      return fail(
        res,
        409,
        'This account has no registered signing key, so the alert could not be verified and nothing was sent. ' +
          'Sign out and sign in again to register this device’s key, then retry.',
        'no-registered-key',
      );
    }

    let signerPub;
    try {
      signerPub = fromBase64Strict(envelope.signerPubB64, 'signerPubB64');
    } catch {
      return fail(res, 400, 'The alert envelope’s signing key is malformed; nothing was sent.', 'malformed');
    }

    // v1 envelopes have no kid/iat/exp and cannot be checked for replay. They are
    // refused unless the operator explicitly opts in for a transition window.
    if (envelope.v === 1 && !allowLegacyV1) {
      return fail(
        res,
        400,
        'This alert used an outdated envelope format with no expiry, so it cannot be checked for replay. ' +
          'Update the app and retry.',
        'unsupported-version',
      );
    }

    const signerMatch = resolveSignerKey(user, signerPub, now());
    if (!signerMatch.ok) {
      return fail(
        res,
        403,
        signerMatch.reason === 'expired-grace'
          ? 'The alert was signed with a device key that was rotated out of its acceptance grace period; nothing was sent.'
          : 'The alert was signed with a key that is not registered for your account; nothing was sent.',
        'unregistered-signing-key',
      );
    }
    if (!verifyEnvelopeSignature(envelope)) {
      return fail(res, 400, 'The alert signature is not valid; nothing was sent.', 'bad-signature');
    }

    // Replay guards. `peek` first so a duplicate can be answered from the
    // recorded verdict instead of being refused, and commit only after the alert
    // has actually been accepted — a refusal must never burn the envelope's
    // identity, because a legitimate retry submits the very same bytes.
    const digest = envelopeDigest(envelope);
    const keyNonceId = aeadKeyNonceId(envelope);
    const prior = consumedDigests.peek(digest, now());
    if (prior?.report) {
      return json(res, 200, { accepted: true, duplicate: true, replayed: true, report: prior.report });
    }
    const otherDigestOnSameKey = consumedKeyNonces.peek(keyNonceId, now());
    if (otherDigestOnSameKey && otherDigestOnSameKey !== digest) {
      // Two different messages sharing one AEAD key+nonce: AES-GCM cannot
      // tolerate that, so the second is refused rather than decrypted.
      return fail(
        res,
        400,
        'This alert reused the encryption nonce of another message; it was refused to keep both messages private.',
        'replay-detected',
      );
    }

    const resolved = resolveServerKemKey(store, env, envelope.kid, { nowMs: now() });
    if (resolved.status !== 'ok') {
      return fail(
        res,
        400,
        resolved.status === 'unknown-key-version'
          ? 'This app is sealing alerts to a server key it no longer publishes. Fetch the current key and retry — the same alert ID is reused, so nothing is duplicated.'
          : 'This alert was sealed to a server key that has been retired past its retention window; nothing was sent.',
        resolved.status,
      );
    }

    let opened;
    try {
      opened = openAlertEnvelope(envelope, resolved.secretKey, {
        nowMs: now(),
        ignoreFreshness: allowLegacyV1 && envelope.v === 1,
      });
    } catch (err) {
      // Reason codes only — never plaintext, keys or ciphertext in the response.
      const code = err instanceof EnvelopeError ? err.code : 'malformed';
      const friendly =
        code === 'expired'
          ? 'The alert envelope had passed its accepted lifetime, so it was not delivered. Trigger the SOS again — a fresh alert is sent immediately.'
          : code === 'issued-in-future'
            ? 'The alert envelope is stamped in the future beyond the allowed clock skew; check this device’s clock and retry.'
            : `The alert envelope could not be opened (${code}); nothing was sent.`;
      return fail(res, 400, friendly, code);
    }

    const payload = opened.payload;
    if (payload.userId !== user.id) {
      return fail(res, 403, 'The alert payload belongs to a different account; nothing was sent.', 'foreign-user-id');
    }
    const validated = validateAlertPayload(payload);
    if (!validated.ok) {
      return fail(res, 400, `The alert payload is invalid: ${validated.error} Nothing was sent.`, 'invalid-payload');
    }

    const recipients = verifiedRecipients(user);
    const routable = recipients.filter((r) => r.to || r.pushToken);
    if (recipients.length === 0) {
      // Not retryable by itself, and an emergency is the wrong moment to spend
      // 30 s retrying: refuse immediately with the reason the user can act on.
      // Nothing is recorded, so a Retry after adding a contact still delivers.
      return fail(res, 409, NO_CONTACTS_MESSAGE, 'no-verified-contacts');
    }

    const location = payload.location
      ? {
          latitude: Number(payload.location.latitude),
          longitude: Number(payload.location.longitude),
          accuracyMeters: Number.isFinite(Number(payload.location.accuracyMeters))
            ? Number(payload.location.accuracyMeters)
            : null,
          timestamp: payload.location.timestamp ?? null,
        }
      : null;

    dispatcher.enqueueAlert({
      alertId: envelope.alertId,
      userId: user.id,
      userName: user.name,
      recipients: routable,
      trigger: payload.trigger,
      location,
      at: now(),
    });

    // Channels that cannot be attempted at all still get an explicit job (and so
    // an explicit status) rather than being silently dropped.
    const unattemptable = dispatcher
      .resultsFor(envelope.alertId)
      .filter((r) => r.state === 'skipped').length;

    const mode = resolveMode(env);
    const results = await dispatchAndCollect(envelope.alertId);
    const report = buildReport(envelope.alertId, results);
    const evidence = Array.isArray(payload.evidence)
      ? payload.evidence
          .slice(0, MAX_EVIDENCE_PER_ALERT)
          .map((record) => sanitizeEvidenceRecord(record, { rejectContent: false }))
          .filter(Boolean)
      : [];


    store.data.alerts.push({
      id: envelope.alertId,
      userId: user.id,
      status: report.status,
      trigger: payload.trigger,
      createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : new Date(now()).toISOString(),
      location,
      deliveryMode: mode,
      payloadHashB64: opened.payloadHashB64,
      envelopeKid: envelope.kid ?? null,
      envelopeIat: envelope.iat ?? null,
      envelopeExp: envelope.exp ?? null,
      ageAtIntakeMs: opened.freshness?.ageMs ?? null,
      evidence,
      // Kept so the recorded history can be re-verified against the signature.
      envelope,
      receivedAt: new Date(now()).toISOString(),
      report,
    });
    store.save();

    // The envelope's identity is only burned once it has been accepted, so a
    // refused submission stays retryable.
    consumedDigests.consume(digest, { alertId: envelope.alertId, report }, now());
    consumedKeyNonces.consume(keyNonceId, digest, now());

    console.log(
      `[alert] ${envelope.alertId} trigger=${payload.trigger} mode=${mode} contacts=${routable.length} ` +
        `skipped=${unattemptable} confirmed=${report.status === 'delivered'} ` +
        `${resolved.retired ? '(retired key version — in-flight envelope honoured) ' : ''}` +
        `${signerMatch.retired ? '(rotated device key inside grace) ' : ''}`,
    );
    return json(res, 200, { accepted: true, duplicate: false, report });
  });

  router.add('GET', '/alerts', async (req, res) => {
    const user = requireUser(store, req, res, now);
    if (!user) return undefined;

    let limit = DEFAULT_LIMIT;
    try {
      const raw = new URL(req.url, 'http://localhost').searchParams.get('limit');
      const parsed = Number.parseInt(raw ?? '', 10);
      if (Number.isFinite(parsed)) limit = Math.min(Math.max(parsed, 1), MAX_LIMIT);
    } catch {
      // keep the default
    }

    const alerts = store.data.alerts
      .filter((a) => a.userId === user.id)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit)
      .map(summaryOf);
    return json(res, 200, { alerts });
  });

  router.add('GET', '/alerts/:id', async (req, res) => {
    const user = requireUser(store, req, res, now);
    if (!user) return undefined;
    const alert = store.data.alerts.find((a) => a.id === req.params.id && a.userId === user.id);
    if (!alert) return fail(res, 404, 'Alert not found.');
    return json(res, 200, { report: alert.report });
  });

  /**
   * Explicit deletion of the stored record (history right). Only the owner's
   * rows are touched. Pending delivery retries are cancelled; anything already
   * handed to a provider cannot be recalled and the response says so rather
   * than pretending the whole event is gone.
   */
  router.add('DELETE', '/alerts/:id', async (req, res) => {
    const user = requireUser(store, req, res, now);
    if (!user) return undefined;
    const index = store.data.alerts.findIndex((a) => a.id === req.params.id && a.userId === user.id);
    if (index === -1) return fail(res, 404, 'Alert not found.');
    const cancelledJobs = dispatcher.cancelAlert(req.params.id);
    store.data.alerts.splice(index, 1);
    store.save();
    return json(res, 200, {
      ok: true,
      deleted: true,
      cancelledRetries: cancelledJobs,
      note:
        'The server record is deleted and pending retries are cancelled. Messages already handed to a ' +
        'delivery provider cannot be recalled.',
    });
  });

  /** Delete the caller's entire alert history (same semantics, batched). */
  router.add('DELETE', '/alerts', async (req, res) => {
    const user = requireUser(store, req, res, now);
    if (!user) return undefined;
    const mine = store.data.alerts.filter((a) => a.userId === user.id);
    for (const alert of mine) dispatcher.cancelAlert(alert.id);
    store.data.alerts = store.data.alerts.filter((a) => a.userId !== user.id);
    store.save();
    return json(res, 200, {
      ok: true,
      deleted: mine.length,
      note:
        'Your server-side history is deleted and pending retries are cancelled. Messages already handed ' +
        'to a delivery provider cannot be recalled. On-device records are untouched — clear them from the app.',
    });
  });

  router.add('POST', '/alerts/:id/evidence', async (req, res) => {
    const user = requireUser(store, req, res, now);
    if (!user) return undefined;
    const alert = store.data.alerts.find((a) => a.id === req.params.id && a.userId === user.id);
    if (!alert) return fail(res, 404, 'Alert not found.');

    const body = await readJson(req);
    if (!body) return fail(res, 400, 'Malformed JSON body.');
    const records = body.records;
    if (!Array.isArray(records) || records.length === 0) {
      return fail(res, 400, 'Send at least one evidence record.');
    }
    if (records.length > MAX_EVIDENCE_RECORDS) {
      return fail(res, 400, `At most ${MAX_EVIDENCE_RECORDS} evidence records per request.`);
    }

    const clean = [];
    for (const record of records) {
      const sanitized = sanitizeEvidenceRecord(record);
      if (!sanitized) {
        return fail(
          res,
          400,
          'Evidence must be metadata only: id, kind (audio | location-snapshot | note), createdAt and a ' +
            'SHA-256 digest. Raw content is not accepted.',
        );
      }
      clean.push(sanitized);
    }

    const byId = new Map((alert.evidence ?? []).map((r) => [r.id, r]));
    for (const record of clean) byId.set(record.id, record);
    alert.evidence = Array.from(byId.values()).slice(0, MAX_EVIDENCE_PER_ALERT);
    store.save();

    return json(res, 200, { ok: true, evidence: alert.evidence });
  });

  return { consumedDigests, consumedKeyNonces, ENVELOPE_VERSION };
}
