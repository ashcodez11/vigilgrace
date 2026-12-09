/**
 * Geo endpoint regression tests (node --test, loopback only, no network).
 *
 * What these pin — the ways a "safety map" can lie:
 *  - a missing key must be a refusal (503), not an empty map;
 *  - malformed coordinates and unsupported modes must be rejected, not defaulted
 *    to somewhere else;
 *  - a provider quota/outage must surface as such, not as "no places found";
 *  - opening hours must follow the selected departure time and timezone;
 *  - the safety estimate must refuse to score when data is too thin, and say why;
 *  - candidate routes must come from real distinct provider geometries, not from
 *    invented alternatives;
 *  - the provider key must never appear in a response;
 *  - cached answers must be labelled as cached.
 *
 * All provider responses are fixtures served through the injected `fetchImpl`.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { scoreRoute } from '../src/geo/safety-score.js';
import { createStore } from '../src/util/store.js';

const servers = [];
after(() => {
  for (const server of servers) server.close();
});

const GEO_ENV = {
  GEOAPIFY_API_KEY: 'geoapify-test-key',
  VIGILGRACE_RATE_LIMIT_DISABLED: '1',
  VIGILGRACE_SMS_PROVIDER: 'mock',
  VIGILGRACE_ALLOW_MOCK: '1',
};

const FROM = '12.9716,77.5946';
const TO = '12.9816,77.6046';
const DEPARTURE = '2026-10-21T06:30:00Z'; // Wed 12:00 IST

const ROUTE_GEOMETRY = [
  [77.5946, 12.9716],
  [77.5976, 12.9746],
  [77.6006, 12.9776],
  [77.6036, 12.9806],
  [77.6046, 12.9816],
];

const PLACE_ELEMENTS = [
  {
    type: 'node',
    id: 1,
    lat: 12.972,
    lon: 77.595,
    tags: { amenity: 'police', name: 'Test Police Station' },
  },
  {
    type: 'node',
    id: 2,
    lat: 12.9746,
    lon: 77.5976,
    tags: { amenity: 'cafe', name: 'Open Cafe', opening_hours: 'Mo-Su 09:00-22:00' },
  },
  {
    type: 'node',
    id: 3,
    lat: 12.9776,
    lon: 77.6006,
    tags: { amenity: 'restaurant', name: 'Evening Only', opening_hours: 'Mo-Su 18:00-23:00' },
  },
  {
    type: 'node',
    id: 4,
    lat: 12.9806,
    lon: 77.6036,
    tags: { amenity: 'bus_station', name: 'Test Bus Station' },
  },
  {
    type: 'node',
    id: 5,
    lat: 12.979,
    lon: 77.602,
    tags: { shop: 'convenience', name: 'No Hours Shop' },
  },
];

function routeFeature(type, offset = 0) {
  const geometry = ROUTE_GEOMETRY.map(([lon, lat]) => [lon + offset, lat + offset]);
  return {
    type: 'Feature',
    geometry: { type: 'MultiLineString', coordinates: [geometry] },
    properties: {
      distance: type === 'short' ? 1100 : 1250,
      time: type === 'short' ? 780 : 640,
      legs: [{ distance: 1250, time: 640, steps: [] }],
    },
  };
}

function createFetchStub({
  overpassStatus = 200,
  overpassElements = PLACE_ELEMENTS,
  routingStatus = 200,
  /** `{ status, elements }` served for any URL containing "fallback". */
  overpassFallback = null,
  /** 'timeout' | 'network': make the primary Overpass call fail like the real one does. */
  overpassError = null,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ href, headers: init.headers || {}, body: init.body ?? null });

    if (href.includes('/v1/geocode/search')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [77.6, 12.98] },
                properties: {
                  place_id: 'abc123',
                  name: 'Test Destination',
                  formatted: 'Test Destination, Bengaluru',
                  lat: 12.98,
                  lon: 77.6,
                  city: 'Bengaluru',
                  country_code: 'in',
                },
              },
            ],
          }),
      };
    }

    if (href.includes('/v1/routing')) {
      if (routingStatus !== 200) {
        return { ok: false, status: routingStatus, text: async () => 'provider error' };
      }
      const type = new URL(href).searchParams.get('type');
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            type: 'FeatureCollection',
            features: [routeFeature(type, type === 'short' ? 0.0004 : 0)],
          }),
      };
    }

    if (href.includes('overpass')) {
      const isFallback = href.includes('fallback');
      if (isFallback) {
        if (!overpassFallback || overpassFallback.status !== 200) {
          return { ok: false, status: overpassFallback?.status ?? 502, text: async () => 'overpass error' };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ elements: overpassFallback.elements ?? overpassElements }),
        };
      }
      if (overpassError) {
        const error = new Error(overpassError === 'timeout' ? 'The operation was aborted' : 'fetch failed');
        error.name = overpassError === 'timeout' ? 'TimeoutError' : 'TypeError';
        throw error;
      }
      if (overpassStatus !== 200) {
        return { ok: false, status: overpassStatus, text: async () => 'overpass error' };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ elements: overpassElements }),
      };
    }

    throw new Error(`Unexpected fetch in geo test: ${href}`);
  };
  return { fetchImpl, calls };
}

