/**
 * Geoapify adapters (geocoding + routing), called only from the server.
 *
 * WHY A PROXY AND NOT A DIRECT APP CALL
 * The API key is a metered secret. In the app bundle it would be public and
 * extractable, and one leaked key is somebody else's entire quota. So the phone
 * calls this backend, the backend adds the key, validates coordinates, caches and
 * rate-limits — and never returns the key to the client.
 *
 * CONTRACTS (verified against Geoapify's published docs/OpenAPI, 2026-10-22)
 *  - Geocoding:     GET {base}/v1/geocode/search?text=…&format=geojson
 *  - Autocomplete:  GET {base}/v1/geocode/autocomplete?text=…&format=geojson
 *  - Routing:       GET {base}/v1/routing?waypoints=lat,lon|lat,lon&mode=walk|drive&type=balanced|short
 *                   Response is a GeoJSON FeatureCollection; each feature's
 *                   geometry is a MultiLineString of [lon, lat] pairs, and
 *                   properties carry distance (m), time (s) and legs[].
 *  - Auth: the `x-api-key` header. The key is deliberately NOT a query
 *    parameter, so it cannot end up in a URL that gets logged by a proxy.
 *
 * ALTERNATIVES ARE NOT A PROVIDER FEATURE
 * Geoapify's published routing contract has no `alternatives` parameter, so this
 * module never sends one. Candidate routes come from separate documented
 * requests with different `type` preferences (`balanced`, `short`, and
 * `less_maneuvers` where the docs allow it), and are only offered when their
 * geometry genuinely differs. If the provider returns the same line twice, the
 * app is told there is one route — no synthetic alternatives.
 *
 * WHAT IS NEVER FAKED
 *  - No key: `geo-not-configured` (503), not an empty result set.
 *  - Provider error: a typed error with the provider's status, not a cached lie.
 *  - Quota exceeded: 429 with `geo-quota-exceeded`, so the UI can say so.
 */

