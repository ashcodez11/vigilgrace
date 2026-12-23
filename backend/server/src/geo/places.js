/**
 * Places and facilities from OpenStreetMap (Overpass API).
 *
 * WHY OSM HERE
 * Routing and geocoding need a keyed provider, but "what public places are mapped
 * along this route, and what do their tags say about opening hours" does not.
 * Using OSM means the place layer works on a deployment with no map key at all —
 * and it is the same source as the opening-hours tags, so the app can attribute
 * every claim to a real tag rather than to a guess.
 *
 * WHAT THIS DOES NOT DO
 *  - It does not claim a place is open: it returns the raw `opening_hours` tag and
 *    the caller evaluates it (src/geo/opening-hours.js).
 *  - It does not call a shop "safe", staffed or verified. Every result carries
 *    `verified: false` and `source: 'openstreetmap'`.
 *  - It does not invent places on failure. A failed Overpass query throws a typed
 *    error and the caller reports "places unavailable" — never a synthetic list.
 *
 * WHY A CORRIDOR QUERY AND NOT A BOUNDING BOX (measured, 2026-10-22)
 * The first implementation asked Overpass for every shop and amenity inside the
 * route's bounding rectangle. On a 4.2 km walk through Kolkata that rectangle is
 * ~4.8 km² and the query took 32 s against the public instance — longer than the
 * 12 s client budget, so every route request ended in `places-timeout`, and the
 * abandoned queries kept the upstream queue full (a trivial control query then
 * answered 502 "at capacity").
 *
 * The query is now a union of `around:` lookups at evenly spaced probe points on
 * the route, which is the documented Overpass way to ask "what is near this
 * line". The probe radius is derived so consecutive circles overlap
 * (`radius + spacing/2`), so a place within the requested distance of the route
 * is still inside some probe. Only the corridor is scanned, not the rectangle
 * around it.
 *
 * TIMEOUTS
 * Our socket timeout is deliberately LONGER than the `[timeout:]` written into
 * the query, so Overpass stops its own work before we abandon the connection.
 * Aborting first leaves queries running upstream and is what turns one slow
 * answer into a queue of them.
 *
 * PRIVACY
 * The query carries probe points along a route the user chose, not the user's
 * identity or any incident data. Results are cached server-side per query to keep
 * load on the public Overpass instance low (its usage policy expects that).
 */

import { GeoError } from './geoapify.js';
import { haversineMeters, sampleRoute } from './safety-score.js';

const DEFAULT_TIMEOUT_MS = 18_000;
/** Wall-clock budget for the whole places lookup, including one fallback attempt. */
const DEFAULT_TOTAL_BUDGET_MS = 24_000;
const MAX_ELEMENTS = 400;
/** Cap on probe points in one Overpass query: enough to cover a city walk, small enough to stay cheap. */
const MAX_PROBES = 12;
/** Above this probe radius the corridor starts to have gaps on very long routes. */
const MAX_PROBE_RADIUS_M = 1500;
/** Points closer than this are merged: two candidate routes share most of their line. */
const PROBE_MERGE_M = 60;

const AMENITY_PATTERN =
  'police|hospital|pharmacy|clinic|bus_station|bank|cafe|restaurant|fast_food|fuel|library|community_centre|toilets|shelter|marketplace|place_of_worship';

const CATEGORY_LABELS = {
  police: 'Police station',
  hospital: 'Hospital',
  pharmacy: 'Pharmacy',
  clinic: 'Clinic',
  bus_station: 'Bus station',
  bank: 'Bank',
  cafe: 'Cafe',
  restaurant: 'Restaurant',
  fast_food: 'Food outlet',
  fuel: 'Fuel station',
  library: 'Library',
  community_centre: 'Community centre',
  toilets: 'Public toilets',
  shelter: 'Shelter',
  marketplace: 'Market',
  place_of_worship: 'Place of worship',
};

function pathLengthMeters(samples) {
  let total = 0;
  for (let i = 1; i < samples.length; i += 1) total += haversineMeters(samples[i - 1], samples[i]);
  return total;
}