async function startServer({ env = GEO_ENV, fetchImpl, now } = {}) {
  const store = createStore({ file: null });
  const server = createServer(buildApp({ store, env, fetchImpl, now }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function signUp(base) {
  const response = await fetch(`${base}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `geo-${Math.random().toString(36).slice(2)}@example.com`,
      password: 'correct-horse-battery',
      name: 'Geo Tester',
    }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).token;
}

const authed = (token) => ({ Authorization: `Bearer ${token}` });

describe('GET /geo/status', () => {
  it('is public and reports capability without leaking the key', async () => {
    const base = await startServer({ fetchImpl: createFetchStub().fetchImpl });
    const response = await fetch(`${base}/geo/status`);
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.ok(!text.includes(GEO_ENV.GEOAPIFY_API_KEY));
    const body = JSON.parse(text);
    assert.equal(body.routing.configured, true);
    assert.equal(body.routing.provider, 'geoapify');
    assert.equal(body.places.provider, 'openstreetmap');
    assert.deepEqual(body.routing.modes, ['walk', 'drive']);
    assert.match(body.notes.join(' '), /not a safety guarantee/i);
  });

  it('says routing is unavailable when no key is configured', async () => {
    const base = await startServer({ env: { VIGILGRACE_RATE_LIMIT_DISABLED: '1' } });
    const body = await (await fetch(`${base}/geo/status`)).json();
    assert.equal(body.routing.configured, false);
    assert.match(body.routing.detail, /GEOAPIFY_API_KEY/);
  });
});

describe('GET /geo/search', () => {
  it('requires authentication', async () => {
    const base = await startServer({ fetchImpl: createFetchStub().fetchImpl });
    const response = await fetch(`${base}/geo/search?q=test`);
    assert.equal(response.status, 401);
  });

  it('normalises provider results', async () => {
    const base = await startServer({ fetchImpl: createFetchStub().fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/search?q=test%20destination`, { headers: authed(token) });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.results.length, 1);
    assert.equal(body.results[0].name, 'Test Destination');
    assert.equal(body.results[0].latitude, 12.98);
    assert.equal(body.results[0].longitude, 77.6);
    assert.equal(body.provider, 'geoapify');
    assert.match(body.attribution, /OpenStreetMap/);
  });

  it('rejects a query that is too short', async () => {
    const base = await startServer({ fetchImpl: createFetchStub().fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/search?q=a`, { headers: authed(token) });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'geo-query-too-short');
  });

  it('answers 503 — not an empty list — when no key is configured', async () => {
    const stub = createFetchStub();
    const base = await startServer({
      env: { VIGILGRACE_RATE_LIMIT_DISABLED: '1', VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' },
      fetchImpl: stub.fetchImpl,
    });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/search?q=test`, { headers: authed(token) });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'geo-not-configured');
    assert.equal(stub.calls.length, 0);
  });
});

