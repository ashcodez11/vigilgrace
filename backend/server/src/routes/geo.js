/**
 * Map endpoints: destination search, nearby places, and route candidates with a
 * transparent safety estimate.
 *
 * Contract (mirrors src/services/geo.ts in the app):
 *   GET /geo/status                                   -> capability + honesty notes (public)
 *   GET /geo/search?q=&limit=&biasLat=&biasLon=       -> {results:[…]}
 *   GET /geo/places?lat=&lon=&radius=&at=&timeZone=   -> {places:[…], provider}
 *   GET /geo/route?from=lat,lon&to=lat,lon&mode=&at=&timeZone=&radius=
 *        -> {candidates:[…with safety…], selection, places, providers}
 *
 * DESIGN RULES
 *  - The mobile app never holds a provider key: geocoding and routing are proxied.
 *  - Coordinates are validated here, not trusted from the query string.
 *  - Every response says which provider produced it and when; a cached answer is
 *    labelled with its original timestamp so "stale" is visible, not implied.
 *  - Nothing is fabricated on failure. A provider error is a typed HTTP error the
 *    app can explain; a missing key is `geo-not-configured`.
 *  - Route alternatives are only reported when the provider actually returned
 *    distinct geometries (Geoapify has no documented "alternatives" parameter).
 *  - Responses carry no user identity, no location history and no alert data. The
 *    only persistence is an in-memory TTL cache keyed by rounded coordinates.
 */

import { GeoError, geoConfig, geoReadiness, geocode, routeCandidates } from '../geo/geoapify.js';
import {
  DEFAULT_CLOSING_SOON_MINUTES,
  evaluateOpeningHours,
  isValidTimeZone,
} from '../geo/opening-hours.js';
import { discoverPlaces } from '../geo/places.js';
import {
  ROUTE_OPTION_VERSION,
  rankRouteOptions,
  summarizeBusiness,
  summarizeEmergency,
  vehicleAccess,
} from '../geo/route-options.js';
import { chooseRoutes, SAFETY_SCORE_VERSION, scoreRoute } from '../geo/safety-score.js';
import { fail, json } from '../util/http.js';
import { authenticate } from './auth.js';

const GEO_CACHE_TTL_MS = {
  search: 24 * 60 * 60 * 1000,
  places: 10 * 60 * 1000,
  route: 5 * 60 * 1000,
};

const MAX_LIMIT = 60;

/**
 * "Closing soon" window for the open-business option.
 *
 * Configurable because it is a product judgement, not a fact: 30 minutes suits a
 * decision someone is making now, and the response echoes the value so the UI can
 * state the window instead of implying a universal rule.
 */
function closingSoonMinutes(env) {
  const raw = Number(env.GEO_CLOSING_SOON_MINUTES ?? DEFAULT_CLOSING_SOON_MINUTES);
  if (!Number.isFinite(raw) || raw < 0 || raw > 240) return DEFAULT_CLOSING_SOON_MINUTES;
  return Math.round(raw);
}

/** Strict `lat,lon` parser. Anything else is a 400, never a default position. */
export function parsePoint(raw, label) {
  const text = String(raw ?? '').trim();
  const match = /^(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/.exec(text);
  if (!match) return { ok: false, error: `${label} must be "latitude,longitude".` };
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!(latitude >= -90 && latitude <= 90)) {
    return { ok: false, error: `${label} latitude must be between -90 and 90.` };
  }
  if (!(longitude >= -180 && longitude <= 180)) {
    return { ok: false, error: `${label} longitude must be between -180 and 180.` };
  }
  return { ok: true, value: { latitude, longitude } };
}

