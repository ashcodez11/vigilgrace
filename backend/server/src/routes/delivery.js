/**
 * Delivery-queue routes: status, provider receipts, and an operator-triggered retry.
 *
 * Contract (must match src/services/backend.ts in the app):
 *   GET  /delivery/status?alertId=      -> {jobs:[{channel,state,detail,attempts}]}
 *   POST /delivery/retry   {alertId}    -> {report}
 *   POST /delivery/receipt {jobId, delivered}  (operator token, never the app)
 *
 * Why receipts are a separate, token-gated endpoint: a provider's "the handset
 * got it" is the only thing that can move a job to `delivered`, and an
 * unauthenticated endpoint that sets that flag would let anyone mark an emergency
 * as delivered. The app never calls it.
 */

import { timingSafeEqual } from 'node:crypto';

import { fail, json, readJson } from '../util/http.js';
import { authenticate } from './auth.js';

const MAX_PAGE = 200;

function tokenMatches(actual, expected) {
  const a = Buffer.from(String(actual), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerDeliveryRoutes(router, ctx) {
  const { store, env, dispatcher } = ctx;
  const now = () => (ctx.now ? ctx.now() : Date.now());

  /** Public job shape: never a phone number, never message text. */
  const publicJob = (job) => ({
    jobId: job.id,
    alertId: job.alertId,
    contactId: job.contactId,
    contactName: job.contactName,
    channel: job.channel,
    state: job.state,
    attempts: job.attempts,
    detail: job.detail,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    expiresAt: job.expiresAt,
    nextAttemptAt: job.nextAttemptAt,
  });

  router.add('GET', '/delivery/status', async (req, res) => {
    const user = authenticate(store, req, now());
    if (!user) return fail(res, 401, 'Not signed in.');
    const url = new URL(req.url, 'http://localhost');
    const alertId = url.searchParams.get('alertId');
    if (!alertId) return fail(res, 400, 'alertId query parameter is required.');

    const alert = store.data.alerts.find((a) => a.id === alertId && a.userId === user.id);
    if (!alert) return fail(res, 404, 'Alert not found.');

    const jobs = dispatcher
      .listJobs()
      .filter((job) => job.alertId === alertId && job.userId === user.id)
      .slice(0, MAX_PAGE)
      .map(publicJob);
    return json(res, 200, {
      alertId,
      status: alert.status,
      deliveryMode: alert.deliveryMode,
      channels: dispatcher.configuredChannels(),
      jobs,
    });
  });

  router.add('POST', '/delivery/retry', async (req, res) => {
    const user = authenticate(store, req, now());
    if (!user) return fail(res, 401, 'Not signed in.');
    const body = await readJson(req);
    if (!body || typeof body.alertId !== 'string') {
      return fail(res, 400, 'alertId is required.');
    }
    const alert = store.data.alerts.find((a) => a.id === body.alertId && a.userId === user.id);
    if (!alert) return fail(res, 404, 'Alert not found.');

    // Only jobs that never reached a provider may be re-queued; a provider_accepted
    // job is left alone so a retry can never become a second SMS to the same person.
    dispatcher.requeue(alert.id, { at: now() });
    await dispatcher.flush({ at: now(), onlyAlertId: alert.id });
    const results = dispatcher.resultsFor(alert.id);
    const confirmed = results.some((r) => ['delivered', 'provider_accepted', 'simulated'].includes(r.state));
    alert.report = {
      alertId: alert.id,
      status: confirmed ? 'delivered' : 'failed',
      deliveryMode: alert.deliveryMode,
      results,
      updatedAt: new Date(now()).toISOString(),
    };
    alert.status = alert.report.status;
    store.save();
    return json(res, 200, { accepted: true, report: alert.report });
  });

  router.add('POST', '/delivery/receipt', async (req, res) => {
    const expected = String(env.VIGILGRACE_RECEIPT_TOKEN || '');
    if (!expected) {
      return fail(res, 503, 'No receipt token is configured, so receipts are refused.', 'not-configured');
    }
    const header = String(req.headers.authorization || '');
    const supplied = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!supplied || !tokenMatches(supplied, expected)) {
      return fail(res, 401, 'Invalid receipt credentials.');
    }

    const body = await readJson(req);
    if (!body || typeof body.jobId !== 'string') return fail(res, 400, 'jobId is required.');
    const job = dispatcher.applyReceipt({
      jobId: body.jobId,
      delivered: Boolean(body.delivered),
      detail: typeof body.detail === 'string' ? body.detail.slice(0, 300) : undefined,
      at: now(),
    });
    if (!job) return fail(res, 404, 'Unknown delivery job.');

    const alert = store.data.alerts.find((a) => a.id === job.alertId);
    if (alert) {
      const results = dispatcher.resultsFor(alert.id);
      const confirmed = results.some((r) =>
        ['delivered', 'provider_accepted', 'simulated'].includes(r.state),
      );
      alert.report = {
        ...alert.report,
        status: confirmed ? alert.report?.status ?? 'delivered' : 'failed',
        results,
        updatedAt: new Date(now()).toISOString(),
      };
      // `delivered` at the alert level still means "at least one channel was
      // confirmed by a provider receipt", never "every contact read it".
      if (job.state === 'delivered') alert.status = 'delivered';
      store.save();
    }
    // Logs carry the contact id only — never a number.
    console.log(`[receipt] job=${job.id} contact=${job.contactId} state=${job.state}`);
    return json(res, 200, { ok: true, job: publicJob(job) });
  });
}