describe('GET /geo/route validation', () => {
  const cases = [
    ['missing coordinates', `?mode=walk`],
    ['non-numeric latitude', `?from=abc,77.5&to=${TO}`],
    ['latitude out of range', `?from=91,77.5&to=${TO}`],
    ['longitude out of range', `?from=${FROM}&to=12.9,181`],
    ['unsupported mode', `?from=${FROM}&to=${TO}&mode=bike`],
    ['invalid timezone', `?from=${FROM}&to=${TO}&timeZone=Mars/Olympus`],
    ['invalid departure', `?from=${FROM}&to=${TO}&at=not-a-date`],
  ];

  for (const [label, query] of cases) {
    it(`rejects ${label}`, async () => {
      const base = await startServer({ fetchImpl: createFetchStub().fetchImpl });
      const token = await signUp(base);
      const response = await fetch(`${base}/geo/route${query}`, { headers: authed(token) });
      assert.equal(response.status, 400, label);
      const body = await response.json();
      assert.ok(body.error, label);
      assert.ok(body.code, label);
    });
  }

  it('rejects a mode the deployment cannot route instead of silently walking', async () => {
    const base = await startServer({ fetchImpl: createFetchStub().fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=transit`, {
      headers: authed(token),
    });
    const body = await response.json();
    assert.equal(response.status, 400);
    assert.equal(body.code, 'geo-unsupported-mode');
    assert.match(body.error, /walk.*drive/);
  });
});

describe('GET /geo/places', () => {
  it('returns 504 with a retry hint when Overpass does not answer in time', async () => {
    const stub = createFetchStub({ overpassError: 'timeout' });
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/places?lat=12.9716&lon=77.5946&radius=800`, {
      headers: authed(token),
    });
    const body = await response.json();
    assert.equal(response.status, 504);
    assert.equal(body.code, 'places-timeout');
    assert.equal(response.headers.get('retry-after'), '15');
  });

  it('reports a capacity refusal as such, not as an empty neighbourhood', async () => {
    const stub = createFetchStub({ overpassStatus: 502 });
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/places?lat=12.9716&lon=77.5946&radius=800`, {
      headers: authed(token),
    });
    const body = await response.json();
    assert.equal(response.status, 502);
    assert.equal(body.code, 'places-at-capacity');
  });
});

describe('GET /geo/route', () => {
  it('returns real candidates, safety estimates and evaluated places', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const response = await fetch(
      `${base}/geo/route?from=${FROM}&to=${TO}&mode=walk&at=${DEPARTURE}&timeZone=Asia%2FKolkata`,
      { headers: authed(token) },
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));

    assert.ok(body.candidates.length >= 2, 'balanced and short differ by geometry');
    assert.equal(body.candidates[0].mode, 'walk');
    assert.ok(body.candidates[0].geometry.length >= 2);
    assert.equal(body.candidates[0].providerType, 'balanced');
    assert.equal(body.candidates[0].safety.state, 'ok', JSON.stringify(body.candidates[0].safety));
    assert.ok(body.candidates[0].safety.score >= 0 && body.candidates[0].safety.score <= 100);
    assert.equal(body.candidates[0].safety.version, '1.0.0');
    // The place layer groups police/hospital/pharmacy as `emergency`; the score
    // used to look only for the specific tag names, silently dropping the
    // 30-point indicator on every real Overpass answer.
    const emergency = body.candidates[0].safety.components.find((c) => c.id === 'emergency_access');
    assert.equal(emergency.available, true, JSON.stringify(emergency));
    assert.ok(emergency.value > 0);

    // The fastest route is the one the provider said is quickest, not a preference.
    const fastest = body.candidates.find((c) => c.id === body.selection.fastestId);
    assert.equal(fastest.timeSeconds, Math.min(...body.candidates.map((c) => c.timeSeconds)));
    assert.ok(body.selection.explanation.length > 0);

    // Opening status follows the selected departure time in the requested zone.
    const openCafe = body.places.find((p) => p.name === 'Open Cafe');
    const eveningOnly = body.places.find((p) => p.name === 'Evening Only');
    const noHours = body.places.find((p) => p.name === 'No Hours Shop');
    assert.equal(openCafe.opening.state, 'open');
    assert.equal(eveningOnly.opening.state, 'closed');
    assert.equal(noHours.opening.state, 'unknown');
    assert.equal(body.departure.timeZone, 'Asia/Kolkata');

    // Provenance, and the key stays server-side.
    assert.match(body.attribution, /Geoapify/);
    assert.match(body.attribution, /OpenStreetMap/);
    assert.ok(!JSON.stringify(body).includes(GEO_ENV.GEOAPIFY_API_KEY));
    assert.ok(!stub.calls.some((call) => call.href.includes(GEO_ENV.GEOAPIFY_API_KEY)));
    assert.ok(stub.calls.filter((c) => c.href.includes('/v1/routing')).every((c) => c.headers['x-api-key'] === GEO_ENV.GEOAPIFY_API_KEY));
  });

  it('ranks open-business and emergency-access options from mapped evidence', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const response = await fetch(
      `${base}/geo/route?from=${FROM}&to=${TO}&mode=walk&at=${DEPARTURE}&timeZone=Asia%2FKolkata`,
      { headers: authed(token) },
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));

    // Ranking metadata is explicit, versioned, and states the window it used.
    assert.equal(body.selection.routeOptionVersion, '1.0.0');
    assert.equal(body.selection.closingSoonMinutes, 30);
    assert.equal(body.routeOptions.closingSoonMinutes, 30);
    assert.ok(!Number.isNaN(Date.parse(body.routeOptions.dataRetrievedAt)));
    assert.equal(body.providers.traffic.configured, false);

    // Every candidate carries the evidence its label is based on, evaluated at
    // its own arrival time.
    for (const candidate of body.candidates) {
      assert.ok(candidate.arrivalAt, candidate.id);
      assert.ok(!Number.isNaN(Date.parse(candidate.arrivalAt)));
      assert.ok(candidate.business && typeof candidate.business.openOnArrival === 'number');
      assert.ok(candidate.emergency && typeof candidate.emergency.facilities === 'number');
      assert.equal(candidate.vehicleAccess.mappedRoadAccess, 'unknown');
      assert.equal(candidate.vehicleAccess.liveTrafficState, 'not-configured');
    }

    // Roles never repeat a candidate, and any id that is offered exists.
    const ids = new Set(body.candidates.map((c) => c.id));
    const offered = [body.selection.fastestId, body.selection.bestOpenId, body.selection.emergencyAccessId].filter(
      Boolean,
    );
    assert.equal(new Set(offered).size, offered.length, 'a route is never offered under two labels');
    for (const id of offered) assert.ok(ids.has(id), id);

    // The explanation says what the comparison is, and the limitation list says
    // what it is not.
    const explained = body.selection.explanation.join(' ');
    assert.match(explained, /open business|open-business|businesses/i);
    assert.match(body.selection.limitations.join(' '), /not a safety guarantee/i);
    assert.match(body.limitations.join(' '), /Closing soon/);
    assert.match(body.limitations.join(' '), /Live traffic and vehicle detection are not configured/);
  });

  it('marks a place that closes shortly after arrival as closing-soon', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    // 21:40 IST: the 09:00-22:00 cafe closes within the 30 min window, and the
    // evening restaurant is open.
    const lateDeparture = '2026-10-21T16:10:00Z';
    const response = await fetch(
      `${base}/geo/route?from=${FROM}&to=${TO}&mode=walk&at=${lateDeparture}&timeZone=Asia%2FKolkata`,
      { headers: authed(token) },
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));

    const cafe = body.places.find((p) => p.name === 'Open Cafe');
    assert.equal(cafe.opening.state, 'closing-soon', JSON.stringify(cafe.opening));
    assert.ok(cafe.opening.minutesUntilClose > 0 && cafe.opening.minutesUntilClose <= 30);

    const withSoon = body.candidates.find((c) => (c.business?.closingSoon ?? 0) > 0);
    assert.ok(withSoon, 'at least one candidate sees a business closing soon after arrival');
    assert.match(body.selection.explanation.join(' '), /close(s)? within 30 min|open-business|open business/i);
  });

  it('labels a cached answer and does not re-call the provider', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const path = `/geo/route?from=${FROM}&to=${TO}&mode=walk&at=${DEPARTURE}`;
    const first = await (await fetch(`${base}${path}`, { headers: authed(token) })).json();
    const callsAfterFirst = stub.calls.length;
    const second = await (await fetch(`${base}${path}`, { headers: authed(token) })).json();
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(stub.calls.length, callsAfterFirst);
    assert.equal(second.generatedAt, first.generatedAt);
  });

  it('surfaces a provider quota error instead of pretending there is no route', async () => {
    const stub = createFetchStub({ routingStatus: 429 });
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, {
      headers: authed(token),
    });
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, 'geo-quota-exceeded');
  });

  it('maps a provider outage to 502 with a retry hint', async () => {
    const stub = createFetchStub({ routingStatus: 503 });
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, {
      headers: authed(token),
    });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).code, 'geo-provider-unavailable');
    assert.equal(response.headers.get('retry-after'), '15');
  });

  it('still returns routes when the place provider fails, with an honest limitation', async () => {
    const stub = createFetchStub({ overpassStatus: 429 });
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const body = await (
      await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, { headers: authed(token) })
    ).json();
    assert.ok(body.candidates.length >= 1);
    assert.equal(body.providers.places, null);
    assert.equal(body.placesError.code, 'places-rate-limited');
    assert.match(body.limitations.join(' '), /Place data was unavailable/);
    // No places → no safety score, and it says insufficient rather than 0/100.
    assert.equal(body.candidates[0].safety.state, 'insufficient_data');
    assert.equal(body.candidates[0].safety.score, null);
  });

  it('asks Overpass for a corridor, with a self-timeout shorter than our socket budget', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, { headers: authed(token) });

    const overpassCall = stub.calls.find((c) => c.href.includes('overpass'));
    assert.ok(overpassCall, 'place lookup must be attempted');
    const query = decodeURIComponent(String(overpassCall.body).replace(/^data=/, ''));

    // Corridor probes, not a bounding-box scan of the route's rectangle.
    assert.match(query, /\(around:\d+,-?[\d.]+,-?[\d.]+\)/);
    assert.doesNotMatch(query, /\["shop"\]\(-?\d/);
    assert.match(query, /nwr\["shop"\]/);

    // Overpass must give up before this process aborts the socket: an abandoned
    // query keeps a worker busy and is what filled the shared queue.
    const selfTimeoutSeconds = Number(/\[timeout:(\d+)\]/.exec(query)?.[1]);
    assert.ok(Number.isFinite(selfTimeoutSeconds) && selfTimeoutSeconds > 0);
    assert.ok(
      selfTimeoutSeconds * 1000 < 18_000,
      `query timeout ${selfTimeoutSeconds}s must be below the 18s socket budget`,
    );
  });

  it('falls back to a configured endpoint once when the primary is at capacity', async () => {
    const stub = createFetchStub({ overpassStatus: 502, overpassFallback: { status: 200 } });
    const base = await startServer({
      env: { ...GEO_ENV, OVERPASS_FALLBACK_URL: 'https://overpass-fallback.test/api/interpreter' },
      fetchImpl: stub.fetchImpl,
    });
    const token = await signUp(base);
    const response = await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, {
      headers: authed(token),
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.ok(body.places.length > 0, 'fallback answer is used');
    assert.equal(body.placesError, null);
    assert.equal(body.providers.places.endpoint, 'fallback');
    assert.equal(body.providers.places.attempts, 2);
    assert.equal(stub.calls.filter((c) => c.href.includes('overpass')).length, 2);
  });

  it('reports a typed timeout instead of an empty, falsely calm result', async () => {
    const stub = createFetchStub({ overpassError: 'timeout' });
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const body = await (
      await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, { headers: authed(token) })
    ).json();

    assert.equal(body.placesError.code, 'places-timeout');
    assert.equal(body.placesError.retryAfterSeconds, 15);
    assert.equal(body.degraded, true);
    assert.equal(body.candidates[0].safety.state, 'insufficient_data');
    assert.equal(body.candidates[0].safety.score, null);
  });

  it('stops asking a saturated provider after repeated capacity failures', async () => {
    const stub = createFetchStub({ overpassStatus: 502 });
    const base = await startServer({
      // A real clock: the cooldown is compared against wall time.
      env: { ...GEO_ENV, OVERPASS_FALLBACK_URL: '' },
      fetchImpl: stub.fetchImpl,
    });
    const token = await signUp(base);
    const call = (to) =>
      fetch(`${base}/geo/route?from=${FROM}&to=${to}&mode=walk`, { headers: authed(token) }).then((r) => r.json());

    const first = await call('12.9816,77.6046');
    assert.equal(first.placesError.code, 'places-at-capacity');
    const second = await call('12.9916,77.6146');
    assert.equal(second.placesError.code, 'places-at-capacity');
    const afterTwoFailures = stub.calls.filter((c) => c.href.includes('overpass')).length;

    // Third, distinct request: routes still work, places are skipped, and the app
    // is told how long the pause lasts.
    const third = await call('13.0016,77.6246');
    assert.ok(third.candidates.length >= 1);
    assert.equal(third.placesError.code, 'places-paused');
    assert.ok(third.placesError.retryAfterSeconds > 0);
    assert.equal(third.candidates[0].safety.state, 'insufficient_data');
    assert.equal(
      stub.calls.filter((c) => c.href.includes('overpass')).length,
      afterTwoFailures,
      'a paused provider must not be called again',
    );

    const status = await (await fetch(`${base}/geo/status`)).json();
    assert.equal(status.places.state, 'paused');
    assert.equal(status.places.lastErrorCode, 'places-at-capacity');
    assert.ok(!JSON.stringify(status).includes(GEO_ENV.GEOAPIFY_API_KEY));
  });

  it('reuses a degraded answer only briefly, so a retry can reach the provider', async () => {
    const stub = createFetchStub({ overpassError: 'timeout' });
    let clock = Date.parse('2026-10-21T06:30:00Z');
    const base = await startServer({ fetchImpl: stub.fetchImpl, now: () => clock });
    const token = await signUp(base);
    const path = `/geo/route?from=${FROM}&to=${TO}&mode=walk&at=${DEPARTURE}`;
    const first = await (await fetch(`${base}${path}`, { headers: authed(token) })).json();
    assert.equal(first.cached, false);
    const overpassAfterFirst = stub.calls.filter((c) => c.href.includes('overpass')).length;

    clock += 31_000;
    const second = await (await fetch(`${base}${path}`, { headers: authed(token) })).json();
    assert.equal(second.cached, false, 'degraded cache must expire after ~30 s');
    assert.ok(stub.calls.filter((c) => c.href.includes('overpass')).length > overpassAfterFirst);
  });

  it('honours refresh=1 by bypassing the cache', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    const path = `/geo/route?from=${FROM}&to=${TO}&mode=walk&at=${DEPARTURE}`;
    const first = await (await fetch(`${base}${path}`, { headers: authed(token) })).json();
    const calls = stub.calls.length;
    const refreshed = await (
      await fetch(`${base}${path}&refresh=1`, { headers: authed(token) })
    ).json();
    assert.equal(first.cached, false);
    assert.equal(refreshed.cached, false);
    assert.ok(stub.calls.length > calls);
  });

  it('sends documented routing parameters only', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=drive`, { headers: authed(token) });

    const routingCalls = stub.calls.filter((c) => c.href.includes('/v1/routing'));
    assert.ok(routingCalls.length >= 2);
    for (const call of routingCalls) {
      const url = new URL(call.href);
      assert.equal(url.searchParams.get('apiKey'), null, 'key must never travel in the URL');
      assert.match(url.searchParams.get('waypoints'), /^[\d.-]+,[\d.-]+\|[\d.-]+,[\d.-]+$/);
      assert.equal(url.searchParams.get('mode'), 'drive');
      assert.ok(['balanced', 'short', 'less_maneuvers'].includes(url.searchParams.get('type')));
      assert.equal(url.searchParams.get('format'), 'geojson');
    }
    // `less_maneuvers` is documented for motorized modes only.
    assert.ok(routingCalls.some((c) => c.href.includes('type=less_maneuvers')));
  });

  it('does not request less_maneuvers for walking', async () => {
    const stub = createFetchStub();
    const base = await startServer({ fetchImpl: stub.fetchImpl });
    const token = await signUp(base);
    await fetch(`${base}/geo/route?from=${FROM}&to=${TO}&mode=walk`, { headers: authed(token) });
    const routingCalls = stub.calls.filter((c) => c.href.includes('/v1/routing'));
    assert.ok(routingCalls.every((c) => !c.href.includes('less_maneuvers')));
  });
});