function clampInt(raw, fallback, min, max) {
  const parsed = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function registerGeoRoutes(router, ctx) {
  const { env, store } = ctx;
  const now = () => (ctx.now ? ctx.now() : Date.now());
  const config = geoConfig(env);
  const fetchImpl = ctx.fetchImpl ?? globalThis.fetch;
  /** Per-app cache: a test or a restart never inherits another instance's answers. */
  const cache = new Map();

  /**
   * Bounded TTL cache. `ttlMs` may be a function of the result so that a degraded
   * answer (e.g. routes without place data) expires quickly: storing a failure for
   * the full five minutes would make the app's "Try again" button useless.
   * `bypass` skips the read for an explicit refresh; the fresh answer is still stored.
   */
  function cached(key, ttlMs, produce, { bypass = false } = {}) {
    const hit = cache.get(key);
    const at = now();
    if (!bypass && hit && hit.expiresAt > at) {
      return { value: hit.value, cached: true, generatedAt: hit.generatedAt };
    }
    const generatedAt = new Date(at).toISOString();
    const value = produce();
    const settle = (resolved) => {
      const ttl = typeof ttlMs === 'function' ? ttlMs(resolved) : ttlMs;
      cache.set(key, { value: resolved, expiresAt: at + ttl, generatedAt });
      // Bounded: this cache must not grow with every coordinate anyone asks for.
      if (cache.size > 500) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return { value: resolved, cached: false, generatedAt };
    };
    if (value && typeof value.then === 'function') {
      return value.then(settle);
    }
    return settle(value);
  }

  /**
   * Places circuit breaker.
   *
   * The public Overpass instance answers 502 "at capacity" for minutes at a time.
   * Without this, every route request for a new coordinate starts another 18 s
   * lookup against a service that has already refused us — slow for the user and
   * hostile to a shared volunteer-funded endpoint. After two consecutive capacity
   * failures, places are skipped for a minute and the reason is reported; routes
   * still work, the safety estimate is refused rather than guessed.
   */
  const placesBreaker = { failures: 0, openUntil: 0, lastCode: null, lastMessage: null };
  const BREAKER_FAILURE_THRESHOLD = 2;
  const BREAKER_COOLDOWN_MS = 60_000;
  const CAPACITY_CODES = new Set([
    'places-timeout',
    'places-unreachable',
    'places-at-capacity',
    'places-rate-limited',
  ]);

  function placesPausedSeconds() {
    return Math.max(0, Math.ceil((placesBreaker.openUntil - now()) / 1000));
  }

  function notePlacesSuccess() {
    placesBreaker.failures = 0;
    placesBreaker.openUntil = 0;
  }

  function notePlacesFailure(err) {
    if (!(err instanceof GeoError) || !CAPACITY_CODES.has(err.code)) return;
    placesBreaker.failures += 1;
    placesBreaker.lastCode = err.code;
    placesBreaker.lastMessage = err.message;
    if (placesBreaker.failures >= BREAKER_FAILURE_THRESHOLD) {
      placesBreaker.openUntil = now() + BREAKER_COOLDOWN_MS;
    }
  }

  /** One place lookup with the breaker, provider budget and error classification. */
  async function lookupPlaces(args) {
    const paused = placesPausedSeconds();
    if (paused > 0) {
      const err = new GeoError(
        `OpenStreetMap is paused for ${paused} s after repeated capacity failures, so no places are available yet.`,
        { status: 503, code: 'places-paused', retryable: true },
      );
      err.retryAfterSeconds = paused;
      throw err;
    }
    try {
      const result = await discoverPlaces({
        ...args,
        overpassUrl: config.overpassUrl,
        fallbackUrl: config.overpassFallbackUrl || null,
        timeoutMs: config.overpassTimeoutMs,
        totalBudgetMs: config.overpassTotalBudgetMs,
        fetchImpl,
      });
      notePlacesSuccess();
      return result;
    } catch (err) {
      notePlacesFailure(err);
      throw err;
    }
  }

  /** Error body for a place failure, including how long a retry should wait. */
  function placesErrorBody(err) {
    if (!(err instanceof GeoError)) {
      return { code: 'places-failed', message: 'Place data could not be loaded.' };
    }
    const paused = placesPausedSeconds();
    return {
      code: err.code,
      message: err.message,
      ...(err.retryable ? { retryAfterSeconds: paused > 0 ? paused : 15 } : {}),
    };
  }

  function sendGeoError(res, err) {
    if (err instanceof GeoError) {
      const headers = err.retryable ? { 'Retry-After': '15' } : {};
      if (Number.isFinite(err.retryAfterSeconds)) headers['Retry-After'] = String(err.retryAfterSeconds);
      return fail(res, err.status, err.message, err.code, headers);
    }
    console.error(`[geo] unexpected error: ${err?.name || 'Error'}: ${err?.message || err}`);
    return fail(res, 500, 'The map request failed unexpectedly.');
  }

  function requireUser(req, res) {
    const user = authenticate(store, req, now());
    if (!user) {
      fail(res, 401, 'Sign in to use map search and routing.');
      return null;
    }
    return user;
  }

  /** Capability and honesty notes. Public: it contains no key and no user data. */
  router.add('GET', '/geo/status', async (req, res) => {
    const readiness = geoReadiness(env);
    const paused = placesPausedSeconds();
    return json(res, 200, {
      ...readiness,
      places: {
        ...readiness.places,
        // Shared volunteer infrastructure goes down; the app needs to be able to
        // say "place data is paused", not present an empty list as a finding.
        state: paused > 0 ? 'paused' : placesBreaker.failures > 0 ? 'degraded' : 'ok',
        ...(paused > 0
          ? { retryAfterSeconds: paused, lastErrorCode: placesBreaker.lastCode }
          : {}),
      },
      safetyScoreVersion: SAFETY_SCORE_VERSION,
      routeOptions: {
        version: ROUTE_OPTION_VERSION,
        closingSoonMinutes: closingSoonMinutes(env),
        liveTraffic: { configured: false, provider: null },
      },
      checkedAt: new Date(now()).toISOString(),
      notes: [
        'Routing and destination search are proxied by this backend; the provider key never reaches the app.',
        'Place data and opening hours come from OpenStreetMap and may be incomplete or out of date.',
        'The "safer route" figure is an estimate from mapped data, not a safety guarantee.',
      ],
    });
  });

  router.add('GET', '/geo/search', async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return undefined;

    const url = new URL(req.url, 'http://localhost');
    const text = String(url.searchParams.get('q') ?? '').trim();
    if (text.length < 2) return fail(res, 400, 'Enter at least two characters to search.', 'geo-query-too-short');
    if (text.length > 160) return fail(res, 400, 'That search text is too long.', 'geo-query-too-long');

    let bias = null;
    if (url.searchParams.get('biasLat') !== null || url.searchParams.get('biasLon') !== null) {
      const parsed = parsePoint(
        `${url.searchParams.get('biasLat')},${url.searchParams.get('biasLon')}`,
        'bias',
      );
      if (!parsed.ok) return fail(res, 400, parsed.error, 'geo-invalid-coordinate');
      bias = parsed.value;
    }

    try {
      const result = await cached(
        `search|${text.toLowerCase()}|${clampInt(url.searchParams.get('limit'), 5, 1, 10)}|${
          bias ? `${bias.latitude.toFixed(3)},${bias.longitude.toFixed(3)}` : '-'
        }`,
        GEO_CACHE_TTL_MS.search,
        () =>
          geocode(config, {
            text,
            limit: clampInt(url.searchParams.get('limit'), 5, 1, 10),
            bias,
            fetchImpl,
          }),
      );
      return json(res, 200, {
        ...result.value,
        query: text,
        cached: result.cached,
        generatedAt: result.generatedAt,
        attribution: 'Geocoding by Geoapify; map data © OpenStreetMap contributors.',
      });
    } catch (err) {
      return sendGeoError(res, err);
    }
  });

  router.add('GET', '/geo/places', async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return undefined;

    const url = new URL(req.url, 'http://localhost');
    const point = parsePoint(`${url.searchParams.get('lat')},${url.searchParams.get('lon')}`, 'centre');
    if (!point.ok) return fail(res, 400, point.error, 'geo-invalid-coordinate');

    const radiusMeters = clampInt(url.searchParams.get('radius'), 800, 100, 3000);
    const limit = clampInt(url.searchParams.get('limit'), 40, 1, MAX_LIMIT);
    const timeZone = String(url.searchParams.get('timeZone') || config.defaultTimeZone);
    if (!isValidTimeZone(timeZone)) {
      return fail(res, 400, `Unknown time zone "${timeZone}".`, 'geo-invalid-timezone');
    }
    const atRaw = url.searchParams.get('at');
    const at = atRaw ? new Date(atRaw) : new Date(now());
    if (Number.isNaN(at.getTime())) return fail(res, 400, '`at` must be an ISO-8601 timestamp.', 'geo-invalid-time');

    try {
      const result = await cached(
        `places|${point.value.latitude.toFixed(3)},${point.value.longitude.toFixed(3)}|${radiusMeters}|${limit}`,
        GEO_CACHE_TTL_MS.places,
        () =>
          lookupPlaces({
            center: point.value,
            radiusMeters,
            limit,
          }),
      );
      const places = result.value.places.map((place) => ({
        ...place,
        opening: evaluateOpeningHours(place.openingHours, {
          at,
          timeZone,
          closingSoonMinutes: closingSoonMinutes(env),
        }),
      }));
      return json(res, 200, {
        places,
        provider: result.value.provider,
        radiusMeters,
        truncated: result.value.truncated,
        sampling: {
          probes: result.value.probes,
          probeRadiusMeters: result.value.probeRadiusMeters,
          attempts: result.value.attempts,
          endpoint: result.value.endpoint,
        },
        timeZone,
        evaluatedAt: at.toISOString(),
        cached: result.cached,
        generatedAt: result.generatedAt,
        note: result.value.note,
        attribution: 'Place data © OpenStreetMap contributors (ODbL).',
      });
    } catch (err) {
      return sendGeoError(res, err);
    }
  });

  router.add('GET', '/geo/route', async (req, res) => {
    const user = requireUser(req, res);
    if (!user) return undefined;

    const url = new URL(req.url, 'http://localhost');
    const from = parsePoint(url.searchParams.get('from'), '`from`');
    if (!from.ok) return fail(res, 400, from.error, 'geo-invalid-coordinate');
    const to = parsePoint(url.searchParams.get('to'), '`to`');
    if (!to.ok) return fail(res, 400, to.error, 'geo-invalid-coordinate');

    const mode = String(url.searchParams.get('mode') || 'walk');
    if (!['walk', 'drive'].includes(mode)) {
      return fail(
        res,
        400,
        'Supported travel modes are `walk` and `drive`. Cycling and transit are not connected to a routing data source in this deployment.',
        'geo-unsupported-mode',
      );
    }

    const timeZone = String(url.searchParams.get('timeZone') || config.defaultTimeZone);
    if (!isValidTimeZone(timeZone)) {
      return fail(res, 400, `Unknown time zone "${timeZone}".`, 'geo-invalid-timezone');
    }
    const atRaw = url.searchParams.get('at');
    const at = atRaw ? new Date(atRaw) : new Date(now());
    if (Number.isNaN(at.getTime())) return fail(res, 400, '`at` must be an ISO-8601 timestamp.', 'geo-invalid-time');

    const radiusMeters = clampInt(url.searchParams.get('radius'), 300, 100, 1500);
    const departureMinute = Math.floor(at.getTime() / 60_000);
    const key = `route|${from.value.latitude.toFixed(4)},${from.value.longitude.toFixed(4)}|${to.value.latitude.toFixed(
      4,
    )},${to.value.longitude.toFixed(4)}|${mode}|${timeZone}|${departureMinute}|${radiusMeters}`;

    const refresh = ['1', 'true'].includes(String(url.searchParams.get('refresh') ?? '').toLowerCase());

    try {
      const result = await cached(
        key,
        // A degraded answer is only reused for half a minute, so the app's retry
        // can actually reach the provider again.
        (value) => (value?.placesError ? 30_000 : GEO_CACHE_TTL_MS.route),
        async () => {
          const routed = await routeCandidates(config, {
            origin: from.value,
            destination: to.value,
            mode,
            fetchImpl,
          });

          // One Overpass request covers every candidate corridor; each place keeps
          // its distance to each line so a candidate is only scored on what is
          // actually near *it*, not near its sibling route.
          let placeResult = null;
          let placesError = null;
          try {
            placeResult = await lookupPlaces({
              geometries: routed.candidates.map((c) => c.geometry),
              radiusMeters,
              limit: 120,
            });
          } catch (err) {
            placesError = placesErrorBody(err);
          }

          const rawPlaces = placeResult?.places ?? [];
          const soonWindow = closingSoonMinutes(env);
          // The list shown to the user is evaluated at departure ("what is open
          // near this route right now/at the chosen time").
          const withHours = rawPlaces.map((place) => ({
            ...place,
            opening: evaluateOpeningHours(place.openingHours, {
              at,
              timeZone,
              closingSoonMinutes: soonWindow,
            }),
          }));

          const scored = routed.candidates.map((candidate, index) => {
            const corridor = withHours.filter(
              (place) => !place.distances || place.distances[index] <= radiusMeters,
            );
            const facilities = corridor.filter(
              (place) =>
                place.categories.includes('emergency') || place.categories.includes('transit'),
            );

            // Each candidate is judged at ITS OWN estimated arrival, not at
            // departure: a shop that closes while you are still walking there is
            // not "open when you arrive". This is a pure re-evaluation of the
            // same cached tags — no extra provider request.
            const arrival = new Date(at.getTime() + candidate.timeSeconds * 1000);
            const onArrival = corridor.map((place) => ({
              ...place,
              opening: evaluateOpeningHours(place.openingHours, {
                at: arrival,
                timeZone,
                closingSoonMinutes: soonWindow,
              }),
            }));

            return {
              ...candidate,
              arrivalAt: arrival.toISOString(),
              business: summarizeBusiness(onArrival),
              emergency: summarizeEmergency(corridor),
              vehicleAccess: vehicleAccess({ mode, liveTraffic: null }),
              safety: scoreRoute({
                route: candidate,
                facilities,
                // Safety's "open at this time" component now uses arrival-time
                // openings, consistent with the open-business option.
                places: onArrival,
                departure: arrival,
                timeZone,
                now,
              }),
            };
          });

          return {
            origin: from.value,
            destination: to.value,
            mode,
            departure: { at: at.toISOString(), timeZone },
            candidates: scored,
            selection: (() => {
              // Two independent readings of the same candidates: the existing
              // safety estimate, and the documented open-business / emergency
              // access comparison. Neither may re-label a route the other chose.
              const safetySelection = chooseRoutes({ candidates: scored, mode });
              const ranked = rankRouteOptions({
                candidates: scored,
                mode,
                closingSoonMinutes: soonWindow,
                liveTraffic: null,
              });
              return {
                ...safetySelection,
                bestOpenId: ranked.bestOpenId,
                emergencyAccessId: ranked.emergencyAccessId,
                routeOptions: ranked.options,
                routeOptionVersion: ranked.version,
                closingSoonMinutes: ranked.closingSoonMinutes,
                vehicle: ranked.vehicle,
                explanation: [...safetySelection.explanation, ...ranked.explanation],
                limitations: ranked.limitations,
              };
            })(),
            places: withHours
              .slice()
              .sort((a, b) => (a.distanceFromRouteMeters ?? 0) - (b.distanceFromRouteMeters ?? 0))
              .slice(0, MAX_LIMIT),
            routeOptions: {
              version: ROUTE_OPTION_VERSION,
              closingSoonMinutes: soonWindow,
              dataRetrievedAt: new Date(now()).toISOString(),
              liveTraffic: { configured: false, provider: null },
            },
            degraded: Boolean(placesError),
            providers: {
              routing: { provider: 'geoapify', alternativesGuaranteed: routed.alternativesGuaranteed },
              // Nothing in this deployment subscribes to a live traffic feed, so
              // the app must not imply current conditions.
              traffic: { configured: false, provider: null },
              places: placeResult
                ? {
                    provider: placeResult.provider,
                    probes: placeResult.probes,
                    probeRadiusMeters: placeResult.probeRadiusMeters,
                    attempts: placeResult.attempts,
                    endpoint: placeResult.endpoint,
                  }
                : null,
            },
            preferencesRequested: routed.requestedPreferences,
            deduplicatedRoutes: routed.deduplicated,
            preferenceErrors: routed.errors,
            placesError,
            limitations: [
              'Geoapify does not document an "alternatives" parameter: candidate routes come from separate documented preference requests and may be identical, in which case one route is shown.',
              'The safer-route figure summarises mapped OpenStreetMap data only and is not a safety guarantee.',
              `"Closing soon" means within ${soonWindow} min of that route's estimated arrival (GEO_CLOSING_SOON_MINUTES).`,
              'Reported opening hours are published tags, not a live check; open businesses are not proof that anyone is present.',
              'Live traffic and vehicle detection are not configured, so no current-condition claim is made.',
              ...(placesError
                ? [
                    'Place data was unavailable for this request, so no route is labelled safe: the estimate is refused, not guessed.',
                  ]
                : []),
            ],
            scoreVersion: SAFETY_SCORE_VERSION,
          };
        },
        { bypass: refresh },
      );

      return json(res, 200, {
        ...result.value,
        cached: result.cached,
        generatedAt: result.generatedAt,
        attribution:
          'Routing by Geoapify; place data © OpenStreetMap contributors (ODbL). Safety estimate: VigilGrace v' +
          SAFETY_SCORE_VERSION +
          '.',
      });
    } catch (err) {
      return sendGeoError(res, err);
    }
  });

  return { readiness: () => geoReadiness(env), config };
}