export class GeoError extends Error {
  constructor(message, { status = 502, code = 'geo-provider-unavailable', retryable = false } = {}) {
    super(message);
    this.name = 'GeoError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

export function geoConfig(env = process.env) {
  const key = String(env.GEOAPIFY_API_KEY || '').trim();
  return {
    key,
    configured: Boolean(key),
    baseUrl: String(env.GEOAPIFY_BASE_URL || 'https://api.geoapify.com').replace(/\/+$/, ''),
    overpassUrl: String(env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter'),
    // Optional second endpoint, tried once when the primary is at capacity or
    // times out. Empty by default: sending a user's route to another host is an
    // operator decision, not a silent one.
    overpassFallbackUrl: String(env.OVERPASS_FALLBACK_URL || '').trim(),
    overpassTimeoutMs: Number.parseInt(String(env.OVERPASS_TIMEOUT_MS ?? ''), 10) || 18_000,
    // Wall-clock budget for the whole lookup, including the fallback attempt.
    overpassTotalBudgetMs:
      Number.parseInt(String(env.OVERPASS_TOTAL_BUDGET_MS ?? ''), 10) || 24_000,
    defaultTimeZone: String(env.VIGILGRACE_DEFAULT_TIMEZONE || 'Asia/Kolkata'),
    timeoutMs: Number.parseInt(String(env.GEOAPIFY_TIMEOUT_MS ?? ''), 10) || DEFAULT_TIMEOUT_MS,
  };
}

/** Honest, secret-free description of what this deployment can do. */
export function geoReadiness(env = process.env) {
  const config = geoConfig(env);
  return {
    geocoding: {
      configured: config.configured,
      provider: config.configured ? 'geoapify' : null,
      detail: config.configured
        ? 'Destination search is proxied through this backend with a server-side key.'
        : 'No GEOAPIFY_API_KEY is configured, so destination search is unavailable. Set it on the server.',
    },
    routing: {
      configured: config.configured,
      provider: config.configured ? 'geoapify' : null,
      modes: config.configured ? ['walk', 'drive'] : [],
      detail: config.configured
        ? 'Walk and drive routes are requested from Geoapify with documented preferences; alternatives are not guaranteed by the provider.'
        : 'No GEOAPIFY_API_KEY is configured, so no route can be calculated. Set it on the server.',
    },
    places: {
      configured: true,
      provider: 'openstreetmap',
      // A public Overpass instance is a shared, often saturated service. Saying so
      // here lets the app explain a degraded estimate before the user asks.
      endpoint: config.overpassUrl,
      fallbackConfigured: Boolean(config.overpassFallbackUrl),
      timeoutMs: config.overpassTimeoutMs,
      detail:
        'Places and emergency facilities come from OpenStreetMap (Overpass), which needs no key. Coverage and ' +
        'opening hours depend on community mapping and may be missing or stale; the public Overpass instance ' +
        'can also be at capacity, in which case the estimate is refused rather than guessed.',
    },
    defaultTimeZone: config.defaultTimeZone,
  };
}

function requireKey(config) {
  if (!config.configured) {
    throw new GeoError(
      'Map services are not configured on the server (GEOAPIFY_API_KEY is missing), so this request was not sent.',
      { status: 503, code: 'geo-not-configured' },
    );
  }
}

async function getJson({ config, path, params, fetchImpl = globalThis.fetch, timeoutMs = config.timeoutMs }) {
  requireKey(config);
  const url = new URL(`${config.baseUrl}${path}`);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(name, String(value));
  }

  let response;
  try {
    response = await fetchImpl(url.toString(), {
      headers: { 'x-api-key': config.key, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new GeoError(
      timedOut
        ? `The map service did not answer within ${Math.round(timeoutMs / 1000)} s.`
        : 'The map service could not be reached.',
      { status: timedOut ? 504 : 502, code: timedOut ? 'geo-provider-timeout' : 'geo-provider-unreachable', retryable: true },
    );
  }

  const text = await response.text().catch(() => '');
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new GeoError(
        'The map provider rejected the server API key. Check GEOAPIFY_API_KEY on the backend.',
        { status: 503, code: 'geo-invalid-key' },
      );
    }
    if (response.status === 429) {
      throw new GeoError(
        'The map provider quota was reached, so no fresh result is available. Try again later.',
        { status: 429, code: 'geo-quota-exceeded', retryable: true },
      );
    }
    if (response.status === 400) {
      throw new GeoError(
        'The map provider rejected the request parameters.',
        { status: 400, code: 'geo-bad-request' },
      );
    }
    throw new GeoError(
      `The map provider is unavailable (HTTP ${response.status}).`,
      { status: 502, code: 'geo-provider-unavailable', retryable: response.status >= 500 },
    );
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new GeoError('The map provider returned a response that could not be read.', {
      status: 502,
      code: 'geo-bad-response',
    });
  }
}

/** Normalise a GeoJSON feature into the shape the app uses. */
function featureToPlace(feature) {
  const props = feature?.properties ?? {};
  const coords = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates : null;
  const latitude = Number(props.lat ?? (coords ? coords[1] : NaN));
  const longitude = Number(props.lon ?? (coords ? coords[0] : NaN));
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return {
    id: props.place_id ?? `${latitude.toFixed(5)},${longitude.toFixed(5)}`,
    name: props.name || props.address_line1 || props.formatted || 'Unnamed place',
    formatted: props.formatted ?? null,
    latitude,
    longitude,
    resultType: props.result_type ?? null,
    city: props.city ?? null,
    countryCode: props.country_code ?? null,
    categories: Array.isArray(props.categories) ? props.categories : [],
  };
}

/** Forward geocoding for destination search. */
export async function geocode(config, { text, limit = 5, bias = null, lang = null, fetchImpl } = {}) {
  const query = String(text ?? '').trim();
  if (query.length < 2) {
    throw new GeoError('Enter at least two characters to search.', { status: 400, code: 'geo-query-too-short' });
  }
  const payload = await getJson({
    config,
    path: '/v1/geocode/search',
    params: {
      text: query,
      format: 'geojson',
      limit: Math.min(Math.max(limit, 1), 10),
      ...(bias ? { bias: `proximity:${bias.longitude},${bias.latitude}` } : {}),
      ...(lang ? { lang } : {}),
    },
    fetchImpl,
  });
  const results = (payload?.features ?? []).map(featureToPlace).filter(Boolean);
  return { results, provider: 'geoapify' };
}

/** One routing request with one documented preference. */
export async function routeOnce(config, { origin, destination, mode = 'walk', type = 'balanced', fetchImpl } = {}) {
  const payload = await getJson({
    config,
    path: '/v1/routing',
    params: {
      waypoints: `${origin.latitude},${origin.longitude}|${destination.latitude},${destination.longitude}`,
      mode,
      type,
      format: 'geojson',
      units: 'metric',
    },
    fetchImpl,
  });

  const feature = Array.isArray(payload?.features) ? payload.features[0] : null;
  if (!feature) return null;
  const props = feature.properties ?? {};
  const geometry = normalizeGeometry(feature.geometry);
  if (geometry.length < 2) return null;

  const distanceMeters = Number(props.distance);
  const timeSeconds = Number(props.time);
  if (!Number.isFinite(distanceMeters) || !Number.isFinite(timeSeconds)) return null;

  return {
    id: `${mode}-${type}`,
    providerType: type,
    mode,
    distanceMeters: Math.round(distanceMeters),
    timeSeconds: Math.round(timeSeconds),
    geometry,
    legs: Array.isArray(props.legs) ? props.legs.length : 0,
  };
}

/**
 * GeoJSON MultiLineString ([lon, lat]) → [[lat, lon], …].
 * A long drive can hold thousands of points; the app only needs enough to draw
 * the line and sample it, so the result is capped.
 */
export function normalizeGeometry(geometry, maxPoints = 600) {
  const coords = Array.isArray(geometry?.coordinates) ? geometry.coordinates : [];
  const line = geometry?.type === 'MultiLineString' ? coords.flat() : coords;
  const points = line
    .map((pair) => (Array.isArray(pair) ? [Number(pair[1]), Number(pair[0])] : null))
    .filter((pair) => pair && Number.isFinite(pair[0]) && Number.isFinite(pair[1]));
  if (points.length <= maxPoints) return points;
  const stride = Math.ceil(points.length / maxPoints);
  const thinned = points.filter((_, index) => index % stride === 0);
  if (thinned[thinned.length - 1] !== points[points.length - 1]) thinned.push(points[points.length - 1]);
  return thinned;
}

/** A stable signature for "is this the same line the other request returned". */
export function geometrySignature(geometry) {
  if (!Array.isArray(geometry) || geometry.length === 0) return '';
  const first = geometry[0];
  const last = geometry[geometry.length - 1];
  return [
    geometry.length,
    first.map((n) => Number(n).toFixed(4)).join(','),
    last.map((n) => Number(n).toFixed(4)).join(','),
  ].join(':');
}

/**
 * Candidate routes from separate documented preference requests.
 *
 * `less_maneuvers` is only documented for motorized modes, so it is requested for
 * driving alone. Duplicates are dropped, and the caller is told whether the
 * provider actually produced more than one distinct line.
 */
export async function routeCandidates(config, { origin, destination, mode = 'walk', fetchImpl } = {}) {
  const types = mode === 'drive' ? ['balanced', 'short', 'less_maneuvers'] : ['balanced', 'short'];
  const results = [];
  const errors = [];
  let deduplicated = 0;

  for (const type of types) {
    try {
      const route = await routeOnce(config, { origin, destination, mode, type, fetchImpl });
      if (!route) continue;
      const signature = geometrySignature(route.geometry);
      if (results.some((r) => geometrySignature(r.geometry) === signature)) {
        deduplicated += 1;
        continue;
      }
      results.push(route);
    } catch (err) {
      // A single preference failing must not discard the routes that worked.
      if (results.length === 0 && errors.length === 0 && types.indexOf(type) === types.length - 1) throw err;
      errors.push({ type, code: err.code ?? 'geo-provider-unavailable', message: err.message });
    }
  }

  if (results.length === 0) {
    const first = errors[0];
    throw new GeoError(
      first?.message ?? 'The map provider did not return a route between those points.',
      { status: first?.code === 'geo-quota-exceeded' ? 429 : 502, code: first?.code ?? 'geo-no-route', retryable: true },
    );
  }

  return {
    candidates: results,
    deduplicated,
    requestedPreferences: types,
    errors,
    alternativesGuaranteed: false,
  };
}