describe('scoreRoute (unit)', () => {
  const route = {
    geometry: [
      [12.9716, 77.5946],
      [12.9746, 77.5976],
      [12.9776, 77.6006],
      [12.9806, 77.6036],
    ],
    distanceMeters: 1200,
    timeSeconds: 900,
  };

  it('refuses to score with almost no mapped data', () => {
    const verdict = scoreRoute({ route, facilities: [], places: [] });
    assert.equal(verdict.state, 'insufficient_data');
    assert.equal(verdict.score, null);
    assert.match(verdict.limitations.join(' '), /Only 0% of the route/);
  });

  it('scores when data is present and lists components with sources', () => {
    const facilities = [
      { latitude: 12.972, longitude: 77.595, category: 'police' },
      { latitude: 12.9806, longitude: 77.6036, category: 'transit' },
    ];
    const places = [
      { latitude: 12.972, longitude: 77.595, opening: { state: 'open' } },
      { latitude: 12.9776, longitude: 77.6006, opening: { state: 'open' } },
      { latitude: 12.9806, longitude: 77.6036, opening: { state: 'closed' } },
    ];
    const verdict = scoreRoute({ route, facilities, places });
    assert.equal(verdict.state, 'ok');
    assert.ok(verdict.score > 0 && verdict.score <= 100);
    assert.equal(verdict.components.length, 5);
    assert.ok(verdict.components.every((c) => typeof c.explanation === 'string' && c.explanation.length > 0));
    const lighting = verdict.components.find((c) => c.id === 'lighting');
    assert.equal(lighting.available, false);
    assert.equal(lighting.points, null);
    assert.match(verdict.disclaimer, /not a safety guarantee/i);
    assert.match(verdict.limitations.join(' '), /not proof of staffing/i);
  });

  it('treats unknown opening hours as unavailable, not as closed', () => {
    const facilities = [{ latitude: 12.972, longitude: 77.595, category: 'police' }];
    const places = [
      { latitude: 12.972, longitude: 77.595, opening: { state: 'unknown' } },
      { latitude: 12.9776, longitude: 77.6006, opening: { state: 'unknown' } },
      { latitude: 12.9806, longitude: 77.6036, opening: { state: 'unknown' } },
    ];
    const verdict = scoreRoute({ route, facilities, places });
    const activity = verdict.components.find((c) => c.id === 'open_activity');
    assert.equal(activity.available, false);
    assert.equal(activity.points, null);
  });

  it('counts the place layer\'s `emergency` category as emergency access', () => {
    const facilities = [{ latitude: 12.972, longitude: 77.595, categories: ['emergency'] }];
    const places = [
      { latitude: 12.972, longitude: 77.595, opening: { state: 'open' } },
      { latitude: 12.9776, longitude: 77.6006, opening: { state: 'open' } },
      { latitude: 12.9806, longitude: 77.6036, opening: { state: 'closed' } },
    ];
    const verdict = scoreRoute({ route, facilities, places });
    const emergency = verdict.components.find((c) => c.id === 'emergency_access');
    assert.equal(emergency.available, true);
    assert.ok(emergency.value > 0);
    assert.equal(verdict.state, 'ok');
  });

  it('is deterministic for the same inputs', () => {
    const facilities = [{ latitude: 12.972, longitude: 77.595, category: 'police' }];
    const places = [{ latitude: 12.972, longitude: 77.595, opening: { state: 'open' } }];
    const a = scoreRoute({ route, facilities, places, now: () => 1_700_000_000_000 });
    const b = scoreRoute({ route, facilities, places, now: () => 1_700_000_000_000 });
    assert.equal(a.score, b.score);
  });
});