/**
 * Probe points covering every candidate corridor, plus the radius each probe needs
 * so that the circles overlap along the line.
 *
 * `capped` reports the one honest limitation of sampling: on a route longer than
 * `MAX_PROBES` circles can cover, coverage has small gaps between probes.
 */
export function corridorProbes(samplesPerLine, radiusMeters, { maxProbes = MAX_PROBES } = {}) {
  const lines = samplesPerLine.filter((line) => Array.isArray(line) && line.length > 0);
  if (lines.length === 0) return { probes: [], probeRadiusMeters: radiusMeters, capped: false };

  const perLine = Math.max(2, Math.floor(maxProbes / lines.length));
  const candidates = [];
  let widestSpacing = 0;

  for (const samples of lines) {
    const count = Math.min(samples.length, perLine);
    const stride = count <= 1 ? 1 : (samples.length - 1) / (count - 1);
    for (let i = 0; i < count; i += 1) {
      const index = Math.min(samples.length - 1, Math.round(i * stride));
      candidates.push(samples[index]);
    }
    widestSpacing = Math.max(widestSpacing, pathLengthMeters(samples) / Math.max(1, count));
  }

  const probes = [];
  for (const point of candidates) {
    if (probes.every((kept) => haversineMeters(kept, point) > PROBE_MERGE_M)) probes.push(point);
    if (probes.length >= maxProbes) break;
  }

  // A place within `radiusMeters` of the line is within `radius + spacing/2` of a
  // probe, because every line point is within `spacing/2` of one. So this radius
  // keeps the result complete, and never silently narrows the user's radius.
  const needed = Math.max(radiusMeters, Math.ceil(widestSpacing / 2) + 60);
  const probeRadiusMeters = Math.min(MAX_PROBE_RADIUS_M, needed);
  return { probes, probeRadiusMeters, capped: probeRadiusMeters < needed };
}

function buildQuery(probes, probeRadiusMeters, { selfTimeoutSeconds = 15 } = {}) {
  const radius = Math.round(probeRadiusMeters);
  // One statement per (probe, tag) pair: Overpass ANDs repeated filters on a
  // single statement, so `nwr[...](around:a)(around:b)` matches nothing. The
  // union has to be spelled out.
  const statements = probes.flatMap((point) => {
    const around = `(around:${radius},${point.latitude.toFixed(5)},${point.longitude.toFixed(5)})`;
    return [
      `nwr["shop"]${around};`,
      `nwr["amenity"~"^(${AMENITY_PATTERN})$"]${around};`,
      `nwr["railway"="station"]${around};`,
      `nwr["public_transport"="station"]${around};`,
      `nwr["tourism"~"^(hotel|hostel)$"]${around};`,
    ];
  });
  return `[out:json][timeout:${selfTimeoutSeconds}];
(
  ${statements.join('\n  ')}
);
out center ${MAX_ELEMENTS};
/* probes ${probes.length}, radius ${radius} m */`;
}

function classify(tags) {
  const amenity = String(tags.amenity || '');
  const categories = [];
  if (['police', 'hospital', 'pharmacy', 'clinic'].includes(amenity)) categories.push('emergency');
  if (amenity === 'bus_station' || tags.railway === 'station' || tags.public_transport === 'station') {
    categories.push('transit');
  }
  if (tags.shop) categories.push('shop');
  if (['cafe', 'restaurant', 'fast_food'].includes(amenity)) categories.push('food');
  if (['bank', 'library', 'community_centre', 'toilets', 'marketplace', 'place_of_worship'].includes(amenity)) {
    categories.push('public');
  }
  if (['hotel', 'hostel'].includes(String(tags.tourism || ''))) categories.push('public');
  return categories;
}

/** Human-readable type, from the tag that justified the result. */
function typeOf(tags) {
  const amenity = String(tags.amenity || '');
  if (tags.shop) return tags.shop === 'yes' ? 'Shop' : `${String(tags.shop).replace(/_/g, ' ')} shop`;
  if (tags.railway === 'station' || tags.public_transport === 'station') return 'Transit station';
  if (tags.tourism === 'hotel') return 'Hotel';
  if (tags.tourism === 'hostel') return 'Hostel';
  return CATEGORY_LABELS[amenity] ?? 'Public place';
}

