/**
 * Unified delivery dispatcher: one queue, several channels, honest per-channel status.
 *
 * WHY THIS EXISTS
 * Before this module the server had exactly one delivery path — "SMS every
 * verified contact" — inline inside the alert route. That meant an SMS provider
 * being down was indistinguishable from "no contacts configured", nothing was
 * durable across a restart, a partial success could re-message the contacts who
 * had already been reached, and no other channel could exist at all.
 *
 * THE CONTRACT THIS MODULE ENFORCES
 *  1. A job is `(alertId, contactId, channel)`. That triple is its idempotency
 *     key, so retries of one emergency — from the app, from the queue, or from a
 *     second POST of the same envelope — can never enqueue a duplicate message.
 *  2. Channels are independent. A Twilio outage does not stop the webhook, and a
 *     dead push credential does not stop the SMS. Each channel gets its own
 *     status, attempt count and backoff.
 *  3. Statuses are not interchangeable, because they mean different things to a
 *     person in danger:
 *        queued             — stored, nothing sent yet
 *        attempted          — handed to a provider, no answer yet (only used for
 *                             an in-flight attempt that a crash interrupted)
 *        provider_accepted  — the provider took the message. NOT delivery.
 *        delivered          — a receipt from the provider says it reached the
 *                             handset. Only reachable through applyReceipt().
 *        failed             — nothing was sent (or every attempt errored), with a
 *                             reason the user can act on
 *        outcome_unknown    — a request was made and the provider never answered
 *                             (timeout) or answered ambiguously. The message may
 *                             have gone out, so this state is TERMINAL and is
 *                             never retried automatically; a provider receipt can
 *                             still settle it. See providers.js `sendWithTextbee`.
 *        expired            — the job outlived its freshness window and will
 *                             never be attempted; the emergency it described is
 *                             no longer current
 *        skipped            — the channel is not configured/on-capable for this
 *                             contact; explicitly reported, never silently dropped
 *  4. Nothing is ever *claimed* as delivered by this module. No provider used
 *     here returns handset confirmation synchronously.
 *
 * CHANNEL REALITY CHECK (do not read this as "calls and push work")
 *  - sms:     real delivery requires a configured provider (twilio, webhook or a
 *             TextBee Android gateway) + credentials. Without them every sms job
 *             is `failed` with the unconfigured reason. Mock sends nothing.
 *  - webhook: an operator/CAD endpoint (VIGILGRACE_ALERT_WEBHOOK_URL). Works with
 *             any HTTPS receiver, including a mock in tests.
 *  - push:    needs a push token from the contact's device *and* a push service
 *             credential (APNs/FCM/EAS). Neither exists in this repository yet, so
 *             the channel is only attempted when VIGILGRACE_PUSH_RELAY_URL is
 *             configured; otherwise it is reported `skipped`.
 *  - call:    an automatic voice call needs a telephony provider that can place
 *             calls (e.g. Twilio Calls) and is regulated differently per country.
 *             It is attempted only when VIGILGRACE_VOICE_CALL_PROVIDER=twilio and
 *             the credentials exist. The app's own `tel:` call button is a
 *             user-initiated dialler action, not a server call, and cannot be
 *             guaranteed without carrier service.
 *
 * All automated tests run against mock providers. Nothing here should ever send
 * a real message during a test.
 */

import { ENVELOPE_TTL_MS } from '../crypto/freshness.js';
import { ALERT_UNCONFIGURED_MESSAGE, alertMessage, dispatchAlertMessage, resolveMode } from './providers.js';

export const CHANNELS = Object.freeze(['sms', 'webhook', 'push', 'call']);

export const JOB_STATES = Object.freeze([
  'queued',
  'attempted',
  'provider_accepted',
  'delivered',
  'simulated',
  'failed',
  'outcome_unknown',
  'expired',
  'skipped',
]);

/**
 * States that must never be re-attempted. `simulated` is terminal because mock
 * mode already recorded the attempt — re-running it would double-count a
 * simulated delivery on retry.
 */
const TERMINAL = new Set([
  'delivered',
  'provider_accepted',
  'simulated',
  'failed',
  'outcome_unknown',
  'expired',
  'skipped',
]);

