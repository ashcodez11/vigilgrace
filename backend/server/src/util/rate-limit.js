/**
 * Fixed-window rate limiting for the backend's HTTP surface.
 *
 * WHY: every endpoint here is reachable by an unauthenticated caller up to the
 * point they have a token. `/auth/login` accepts a password guess and tells the
 * caller yes/no; `/auth/register` burns scrypt work; `POST /alerts` makes the
 * server send SMS to real numbers through a metered provider. Without a limit,
 * those are a credential-stuffing target, a CPU DoS, and a way to spend an
 * operator's SMS credit from someone else's account.
 *
 * DESIGN
 * Fixed-window counters, in memory, keyed per route class and caller identity.
 * Deliberately simple and dependency-free, like the rest of this server.
 *   - the window resets when it lapses (no decay bookkeeping);
 *   - the map is size-capped, so a spoofed spread of keys cannot grow memory
 *     without bound; when full, the oldest-inserted key is evicted;
 *   - limits are per *route class*, so hitting /health cannot starve /alerts.
 *
 * IDENTITY
 * Authenticated routes are limited per user id (a phone changing networks stays
 * unaffected). Unauthenticated routes are limited by connection IP, which is a
 * weak signal behind a proxy — noted honestly: deploy behind a proxy that sets a
 * trusted `X-Forwarded-For` and configure VIGILGRACE_TRUST_PROXY=1, otherwise a
 * front-end's IP would make every client share one bucket.
 *
 * NOT A SUBSTITUTE for provider-side limits: an operator's Twilio geolocation
 * and perimeter limits still apply, and 429s here never release a message that
 * was already handed to a provider.
 */

const MAX_TRACKED_KEYS = 20_000;

/** Defaults, all overridable per route through env (see resolveLimits). */
export const DEFAULT_LIMITS = Object.freeze({
  // Unauthenticated credential endpoint: a password guess per window.
  authCredential: { limit: 20, windowMs: 5 * 60 * 1000 },
  // Account creation: scrypt is deliberately expensive, so keep this low.
  authRegister: { limit: 10, windowMs: 60 * 60 * 1000 },
  // Device key publication.
  authKeys: { limit: 30, windowMs: 60 * 1000 },
  // OTP dispatch. Each hit spends a real SMS from the operator's credit and
  // messages a third party who did not ask for it, so this is the tightest class.
  otpSend: { limit: 5, windowMs: 10 * 60 * 1000 },
  // Alert intake. Retries of one emergency reuse an alertId, and the app's own
  // ladder tops out at 6 attempts, so this cannot throttle a real SOS.
  alerts: { limit: 30, windowMs: 60 * 1000 },
  // Evidence metadata attach.
  evidence: { limit: 60, windowMs: 60 * 1000 },
  // Contact CRUD + verification code checks (the OTP itself has its own expiry).
  contacts: { limit: 60, windowMs: 60 * 1000 },
  // Queue status / operator retry. Kept generous: a stuck queue is exactly when
  // someone needs to poke it, and throttling that hides the problem.
  delivery: { limit: 120, windowMs: 60 * 1000 },
  // Route calculation: each miss costs a metered provider request and an Overpass
  // query, so it is limited per user. Cached answers still count — a user idly
  // scrubbing a time selector must not become a provider-cost amplifier.
  geoRoute: { limit: 30, windowMs: 60 * 1000 },
  // Destination search / nearby places.
  geo: { limit: 90, windowMs: 60 * 1000 },
  // Anything else (health, server keys, reads).
  general: { limit: 300, windowMs: 60 * 1000 },
});

/**
 * Map a matched route to a limit class. Order matters: the first match wins.
 * Only paths that actually exist are listed (see the `router.add` calls in
 * src/routes), so a typo here degrades to `general` rather than silently
 * disabling a limit.
 */
export function classifyRoute(method, pathname) {
  if (method === 'POST' && pathname === '/auth/login') return 'authCredential';
  if (method === 'POST' && pathname === '/auth/register') return 'authRegister';
  if (method === 'POST' && pathname === '/auth/keys') return 'authKeys';
  if (method === 'POST' && /\/send-verify$/.test(pathname)) return 'otpSend';
  if (method === 'POST' && pathname === '/alerts') return 'alerts';
  if (method === 'POST' && pathname.endsWith('/evidence')) return 'evidence';
  if (pathname === '/delivery/status' || pathname.startsWith('/delivery/')) return 'delivery';
  if (pathname === '/geo/route') return 'geoRoute';
  if (pathname.startsWith('/geo/')) return 'geo';
  if (pathname === '/contacts' || pathname.startsWith('/contacts/')) return 'contacts';
  return 'general';
}

function envNumber(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Env overrides per class, e.g. VIGILGRACE_RATE_LIMIT_ALERTS=10. */
export function resolveLimits(env = process.env, defaults = DEFAULT_LIMITS) {
  const out = {};
  for (const [name, cfg] of Object.entries(defaults)) {
    const key = `VIGILGRACE_RATE_LIMIT_${name.toUpperCase()}`;
    const windowKey = `${key}_WINDOW_MS`;
    out[name] = {
      limit: envNumber(env[key], cfg.limit),
      windowMs: envNumber(env[windowKey], cfg.windowMs),
    };
  }
  return out;
}

/** Best-effort caller identity for unauthenticated routes. */
export function callerAddress(req) {
  const socket = req.socket || {};
  if (String(req.headers['x-forwarded-for'] || '') && req.vigilgraceTrustProxy) {
    const first = String(req.headers['x-forwarded-for']).split(',')[0].trim();
    if (first) return `ip:${first}`;
  }
  return `ip:${socket.remoteAddress || 'unknown'}`;
}

/**
 * @returns {{ take(key: string): {ok:boolean, retryAfterMs:number, remaining:number},
 *            reset(): void, size(): number }}
 */
export function createRateLimiter({
  limits = DEFAULT_LIMITS,
  now = () => Date.now(),
  enabled = true,
} = {}) {
  const buckets = new Map();

  function windowFor(name) {
    const cfg = limits[name] || limits.general || DEFAULT_LIMITS.general;
    return cfg;
  }

  function take(key, nowMs = now()) {
    if (!enabled) return { ok: true, retryAfterMs: 0, remaining: Number.POSITIVE_INFINITY };
    const separator = key.indexOf('|');
    const name = separator === -1 ? 'general' : key.slice(0, separator);
    const { limit, windowMs } = windowFor(name);

    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      if (buckets.size >= MAX_TRACKED_KEYS) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
      bucket = { count: 0, resetAt: nowMs + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > limit) {
      return { ok: false, retryAfterMs: Math.max(0, bucket.resetAt - nowMs), remaining: 0 };
    }
    return { ok: true, retryAfterMs: 0, remaining: limit - bucket.count };
  }

  return {
    take,
    reset() {
      buckets.clear();
    },
    size() {
      return buckets.size;
    },
  };
}

/** Compose the limiter key for a request once its route class is known. */
export function limiterKey(classification, identity) {
  return `${classification}|${identity}`;
}