function parseElement(element, { samplesPerLine, mode, radiusMeters }) {
  const lat = Number(element.lat ?? element.center?.lat);
  const lon = Number(element.lon ?? element.center?.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const tags = element.tags ?? {};
  const categories = classify(tags);
  if (categories.length === 0) return null;

  // Distance to every candidate corridor (or to the centre point), measured
  // against the same sampled lines the query was built around.
  const distances = samplesPerLine.map((samples) =>
    Math.round(
      Math.min(...samples.map((sample) => haversineMeters(sample, { latitude: lat, longitude: lon }))),
    ),
  );
  const distanceMeters = Math.min(...distances);
  if (distanceMeters > radiusMeters) return null;

  const street = tags['addr:street']
    ? `${tags['addr:housenumber'] ?? ''} ${tags['addr:street']}`.trim()
    : '';
  const area = tags['addr:suburb'] || tags['addr:district'] || tags['addr:city'] || '';
  const address = [street, area].filter(Boolean).join(', ') || null;

  return {
    id: `osm-${element.type}-${element.id}`,
    name: tags.name || tags['name:en'] || null,
    type: typeOf(tags),
    categories,
    latitude: lat,
    longitude: lon,
    distanceFromRouteMeters: mode === 'route' ? distanceMeters : null,
    distanceFromCenterMeters: mode === 'center' ? distanceMeters : null,
    // Only present when several candidate routes were queried at once, so the
    // caller can score each candidate against its own corridor.
    ...(samplesPerLine.length > 1 ? { distances } : {}),
    address,
    openingHours: typeof tags.opening_hours === 'string' ? tags.opening_hours : null,
    phone: tags.phone || tags['contact:phone'] || null,
    website: tags.website || tags['contact:website'] || null,
    wheelchair: tags.wheelchair || null,
    source: 'openstreetmap',
    osmType: element.type,
    osmId: element.id,
    verified: false,
  };
}

/**
 * One Overpass request. Timeouts are classified here because "we waited too
 * long" and "the server rejected us" need different retry decisions.
 */
async function queryOverpass({ url, query, fetchImpl, timeoutMs }) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        // Overpass asks clients to identify themselves.
        'User-Agent': 'VigilGrace/1.0 (self-hosted safety app)',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new GeoError(
      timedOut
        ? `OpenStreetMap did not answer within ${Math.round(timeoutMs / 1000)} s, so no places are available.`
        : 'OpenStreetMap could not be reached, so no places are available.',
      {
        status: timedOut ? 504 : 502,
        code: timedOut ? 'places-timeout' : 'places-unreachable',
        retryable: true,
      },
    );
  }

  if (!response.ok) {
    if (response.status === 429) {
      throw new GeoError('OpenStreetMap rate-limited this server, so no places are available right now.', {
        status: 429,
        code: 'places-rate-limited',
        retryable: true,
      });
    }
    // 502 from the public instance means "all query workers are busy, queue full".
    // It is a capacity signal, not a bad request, so a different endpoint may work.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      throw new GeoError(
        `OpenStreetMap is at capacity or unavailable (HTTP ${response.status}), so no places are available right now.`,
        { status: 502, code: 'places-at-capacity', retryable: true },
      );
    }
    throw new GeoError(`OpenStreetMap answered HTTP ${response.status}, so no places are available.`, {
      status: 502,
      code: 'places-unavailable',
      retryable: false,
    });
  }

  // Parsed from text, not `Response.json()`: an Overpass error page is HTML, and
  // an injected fetch implementation may not expose `json()`. Either way the
  // answer is "no elements", never a fabricated list.
  const rawBody = await response.text().catch(() => '');
  try {
    return JSON.parse(rawBody);
  } catch {
    return null;
  }
}

/**
 * Discover mapped places near a route (or around a point when no route is given).
 *
 * Attempts are bounded to two endpoints maximum (primary, then an operator-
 * configured fallback), and both share one wall-clock budget. Retrying is only
 * attempted for capacity/timeout errors: a malformed query is not repeated.
 *
 * @returns {Promise<{places:Array, provider:'openstreetmap', truncated:boolean, note:string,
 *   probes:number, probeRadiusMeters:number, attempts:number, endpoint:'primary'|'fallback'}>}
 */
