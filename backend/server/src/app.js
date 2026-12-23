/**
 * App assembly: routes, rate limiting, CORS, health and the top-level error boundary.
 *
 * `buildApp` is exported separately from the listener so tests can drive the
 * real request pipeline without opening a socket.
 *
 * Cross-cutting concerns live here rather than in each route, so no endpoint can
 * forget them:
 *  - rate limiting (per route class, per user when authenticated, per IP otherwise)
 *  - the delivery dispatcher + its durable queue (shared by every channel)
 *  - the queue sweep that lets a restart resume work it never finished
 */

import { sha256Hex } from './crypto/credentials.js';
import { createDeliveryDispatcher } from './delivery/dispatcher.js';
import { resolveMode } from './delivery/providers.js';
import { assessReadiness, persistenceReadiness } from './delivery/readiness.js';
import { describeMirrorConfig } from './persistence/mirror.js';
import { supabaseConfig } from './persistence/supabase.js';
import { registerAlertRoutes } from './routes/alerts.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerContactRoutes } from './routes/contacts.js';
import { registerDeliveryRoutes } from './routes/delivery.js';
import { registerGeoRoutes } from './routes/geo.js';
import { registerIncidentRoutes } from './routes/incidents.js';
import { registerSupportRoutes } from './routes/support.js';
import { createRouter, fail, json } from './util/http.js';
import {
    callerAddress,
    classifyRoute,
    createRateLimiter,
    limiterKey,
    resolveLimits,
} from './util/rate-limit.js';

