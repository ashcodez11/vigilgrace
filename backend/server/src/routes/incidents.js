/**
 * Incident timeline intake.
 *
 *   POST /incidents/events            -> { accepted: string[] }
 *   GET  /incidents/:alertId/events   -> { events }
 *
 * The client writes its log locally first and mirrors it here when online, so
 * this endpoint must be safe to call with a *partial* timeline: an app killed
 * mid-countdown never sent `incident.accepted`, and that is the normal case.
 *
 * Invariants:
 *  - Idempotent on `event.id`. Replaying a batch after a timeout is a no-op, so
 *    the client can retry without inventing duplicate timeline entries.
 *  - Ownership is enforced per event: an alertId that already belongs to another
 *    user is refused outright rather than silently stored.
 *  - Events may arrive *before* the alert exists (countdown started, then the
 *    process died). Those are accepted — they are the record that nothing was
 *    delivered, which is exactly what an investigation needs.
 *  - The Supabase mirror is best-effort and never affects the response, but the
 *    response SAYS what happened to it. A mirror that failed while the API
 *    answered 200 was the reason an entire emergency history never reached
 *    the database.
 *  - The mirror decides ownership, not this store: a local `alerts`/`events`
 *    record is evidence, but the cloud row is the authority on who owns a
 *    mirrored incident. When the two disagree the request is refused rather
 *    than allowed to re-key the emergency.
 */

import { fail, json, readJson } from '../util/http.js';
import { createMirror } from '../persistence/mirror.js';
import { authenticate } from './auth.js';

/** Bounded so one request cannot write an unbounded page of history. */
const MAX_EVENTS_PER_REQUEST = 50;

/**
 * How long the response waits for the mirror before answering "pending".
 *
 * The mirror is a copy, not the system of record, so the request must never
 * wait long enough to matter. It is long enough for a normal REST round trip
 * (well under a second), so the common case reports the real outcome instead
 * of "pending"; a slow or broken mirror is reported honestly as pending and
 * finishes in the background.
 */
const DEFAULT_MIRROR_REPORT_BUDGET_MS = 3_000;

/** Read the budget from the environment so a test can prove the pending path. */
function mirrorReportBudget(env) {
  const raw = Number(env?.VIGILGRACE_MIRROR_BUDGET_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MIRROR_REPORT_BUDGET_MS;
}

/**
 * Wait for a promise, but not forever.
 * Returns 'settled' when the work finished, 'pending' when the budget expired
 * (the work then continues in the background).
 */
function settleWithin(work, budgetMs) {
  let timer = null;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve('pending'), budgetMs);
    // Do not keep the event loop alive just for the budget.
    if (typeof timer.unref === 'function') timer.unref();
  });
  const settled = work.then(
    () => 'settled',
    () => 'settled',
  );
  return Promise.race([settled, budget]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const ALLOWED_TYPES = new Set([
  'incident.created',
  'incident.countdown_started',
  'incident.cancelled',
  'incident.dispatch_attempted',
  'incident.accepted',
  'incident.failed',
  'location.captured',
  'location.unavailable',
  'channel.result',
  'dialer.opened',
  'evidence.recorded',
]);

const ALLOWED_STATUSES = new Set([
  'queued',
  'attempted',
  'provider_accepted',
  'delivered',
  'failed',
  'simulated',
  'skipped',
]);

const ALLOWED_CHANNELS = new Set(['sms', 'call', 'push', 'webhook']);

function text(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/**
 * Validate one client event.
 *
 * Returns `{ event }` or `{ error }`. Anything not understood is refused rather
 * than coerced: a timeline with invented entries is worse than a short one.
 */
function validateEvent(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'Event must be an object.' };

  const id = text(raw.id, 100);
  const alertId = text(raw.alertId, 100);
  const type = text(raw.type, 60);
  const at = text(raw.at, 40);

  if (!id) return { error: 'Event id is required.' };
  if (!alertId) return { error: 'Event alertId is required.' };
  if (!type || !ALLOWED_TYPES.has(type)) return { error: `Unknown event type: ${type ?? 'missing'}` };
  if (!at || Number.isNaN(Date.parse(at))) return { error: 'Event `at` must be an ISO timestamp.' };

  let status = null;
  if (raw.status !== undefined && raw.status !== null) {
    status = text(raw.status, 40);
    if (!status || !ALLOWED_STATUSES.has(status)) {
      return { error: `Unknown channel status: ${status ?? 'missing'}` };
    }
  }

  let channel = null;
  if (raw.channel !== undefined && raw.channel !== null) {
    channel = text(raw.channel, 20);
    if (!channel || !ALLOWED_CHANNELS.has(channel)) {
      return { error: `Unknown channel: ${channel ?? 'missing'}` };
    }
  }

  // A status claim without a channel is meaningless; keep the log unambiguous.
  if ((status || channel) && !(status && channel)) {
    return { error: '`channel` and `status` must be supplied together.' };
  }

  // `delivered` is the one claim that needs proof. Without a provider reference
  // the honest ceiling is `provider_accepted`.
  let effectiveStatus = status;
  const providerRef = text(raw.providerRef, 200);
  if (status === 'delivered' && !providerRef) effectiveStatus = 'provider_accepted';

  let meta = null;
  if (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) {
    meta = {};
    for (const [key, value] of Object.entries(raw.meta).slice(0, 12)) {
      if (typeof key !== 'string' || key.length > 40) continue;
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      ) {
        meta[key] = typeof value === 'string' ? value.slice(0, 200) : value;
      }
    }
  }

  return {
    event: {
      id,
      alertId,
      type,
      at: new Date(at).toISOString(),
      channel,
      status: effectiveStatus,
      contactId: text(raw.contactId, 100),
      providerRef,
      detail: text(raw.detail, 300),
      meta,
    },
  };
}

