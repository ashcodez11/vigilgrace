/**
 * Deterministic three-route fixture for the route-ranking feature.
 *
 * Three genuinely different driving corridors, ~1.1 km apart, so the place sets
 * only overlap where intended:
 *   drive-short          (780 s)  → fastest; 1 open place, 1 pharmacy
 *   drive-less_maneuvers (840 s)  → 3 open places (1 closing soon), no emergency facility
 *   drive-balanced       (900 s)  → 3 mapped emergency facilities, 1 open place
 *
 * The provider stub is the only thing mocked: the route handler, opening-hours
 * evaluation, scoring and ranking are the real implementation. Used by
 * `test/route-ranking.test.js` and by the local fixture server the browser
 * verification drives.
 *
 * FIXTURE DATA IS NOT A REAL-WORLD CLAIM. It proves the ranking logic and the
 * rendering path; it says nothing about any actual street.
 */

export const RANKING_ORIGIN = { latitude: 12.9716, longitude: 77.5946 };
export const RANKING_DESTINATION = { latitude: 12.9816, longitude: 77.6046 };
/** Friday 2026-10-24 12:00 IST. */
export const RANKING_DEPARTURE = '2026-10-24T06:30:00Z';
export const RANKING_TIME_ZONE = 'Asia/Kolkata';

export const EXPECTED = Object.freeze({
  fastestId: 'drive-short',
  bestOpenId: 'drive-less_maneuvers',
  emergencyAccessId: 'drive-balanced',
  // A: 24/7 cafe + 24/7 pharmacy. B: bakery, cafe closing soon, chemist.
  // C: 24/7 pharmacy only.
  openOnArrival: { 'drive-short': 2, 'drive-less_maneuvers': 3, 'drive-balanced': 1 },
  // A: pharmacy. B: chemist. C: police + hospital + pharmacy.
  emergencyFacilities: { 'drive-short': 1, 'drive-less_maneuvers': 1, 'drive-balanced': 3 },
});

/** A corridor line starting at the origin; `lonOffset` separates the routes. */
function corridor(latStep, lonOffset) {
  return [
    [RANKING_ORIGIN.longitude + lonOffset, RANKING_ORIGIN.latitude],
    [RANKING_ORIGIN.longitude + 0.003 + lonOffset, RANKING_ORIGIN.latitude + latStep],
    [RANKING_ORIGIN.longitude + 0.006 + lonOffset, RANKING_ORIGIN.latitude + latStep * 2],
    [RANKING_ORIGIN.longitude + 0.010 + lonOffset, RANKING_ORIGIN.latitude + latStep * 3],
  ];
}

const ROUTES = [
  { type: 'short', time: 780, distance: 1400, lonOffset: 0, latStep: 0.0033 },
  { type: 'less_maneuvers', time: 840, distance: 1500, lonOffset: 0.010, latStep: 0.0033 },
  { type: 'balanced', time: 900, distance: 1600, lonOffset: 0.020, latStep: 0.0033 },
];

/** Places near one corridor only (the corridors are ≥ 1 km apart). */
const PLACES = [
  // Near the fastest corridor (lonOffset 0).
  { id: 101, lat: 12.9749, lon: 77.598, tags: { amenity: 'cafe', name: 'A Cafe 24h', opening_hours: '24/7' } },
  { id: 102, lat: 12.9765, lon: 77.5995, tags: { amenity: 'pharmacy', name: 'A Pharmacy', opening_hours: '24/7' } },
  { id: 103, lat: 12.9782, lon: 77.601, tags: { shop: 'convenience', name: 'A Shop No Hours' } },

  // Near the open-business corridor (lonOffset 0.010).
  { id: 201, lat: 12.9749, lon: 77.608, tags: { shop: 'bakery', name: 'B Bakery 24h', opening_hours: 'Mo-Su 00:00-23:59' } },
  // Closes 26 min after this route's ~12:14 arrival → closing-soon.
  { id: 202, lat: 12.9765, lon: 77.6095, tags: { amenity: 'cafe', name: 'B Cafe Late', opening_hours: 'Mo-Su 09:00-12:40' } },
  { id: 203, lat: 12.9782, lon: 77.611, tags: { amenity: 'pharmacy', name: 'B Chemist', opening_hours: 'Mo-Su 08:00-22:00' } },
  { id: 204, lat: 12.9799, lon: 77.6125, tags: { shop: 'books', name: 'B Bookshop No Hours' } },

  // Near the emergency corridor (lonOffset 0.020).
  { id: 301, lat: 12.9749, lon: 77.618, tags: { amenity: 'police', name: 'C Police Station' } },
  { id: 302, lat: 12.9765, lon: 77.6195, tags: { amenity: 'hospital', name: 'C District Hospital' } },
  { id: 303, lat: 12.9782, lon: 77.621, tags: { amenity: 'pharmacy', name: 'C Pharmacy', opening_hours: '24/7' } },
  { id: 304, lat: 12.9799, lon: 77.6225, tags: { shop: 'convenience', name: 'C Shop No Hours' } },
];

function routeFeature({ type, time, distance, lonOffset, latStep }) {
  return {
    type: 'Feature',
    geometry: { type: 'MultiLineString', coordinates: [corridor(latStep, lonOffset)] },
    properties: {
      distance,
      time,
      legs: [{ distance, time, steps: [] }],
    },
  };
}

/**
 * A fetch implementation serving Geoapify routing and Overpass from fixtures.
 * Any other URL throws, so an unexpected provider call fails the test loudly.
 */
export function createRankingFetchStub({ overpassStatus = 200, overpassError = null, emptyPlaces = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, headers: init.headers || {} });

    if (href.includes('/v1/routing')) {
      const type = new URL(href).searchParams.get('type');
      const route = ROUTES.find((entry) => entry.type === type);
      if (!route) return { ok: false, status: 400, text: async () => 'unknown type' };
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ type: 'FeatureCollection', features: [routeFeature(route)] }),
      };
    }

    if (href.includes('/v1/geocode/search')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [RANKING_DESTINATION.longitude, RANKING_DESTINATION.latitude] },
                properties: {
                  place_id: 'fixture-destination',
                  name: 'Fixture Destination',
                  formatted: 'Fixture Destination, Bengaluru',
                  lat: RANKING_DESTINATION.latitude,
                  lon: RANKING_DESTINATION.longitude,
                  city: 'Bengaluru',
                  country_code: 'in',
                },
              },
            ],
          }),
      };
    }

    if (href.includes('overpass')) {
      if (overpassError) {
        const error = new Error('The operation was aborted');
        error.name = 'TimeoutError';
        throw error;
      }
      if (overpassStatus !== 200) {
        return { ok: false, status: overpassStatus, text: async () => 'overpass error' };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            // `emptyPlaces` is a mapped-area-with-no-places answer, which must
            // read differently from a timeout: nothing failed, the area is blank.
            elements: emptyPlaces
              ? []
              : PLACES.map((place) => ({
                  type: 'node',
                  id: place.id,
                  lat: place.lat,
                  lon: place.lon,
                  tags: place.tags,
                })),
          }),
      };
    }

    throw new Error(`Unexpected provider call in ranking fixture: ${href}`);
  };
  return { fetchImpl, calls };
}