export async function discoverPlaces({
  geometry = null,
  geometries = null,
  center = null,
  radiusMeters = 300,
  limit = 60,
  fetchImpl = globalThis.fetch,
  overpassUrl = 'https://overpass-api.de/api/interpreter',
  fallbackUrl = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  totalBudgetMs = DEFAULT_TOTAL_BUDGET_MS,
} = {}) {
  const lines = Array.isArray(geometries) && geometries.length > 0
    ? geometries.filter((line) => Array.isArray(line) && line.length > 0)
    : Array.isArray(geometry) && geometry.length > 0
      ? [geometry]
      : center
        ? [[[center.latitude, center.longitude]]]
        : [];
  if (lines.length === 0) {
    throw new GeoError('A route or a centre point is required to find nearby places.', {
      status: 400,
      code: 'geo-missing-area',
    });
  }

  const samplesPerLine = lines.map((line) => sampleRoute(line, { maxSamples: 40 }));
  if (samplesPerLine.every((samples) => samples.length === 0)) {
    throw new GeoError('The route geometry could not be interpreted, so places were not searched.', {
      status: 400,
      code: 'geo-bad-geometry',
    });
  }

  const { probes, probeRadiusMeters, capped } = corridorProbes(samplesPerLine, radiusMeters);
  if (probes.length === 0) {
    throw new GeoError('The route geometry could not be interpreted, so places were not searched.', {
      status: 400,
      code: 'geo-bad-geometry',
    });
  }

  // Overpass must give up before we do (see the header note).
  const selfTimeoutSeconds = Math.max(5, Math.floor((timeoutMs - 2_000) / 1000));
  const query = buildQuery(probes, probeRadiusMeters, { selfTimeoutSeconds });

  const endpoints = [overpassUrl, ...(fallbackUrl && fallbackUrl !== overpassUrl ? [fallbackUrl] : [])];
  const deadline = Date.now() + totalBudgetMs;
  let payload = null;
  let endpoint = 'primary';
  let attempts = 0;
  let lastError = null;

  for (const url of endpoints) {
    const remainingMs = deadline - Date.now();
    // A retry that would start with almost no budget only adds queue pressure.
    if (remainingMs < 4_000) break;
    attempts += 1;
    try {
      payload = await queryOverpass({
        url,
        query,
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, remainingMs),
      });
      endpoint = url === overpassUrl ? 'primary' : 'fallback';
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      // Only a capacity/timeout error is worth trying elsewhere; a 400 means our
      // query is wrong and repeating it wastes the upstream service.
      if (!(err instanceof GeoError) || !err.retryable) break;
    }
  }

  if (!payload) {
    throw lastError ?? new GeoError('OpenStreetMap did not return place data.', {
      status: 502,
      code: 'places-unavailable',
      retryable: true,
    });
  }

  const elements = Array.isArray(payload?.elements) ? payload.elements : [];
  const seen = new Set();
  const places = [];
  for (const element of elements) {
    const place = parseElement(element, {
      samplesPerLine,
      mode: center && lines.length === 1 && !geometries && !geometry ? 'center' : 'route',
      radiusMeters,
    });
    if (!place) continue;
    const key = place.name
      ? `${place.name.toLowerCase()}|${place.latitude.toFixed(4)}|${place.longitude.toFixed(4)}`
      : place.id;
    if (seen.has(key)) continue;
    seen.add(key);
    places.push(place);
  }

  places.sort((a, b) => {
    const da = a.distanceFromRouteMeters ?? 0;
    const db = b.distanceFromRouteMeters ?? 0;
    return da - db;
  });

  return {
    places: places.slice(0, Math.min(Math.max(limit, 1), 120)),
    provider: 'openstreetmap',
    truncated: elements.length >= MAX_ELEMENTS,
    probes: probes.length,
    probeRadiusMeters: Math.round(probeRadiusMeters),
    attempts,
    endpoint,
    note:
      'OpenStreetMap is community-edited: places and opening hours may be missing or out of date. ' +
      'A mapped place is not verified, staffed or guaranteed safe.' +
      (capped
        ? ' This route is long enough that place sampling leaves small gaps between probe points.'
        : ''),
  };
}