export function registerIncidentRoutes(router, ctx) {
  const { store, env } = ctx;
  const now = () => (ctx.now ? ctx.now() : Date.now());
  const reportBudgetMs = mirrorReportBudget(env);
  const mirror = createMirror({
    env,
    // Test seam: a test can hand the whole app a stubbed fetch and drive the
    // real mirror code path without a network.
    fetchImpl: ctx.fetchImpl,
    // Test seam for the retry schedule; production uses the adapter's default.
    retryDelaysMs: ctx.mirrorRetryDelaysMs,
    onError: (message) => console.warn(`[mirror] unavailable: ${message}`),
  });

  const events = () => {
    if (!Array.isArray(store.data.incidentEvents)) store.data.incidentEvents = [];
    return store.data.incidentEvents;
  };

  const requireUser = (req, res) => {
    const user = authenticate(store, req, now());
    if (!user) {
      fail(res, 401, 'Not signed in.');
      return null;
    }
    return user;
  };

  router.add('POST', '/incidents/events', async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return undefined;

    const body = await readJson(req);
    if (!body) return fail(res, 400, 'Malformed JSON body.');
    const incoming = body.events;
    if (!Array.isArray(incoming)) return fail(res, 400, '`events` must be an array.');
    if (incoming.length > MAX_EVENTS_PER_REQUEST) {
      return fail(res, 413, `At most ${MAX_EVENTS_PER_REQUEST} events per request.`);
    }

    const accepted = [];
    const rejected = [];

    for (const raw of incoming) {
      const result = validateEvent(raw);
      if (result.error) {
        rejected.push({ id: raw && raw.id ? String(raw.id) : null, error: result.error });
        continue;
      }
      const event = result.event;

      // Someone else's alert: refuse rather than leak or overwrite.
      //
      // Ownership is evidenced two ways, because a timeline can legitimately
      // exist before its alert row does (the app was killed mid-countdown):
      //   1. the alert itself, when it has been accepted by the backend;
      //   2. any timeline entry already stored for that alertId — this is the
      //      case that was open: with no `alerts` row, the check above found no
      //      owner and accepted an event aimed at another account's incident,
      //      which then mirrored into that incident's timeline.
      const alert = store.data.alerts.find((a) => a.id === event.alertId);
      const priorEvent = events().find((e) => e.alertId === event.alertId);
      const ownerUserId = alert ? alert.userId : priorEvent ? priorEvent.userId : null;
      if (ownerUserId && ownerUserId !== user.id) {
        rejected.push({ id: event.id, error: 'This incident belongs to another account.' });
        continue;
      }

      const existing = events().find((e) => e.id === event.id);
      if (existing) {
        // Idempotent replay: acknowledge without duplicating.
        accepted.push(event.id);
        continue;
      }

      events().push({ ...event, userId: user.id, receivedAt: new Date(now()).toISOString() });
      accepted.push(event.id);
    }

    if (accepted.length > 0) {
      store.save();

      // Best-effort mirror. A Supabase outage must not fail the request: the
      // local store already holds the authoritative copy.
      const rows = events().filter((e) => accepted.includes(e.id));
      /**
       * What happened to the copy. Three distinct failures are tracked because
       * the client must react differently to each:
       *   ownershipConflict — retrying cannot help, and nothing may be re-owned
       *   unknown           — no answer arrived, so the copy may yet land; repair
       *                       through an idempotent replay, never call it failed
       *   failed            — a definitive refusal from the mirror
       */
      const outcome = { ok: true, error: null, ownershipConflict: false, unknown: false };
      const note = (result) => {
        if (result.ownershipConflict) outcome.ownershipConflict = true;
        if (result.ok || !outcome.ok) return;
        outcome.ok = false;
        outcome.error = result.error;
        outcome.unknown = Boolean(result.unknown) && !outcome.ownershipConflict;
      };
      const work = (async () => {
        // The mirror's incident_events.incident_id is a foreign key, and a
        // timeline can legitimately arrive before the alert exists (the app was
        // killed mid-countdown). Create the parent row first so the FK holds.
        const parents = new Map();
        for (const row of rows) {
          if (parents.has(row.alertId)) continue;
          const alert = store.data.alerts.find((a) => a.id === row.alertId);
          parents.set(row.alertId, {
            id: row.alertId,
            user_id: user.id,
            trigger: row.meta && typeof row.meta.trigger === 'string' ? row.meta.trigger : 'manual',
            status: alert ? alert.status : 'created',
            delivery_mode: alert ? alert.deliveryMode ?? null : null,
            created_at: row.at,
            updated_at: new Date(now()).toISOString(),
          });
        }
        for (const parent of parents.values()) {
          note(await mirror.upsertIncident(parent));
        }
        const inserted = await mirror.insertEvents(
          rows.map((e) => ({
            id: e.id,
            incident_id: e.alertId,
            user_id: user.id,
            type: e.type,
            occurred_at: e.at,
            channel: e.channel,
            status: e.status,
            contact_id: e.contactId,
            provider_ref: e.providerRef,
            detail: e.detail,
            meta: e.meta,
          })),
        );
        note(inserted);
      })();

      // Answer with what actually happened to the copy, not with a guess.
      const settled = await settleWithin(work, reportBudgetMs);
      const described = mirror.describe();
      const state = !described.configured
        ? 'not-configured'
        : settled === 'pending'
          ? 'pending'
          : outcome.ownershipConflict
            ? 'rejected'
            : outcome.ok
              ? 'synced'
              : outcome.unknown
                ? 'outcome-unknown'
                : 'failed';

      return json(res, accepted.length > 0 ? 200 : 400, {
        accepted,
        rejected,
        mirror: {
          configured: described.configured,
          keyFormat: described.keyFormat,
          host: described.host,
          keyFingerprint: described.keyFingerprint,
          /**
           * 'synced' | 'failed' | 'pending' | 'not-configured' |
           * 'rejected' | 'outcome-unknown'.
           */
          state,
          /**
           * Why the copy did not land, when that is known. Redacted: never a
           * credential, and never incident content. Null when the outcome is
           * simply unknown, because a timeout is not a failure.
           */
          error: state === 'failed' || state === 'rejected' ? outcome.error : null,
          /** True when retrying the same ids could still succeed. */
          retriable: state === 'failed' || state === 'pending' || state === 'outcome-unknown',
          /** Writes still in flight. */
          pending: described.pending,
          lastAttemptAt: described.lastAttemptAt,
        },
      });
    }

    const idle = mirror.describe();
    return json(res, accepted.length > 0 ? 200 : 400, {
      accepted,
      rejected,
      mirror: {
        configured: idle.configured,
        keyFormat: idle.keyFormat,
        host: idle.host,
        keyFingerprint: idle.keyFingerprint,
        // Nothing was accepted, so there was nothing to copy.
        state: idle.configured ? 'nothing-to-mirror' : 'not-configured',
        error: null,
        retriable: false,
        pending: idle.pending,
        lastAttemptAt: idle.lastAttemptAt,
      },
    });
  });

  router.add('GET', '/incidents/:alertId/events', async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return undefined;

    const alertId = String(req.params.alertId || '');
    const alert = store.data.alerts.find((a) => a.id === alertId);
    if (alert && alert.userId !== user.id) {
      return fail(res, 404, 'Incident not found.');
    }

    const stored = events()
      .filter((e) => e.alertId === alertId && e.userId === user.id)
      .sort((a, b) => a.at.localeCompare(b.at));

    return json(res, 200, { alertId, events: stored });
  });

  // The mirror is shared, so /health can report what it last did.
  return { mirror };
}