const DEFAULTS = {
  maxAttempts: 4,
  baseBackoffMs: 5_000,
  maxBackoffMs: 60_000,
  ttlMs: ENVELOPE_TTL_MS,
  batchSize: 50,
};

export function jobBackoff(attempt, baseMs = DEFAULTS.baseBackoffMs, maxMs = DEFAULTS.maxBackoffMs) {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

function envNumber(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nowIso(nowMs) {
  return new Date(nowMs).toISOString();
}

/**
 * @param {object} deps
 * @param {{data: object, save(): void}} deps.store
 * @param {Record<string,string>} [deps.env]
 * @param {() => number} [deps.now]
 * @param {object} [deps.adapters] test seam: `{ sms, webhook, push, call }`, each
 *   `async ({job, signal}) => ({ state, detail })` with state in
 *   provider_accepted | delivered | failed.
 */
export function createDeliveryDispatcher({ store, env = process.env, now = () => Date.now(), adapters = {} } = {}) {
  const maxAttempts = envNumber(env.VIGILGRACE_DELIVERY_MAX_ATTEMPTS, DEFAULTS.maxAttempts);
  const ttlMs = envNumber(env.VIGILGRACE_DELIVERY_TTL_MS, DEFAULTS.ttlMs);

  const jobs = () => {
    if (!Array.isArray(store.data.deliveryJobs)) store.data.deliveryJobs = [];
    return store.data.deliveryJobs;
  };

  const findJob = (id) => jobs().find((j) => j.id === id) || null;

  /**
   * Which channels this deployment can actually attempt right now.
   * Reported to the app so the UI can describe reality, not ambition.
   */
  function configuredChannels() {
    const smsMode = resolveMode(env);
    const out = {
      sms: smsMode === 'unknown' ? null : smsMode,
      webhook: env.VIGILGRACE_ALERT_WEBHOOK_URL ? 'webhook' : null,
      push: env.VIGILGRACE_PUSH_RELAY_URL ? 'relay' : null,
      call:
        String(env.VIGILGRACE_VOICE_CALL_PROVIDER || '').toLowerCase() === 'twilio' &&
        env.TWILIO_ACCOUNT_SID &&
        env.TWILIO_AUTH_TOKEN &&
        env.TWILIO_CALL_FROM
          ? 'twilio'
          : null,
    };
    return out;
  }

  /** Per-channel reason text for jobs that cannot be attempted at all. */
  function skipReasonFor(channel) {
    switch (channel) {
      case 'sms':
        return ALERT_UNCONFIGURED_MESSAGE;
      case 'webhook':
        return 'No alert webhook is configured on the server (VIGILGRACE_ALERT_WEBHOOK_URL), so nothing was sent there.';
      case 'push':
        return 'Push delivery is not configured: the server has no push relay and this build has no verified push token for the contact.';
      case 'call':
        return 'Automatic voice calls are not configured (needs VIGILGRACE_VOICE_CALL_PROVIDER=twilio with credentials). Use the in-app call button to dial a contact yourself.';
      default:
        return `Unknown channel ${channel}.`;
    }
  }

  async function postJson(url, token, payload, timeoutMs = 10_000) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    // A 2xx from a relay is acceptance, never handset delivery.
    return { state: 'provider_accepted', detail: 'The relay accepted the alert; handset delivery is not confirmed.' };
  }

  const builtinAdapters = {
    /** SMS reuses the audited provider module so OTP and alerts share one path. */
    sms: async ({ job }) => {
      const verdict = await dispatchAlertMessage(env, {
        to: job.to,
        text: job.text,
        meta: { alertId: job.alertId, contactId: job.contactId, trigger: job.trigger },
      });
      if (verdict.state === 'failed') {
        // 'unknown' means no provider is configured: retrying cannot help. A
        // provider that refused because nothing was queued (429, 5xx, refused
        // connection) stays retryable inside the dispatcher's attempt budget.
        return {
          state: 'failed',
          permanent: verdict.delivery === 'unknown' || Boolean(verdict.permanent),
          detail: verdict.detail,
        };
      }
      // mock must stay visibly simulated in the queue too.
      if (verdict.state === 'simulated') return { state: 'simulated', detail: verdict.detail };
      // A timed-out or unreadable provider answer is neither success nor failure.
      // Terminal, so the retry ladder cannot duplicate an emergency message.
      if (verdict.state === 'outcome_unknown') {
        return { state: 'outcome_unknown', detail: verdict.detail };
      }
      return { state: 'provider_accepted', detail: verdict.detail };
    },
    webhook: async ({ job }) => {
      const url = env.VIGILGRACE_ALERT_WEBHOOK_URL;
      if (!url) return { state: 'failed', permanent: true, detail: skipReasonFor('webhook') };
      return postJson(url, env.VIGILGRACE_ALERT_WEBHOOK_TOKEN, {
        alertId: job.alertId,
        contactId: job.contactId,
        to: job.to,
        message: job.text,
        purpose: 'emergency-alert',
        trigger: job.trigger,
      });
    },
    push: async ({ job }) => {
      const url = env.VIGILGRACE_PUSH_RELAY_URL;
      if (!url) return { state: 'failed', permanent: true, detail: skipReasonFor('push') };
      return postJson(url, env.VIGILGRACE_PUSH_RELAY_TOKEN, {
        alertId: job.alertId,
        to: job.to,
        pushToken: job.pushToken ?? null,
        title: 'VigilGrace emergency alert',
        body: job.text,
      });
    },
    call: async ({ job }) => {
      if (String(env.VIGILGRACE_VOICE_CALL_PROVIDER || '').toLowerCase() !== 'twilio') {
        return { state: 'failed', permanent: true, detail: skipReasonFor('call') };
      }
      const url = `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json`;
      const auth = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          To: job.to,
          From: env.TWILIO_CALL_FROM,
          Twiml: `<Response><Say>${job.text.slice(0, 200)}</Say></Response>`,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`Twilio call rejected (HTTP ${response.status}): ${detail}`);
      }
      const payload = await response.json().catch(() => ({}));
      return {
        state: 'provider_accepted',
        detail: `Twilio accepted the call${payload?.sid ? ` (${String(payload.sid).slice(0, 12)}…)` : ''}; connection is not confirmed.`,
      };
    },
  };

  const adapter = { ...builtinAdapters, ...adapters };

  /**
   * Queue one channel's job for one contact. Idempotent on (alertId, contactId,
   * channel): an existing job is returned untouched unless it is still `queued`,
   * in which case its deadline/message may be refreshed.
   *
   * A channel this deployment cannot attempt at all is recorded as a terminal
   * `skipped` job instead of a retryable failure: an unconfigured provider will
   * not fix itself inside the fifteen minutes an emergency is worth, and
   * spending the retry ladder on it delays the channels that can work. It is
   * still recorded, so `skipped` is a visible status rather than a silent drop,
   * and /delivery/retry or a provider reconfiguration can re-queue it.
   */
  function enqueue({ alertId, userId, contact, channel, text, trigger, at, available, reason }) {
    const nowMs = at ?? now();
    const id = `${alertId}:${contact.id}:${channel}`;
    const existing = findJob(id);
    if (existing) {
      if (existing.state === 'queued' && existing.expiresAt <= nowIso(nowMs)) {
        // refresh a still-unsent job instead of stacking a duplicate behind it
        existing.text = text;
        existing.expiresAt = nowIso(nowMs + ttlMs);
        existing.updatedAt = existing.expiresAt;
      }
      return { job: existing, created: false };
    }
    const job = {
      id,
      alertId,
      userId,
      contactId: contact.id,
      contactName: contact.name,
      channel,
      to: contact.to ?? null,
      pushToken: contact.pushToken ?? null,
      text,
      trigger,
      state: available ? 'queued' : 'skipped',
      attempts: 0,
      nextAttemptAt: available ? nowMs : null,
      createdAt: nowIso(nowMs),
      updatedAt: nowIso(nowMs),
      expiresAt: nowIso(nowMs + ttlMs),
      detail: available ? null : reason ?? skipReasonFor(channel),
      provider: null,
    };
    jobs().push(job);
    return { job, created: true };
  }

  /**
   * Fan out one alert across every channel the deployment supports.
   * `requested` defaults to all channels; channels that are not configured still
   * get an explicit skipped job so the report can say so honestly.
   */
  function enqueueAlert({ alertId, userId, userName, recipients, trigger, location, requested, at }) {
    const nowMs = at ?? now();
    const text = alertMessage({ userName, trigger, location });
    const channels = (requested && requested.length ? requested : CHANNELS).filter((c) =>
      CHANNELS.includes(c),
    );
    const configured = configuredChannels();
    const created = [];
    for (const contact of recipients) {
      for (const channel of channels) {
        const available = Boolean(configured[channel]);
        const { job, created: fresh } = enqueue({
          alertId,
          userId,
          contact: {
            id: contact.id,
            name: contact.name,
            to: contact.to,
            pushToken: contact.pushToken ?? null,
          },
          channel,
          text,
          trigger,
          at: nowMs,
          available,
          reason: available ? undefined : skipReasonFor(channel),
        });
        if (fresh) created.push(job);
      }
    }
    if (created.length > 0) store.save();
    return created;
  }

  function markTerminal(job, state, detail, nowMs, provider = null) {
    job.state = state;
    job.detail = detail ?? null;
    job.updatedAt = nowIso(nowMs);
    job.provider = provider ?? job.provider;
    // A job that reached a terminal state no longer needs to be retried, but it
    // stays in the table: that is what makes a re-POST of the same alert a
    // duplicate instead of a second SMS.
    if (state === 'delivered' || state === 'provider_accepted') job.nextAttemptAt = null;
  }

  /**
   * Attempt everything due, per channel, isolated from each other's failures.
   * Returns the jobs touched (so the alert route can answer with real results).
   */
  async function flush({ at, limit = DEFAULTS.batchSize, onlyAlertId = null } = {}) {
    const nowMs = at ?? now();
    const pending = jobs().filter(
      (job) =>
        !TERMINAL.has(job.state) &&
        (onlyAlertId ? job.alertId === onlyAlertId : true) &&
        job.nextAttemptAt <= nowMs,
    );
    const touched = [];

    for (const job of pending.slice(0, limit)) {
      if (Date.parse(job.expiresAt) <= nowMs) {
        markTerminal(
          job,
          'expired',
          'The alert left the queue after its accepted lifetime, so nothing was sent from the queue.',
          nowMs,
        );
        touched.push(job);
        continue;
      }
      // Nothing can be attempted for a contact with no routable address.
      if (!job.to && !job.pushToken) {
        markTerminal(job, 'skipped', skipReasonFor(job.channel), nowMs);
        touched.push(job);
        continue;
      }
      const run = adapter[job.channel];
      if (!run) {
        markTerminal(job, 'failed', `No delivery adapter is implemented for channel ${job.channel}.`, nowMs);
        touched.push(job);
        continue;
      }

      job.attempts += 1;
      job.state = 'attempted';
      job.updatedAt = nowIso(nowMs);

      let verdict;
      try {
        verdict = await run({ job, env, nowMs });
      } catch (err) {
        // A thrown provider error means we do not know whether the provider took
        // it. Keep it retryable only while attempts remain, and say so.
        verdict = { state: 'failed', detail: `${err.name || 'Error'}: ${err.message}` };
      }

      const state = verdict?.state ?? 'failed';
      if (
        state === 'provider_accepted' ||
        state === 'delivered' ||
        state === 'simulated' ||
        state === 'outcome_unknown'
      ) {
        // Terminal in every one of these cases. `outcome_unknown` especially:
        // a retry could duplicate a message the provider may already hold.
        markTerminal(job, state, verdict.detail, nowMs, job.channel);
      } else if (verdict?.permanent) {
        markTerminal(
          job,
          'failed',
          `${verdict.detail ?? 'This channel is not available.'} (no retry attempted; the channel itself is not usable)`,
          nowMs,
        );
      } else if (job.attempts >= maxAttempts) {
        markTerminal(
          job,
          'failed',
          `${verdict.detail ?? 'Provider rejected the message.'} (after ${job.attempts} attempts)`,
          nowMs,
        );
      } else {
        // retryable failure: back off, stay in the queue across restarts
        job.state = 'queued';
        job.detail = verdict.detail ?? null;
        job.nextAttemptAt = nowMs + jobBackoff(job.attempts);
        job.updatedAt = nowIso(nowMs);
      }
      touched.push(job);
    }

    if (touched.length > 0) store.save();
    return touched;
  }

  /**
   * Collapse the queue for one alert into the per-contact results the app shows.
   * The best state per contact wins (delivered > provider_accepted > simulated >
   * queued/attempted > skipped > failed) so one dead channel never hides a
   * channel that worked.
   */
  function resultsFor(alertId) {
    const rank = {
      delivered: 6,
      provider_accepted: 5,
      simulated: 4,
      queued: 3,
      outcome_unknown: 3,
      attempted: 2,
      skipped: 1,
      failed: 0,
      expired: 0,
    };
    const byContact = new Map();
    for (const job of jobs()) {
      if (job.alertId !== alertId) continue;
      const current = byContact.get(job.contactId);
      if (!current || (rank[job.state] ?? -1) > (rank[current.state] ?? -1)) {
        byContact.set(job.contactId, job);
      }
    }
    return Array.from(byContact.values()).map((job) => ({
      contactId: job.contactId,
      contactName: job.contactName,
      channel: job.channel,
      state: job.state,
      detail: job.detail,
    }));
  }

  /**
   * Provider receipt — the only way a job can become `delivered`, and the only
   * way an `outcome_unknown` job can be settled after the fact.
   * Unsigned receipt endpoints are a forgery vector, so the caller must have
   * authenticated it (see the /delivery/receipt route token check).
   */
  function applyReceipt({ jobId, delivered, detail, at }) {
    const nowMs = at ?? now();
    const job = findJob(jobId);
    if (!job) return null;
    if (job.state === 'expired' || job.state === 'failed') return job;
    markTerminal(
      job,
      delivered ? 'delivered' : 'failed',
      delivered
        ? detail ?? 'Provider receipt confirms the message reached the handset.'
        : detail ?? 'Provider receipt reports the message was not delivered.',
      nowMs,
    );
    store.save();
    return job;
  }

  /** Jobs that will never be needed again (finished and far past expiry). */
  function prune({ at, keepMs = 24 * 60 * 60 * 1000 } = {}) {
    const nowMs = at ?? now();
    const before = jobs().length;
    store.data.deliveryJobs = jobs().filter(
      (job) => !TERMINAL.has(job.state) || Date.parse(job.updatedAt) + keepMs > nowMs,
    );
    const removed = before - store.data.deliveryJobs.length;
    if (removed > 0) store.save();
    return removed;
  }

  /**
   * Recovery path for a queue that stopped working (bad env mid-run).
   *
   * `outcome_unknown` is excluded on purpose: the provider may already have
   * queued that message, TextBee publishes no send-side idempotency key, and a
   * retry would text a person in crisis twice. Settle it with a provider receipt
   * or leave it visibly unknown.
   */
  function requeue(alertId, { at } = {}) {
    const nowMs = at ?? now();
    const requeued = [];
    for (const job of jobs()) {
      if (job.alertId !== alertId) continue;
      if (
        job.state === 'delivered' ||
        job.state === 'provider_accepted' ||
        job.state === 'simulated' ||
        job.state === 'outcome_unknown'
      ) {
        continue;
      }
      job.state = 'queued';
      job.nextAttemptAt = nowMs;
      job.updatedAt = nowIso(nowMs);
      requeued.push(job);
    }
    if (requeued.length > 0) store.save();
    return requeued;
  }

  /**
   * Owner deleted their alert record: every job for it is removed so neither
   * flush() nor requeue() can pick it up again. Messages already handed to a
   * provider cannot be recalled — the route that calls this must say so.
   */
  function cancelAlert(alertId) {
    const before = jobs().length;
    store.data.deliveryJobs = jobs().filter((job) => job.alertId !== alertId);
    const removed = before - store.data.deliveryJobs.length;
    if (removed > 0) store.save();
    return removed;
  }

  return {
    CHANNELS,
    JOB_STATES,
    configuredChannels,
    enqueueAlert,
    flush,
    resultsFor,
    applyReceipt,
    prune,
    requeue,
    cancelAlert,
    /** Exposed for tests and the health endpoint. */
    listJobs: () => jobs().map((j) => ({ ...j })),
  };
}