export function buildApp({ store, env = process.env, now, fetchImpl, mirrorRetryDelaysMs } = {}) {
  const clock = () => (now ? now() : Date.now());
  const dispatcher = createDeliveryDispatcher({ store, env, now: clock });
  const rateLimiter = createRateLimiter({
    limits: resolveLimits(env),
    now: clock,
    // Tests and single-user dev boxes can opt out entirely; production defaults on.
    enabled: String(env.VIGILGRACE_RATE_LIMIT_DISABLED ?? '') !== '1',
  });

  const ctx = {
    store,
    env,
    now: clock,
    dispatcher,
    rateLimiter,
    trustProxy: String(env.VIGILGRACE_TRUST_PROXY ?? '') === '1',
    // Test seam: a stubbed fetch lets a test drive the real mirror code path
    // without a network. Undefined in production, so the mirror uses global
    // fetch.
    fetchImpl,
    // Test seam: the production retry schedule would make a failure test wait
    // seconds for backoff. Undefined in production, so the mirror uses its own.
    mirrorRetryDelaysMs,
  };
  const router = createRouter();

  router.add('GET', '/health', async (req, res) => {
    // Configuration state only — never a credential, never a phone number.
    return json(res, 200, {
      ok: true,
      name: 'VigilGrace Backend',
      version: '1.0.0',
      smsProvider: resolveMode(env),
      channels: dispatcher.configuredChannels(),
      envelopeVersion: 2,
      // Configuration state only: no key, no full URL with credentials. A mirror
      // that is merely *configured* is not proof it is reachable, which is why
      // reachability is reported separately by the route-level descriptor.
      persistence: {
        local: 'json-file',
        // Kept verbatim for backward compatibility with existing dashboards.
        supabaseMirror: supabaseMirrorStatus(env),
        // Provider-aware: whichever mirror (supabase | pocketbase | none) this
        // process actually selected, with a `provider` field.
        mirror: describeMirrorConfig(env),
      },
      // The live outcome of the most recent mirror attempt. Configuration is
      // not health: a configured mirror whose writes fail (a wrong id shape, an
      // unreachable project) must not read as "working".
      mirrorHealth: ctx.mirrorHealth(),
    });
  });

  /**
   * Readiness: "can this deployment actually deliver an emergency alert?"
   *
   * Deliberately a different question from /health, and a different status code.
   * A process that is up but has no SMS provider answers 503 here so no
   * monitoring system can report the emergency path as healthy while every
   * alert is being recorded as failed. `?live=1` performs read-only credential
   * checks against the provider (never a message send).
   */
  router.add('GET', '/ready', async (req, res) => {
    let live = false;
    try {
      live = new URL(req.url, 'http://localhost').searchParams.get('live') === '1';
    } catch {
      // treat as a non-live check
    }
    const verdict = await assessReadiness({
      env,
      live,
      now: clock,
      services: {
        persistence: persistenceReadiness(env),
        geo: ctx.geoReadiness ? ctx.geoReadiness() : undefined,
      },
    });
    // 503, not 200: readiness failing means the emergency path cannot deliver.
    return json(res, verdict.ready ? 200 : 503, verdict);
  });

  registerAuthRoutes(router, ctx);
  registerContactRoutes(router, ctx);
  registerAlertRoutes(router, ctx);
  registerDeliveryRoutes(router, ctx);
  const geo = registerGeoRoutes(router, ctx);
  // /ready reports map capability alongside SMS; the routes themselves own the
  // provider config, so readiness never imports a provider module directly.
  ctx.geoReadiness = geo.readiness;
  const { mirror } = registerIncidentRoutes(router, ctx);
  // Public, account-free emergency directory. It is deliberately a plain HTML
  // page with no scripts, so it works on any browser and cannot be gamed into
  // leaking anything.
  registerSupportRoutes(router);

  /**
   * Live mirror health, without the error text.
   *
   * The message itself can contain an opaque account id, so /health reports
   * only the verdict. The full (redacted) message stays in the server log and
   * in the authenticated response of the request that caused it.
   */
  ctx.mirrorHealth = () => {
    const described = mirror.describe();
    if (!described.configured) return { configured: false, state: 'not-configured' };
    if (described.pending > 0) return { configured: true, state: 'pending' };
    if (described.lastError) return { configured: true, state: 'error' };
    if (!described.lastAttemptAt) return { configured: true, state: 'unknown' };
    return { configured: true, state: 'ok' };
  };

  /**
   * Recover work the process never finished. A job left `attempted` by a crash is
   * deliberately not re-sent (the provider may already have it — that would be a
   * duplicate emergency message), but anything still `queued` with a future
   * deadline is, and expired jobs are closed out.
   */
  ctx.sweepQueue = async () => {
    dispatcher.prune({ at: clock() });
    return dispatcher.flush({ at: clock() });
  };

  return async function handle(req, res) {
    // The app is native; Expo web dev also talks to this server, so answer
    // preflights. Tokens travel in the Authorization header, never cookies.
    res.setHeader('Access-Control-Allow-Origin', env.VIGILGRACE_ALLOWED_ORIGIN || '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname.replace(/\/+$/, '') || '/';
    } catch {
      return fail(res, 400, 'Malformed request URL.');
    }

    const route = router.match(req.method, pathname);
    if (!route) return fail(res, 404, `No such endpoint: ${req.method} ${pathname}`);

    // Set before the limiter reads it: callerAddress() only honours
    // X-Forwarded-For when this request has been marked as coming from a trusted
    // proxy, and an attacker-controlled header must never decide the limit key.
    req.vigilgraceTrustProxy = ctx.trustProxy;

    // Rate limit before any crypto or provider work is paid for.
    const classification = classifyRoute(req.method, pathname);
    const owner = peekUser(store, req, clock());
    const identity = owner ? `user:${owner.id}` : callerAddress(req);
    const verdict = rateLimiter.take(limiterKey(classification, identity), clock());
    if (!verdict.ok) {
      const retrySeconds = Math.max(1, Math.ceil(verdict.retryAfterMs / 1000));
      return fail(
        res,
        429,
        'Too many requests from here — wait a moment and try again. Your emergency alerts are never dropped by this limit; retry with the same alert ID.',
        'rate-limited',
        { 'Retry-After': String(retrySeconds), 'X-RateLimit-Limit-Class': classification },
      );
    }

    try {
      req.params = route.params;
      return await route.handler(req, res, route.params);
    } catch (err) {
      // Log the failure without request bodies (they can hold codes/passwords).
      console.error(`[error] ${req.method} ${pathname}: ${err && err.message}`);
      if (res.headersSent) return undefined;
      return fail(res, 500, 'The server hit an unexpected error.');
    }
  };
}

/** Configuration-only description of the Supabase mirror. Never includes the key. */
function supabaseMirrorStatus(env) {
  const config = supabaseConfig(env);
  if (!config) return { configured: false, reason: 'no-credential' };
  let host = null;
  try {
    host = new URL(config.url).host;
  } catch {
    host = null;
  }
  return { configured: true, keyFormat: config.format, host };
}

/**
 * Rate-limit identity only. Returns the session owner or null; never emits an
 * error response — routes still do their own authoritative authentication.
 */
function peekUser(store, req, nowMs) {
  const header = String(req.headers.authorization || '');
  if (!header.toLowerCase().startsWith('bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const session = store.data.sessions.find((s) => s.tokenHash === sha256Hex(token));
  if (!session || Date.parse(session.expiresAt) <= nowMs) return null;
  return store.data.users.find((u) => u.id === session.userId) || null;
}
