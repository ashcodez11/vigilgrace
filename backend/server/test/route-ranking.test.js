/**
 * End-to-end route ranking over three genuinely different corridors.
 *
 * The point of this test is the CONTRACT the Safe Routes screen renders:
 *  - the fastest route is the provider's quickest (A),
 *  - the open-business option is the route whose own arrival time has the most
 *    mapped places reported open (B), including a closing-soon case,
 *  - the emergency-access option has the most mapped facilities (C),
 *  - every candidate carries the evidence, and the response carries the
 *    limitations that stop any of it being read as a safety guarantee.
 *
 * The three roles point at three different routes: no route is relabelled.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { createStore } from '../src/util/store.js';
import {
  EXPECTED,
  RANKING_DEPARTURE,
  RANKING_DESTINATION,
  RANKING_ORIGIN,
  RANKING_TIME_ZONE,
  createRankingFetchStub,
} from './helpers/route-ranking-fixture.js';

const servers = [];
after(() => {
  for (const server of servers) server.close();
});

const ENV = {
  GEOAPIFY_API_KEY: 'fixture-key',
  VIGILGRACE_SMS_PROVIDER: 'mock',
  VIGILGRACE_ALLOW_MOCK: '1',
  VIGILGRACE_RATE_LIMIT_DISABLED: '1',
};

async function startServer(fetchImpl) {
  const store = createStore({ file: null });
  const app = buildApp({ store, env: ENV, fetchImpl });
  const server = createServer(app);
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
      email: `rank-${Date.now()}-${Math.random().toString(16).slice(2, 8)}@example.test`,
      password: 'CorrectHorseBattery9!',
      name: 'Ranking Test',
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return body.token;
}

const from = `${RANKING_ORIGIN.latitude},${RANKING_ORIGIN.longitude}`;
const to = `${RANKING_DESTINATION.latitude},${RANKING_DESTINATION.longitude}`;

function routePath(at = RANKING_DEPARTURE) {
  return (
    '/geo/route?from=' +
    encodeURIComponent(from) +
    '&to=' +
    encodeURIComponent(to) +
    '&mode=drive&at=' +
    encodeURIComponent(at) +
    '&timeZone=' +
    encodeURIComponent(RANKING_TIME_ZONE) +
    '&refresh=1'
  );
}

async function fetchPlan() {
  const stub = createRankingFetchStub();
  const base = await startServer(stub.fetchImpl);
  const token = await signUp(base);
  const response = await fetch(`${base}${routePath()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await response.json();
  return { response, body, stub };
}

describe('three-route ranking', () => {
  it('returns three distinct candidates with the expected times and arrivals', async () => {
    const { response, body } = await fetchPlan();
    assert.equal(response.status, 200, JSON.stringify(body));

    assert.equal(body.candidates.length, 3, JSON.stringify(body.candidates.map((c) => c.id)));
    const ids = body.candidates.map((c) => c.id).sort();
    assert.deepEqual(ids, ['drive-balanced', 'drive-less_maneuvers', 'drive-short']);

    const departure = Date.parse(body.departure.at);
    for (const candidate of body.candidates) {
      const arrival = Date.parse(candidate.arrivalAt);
      assert.ok(Number.isFinite(arrival), `${candidate.id} arrivalAt`);
      // Arrival = departure + travel time, within a second.
      const expected = departure + candidate.timeSeconds * 1000;
      assert.ok(Math.abs(arrival - expected) <= 1000, `${candidate.id}: ${arrival} vs ${expected}`);
    }
  });

  it('assigns fastest / best-open / emergency-access to three different routes', async () => {
    const { body } = await fetchPlan();
    const selection = body.selection;

    assert.equal(selection.fastestId, EXPECTED.fastestId);
    assert.equal(selection.bestOpenId, EXPECTED.bestOpenId);
    assert.equal(selection.emergencyAccessId, EXPECTED.emergencyAccessId);

    const offered = [selection.fastestId, selection.bestOpenId, selection.emergencyAccessId];
    assert.equal(new Set(offered).size, 3, 'no route is offered under two labels');
    assert.deepEqual(
      selection.routeOptions.map((o) => o.role),
      ['fastest', 'best-open', 'emergency-access'],
    );
  });

  it('reports the open-business evidence, including a closing-soon place', async () => {
    const { body } = await fetchPlan();
    const byId = new Map(body.candidates.map((c) => [c.id, c]));

    for (const [id, expectedOpen] of Object.entries(EXPECTED.openOnArrival)) {
      assert.equal(byId.get(id).business.openOnArrival, expectedOpen, id);
    }

    const best = byId.get(EXPECTED.bestOpenId);
    assert.equal(best.business.hoursKnown, 3);
    assert.equal(best.business.closingSoon, 1);
    assert.equal(best.business.unknownHours, 1, 'the shop without hours is unknown, not closed');
    assert.ok(best.business.earliestCloseMinutes > 0 && best.business.earliestCloseMinutes <= 30);

    // The same place is NOT closing soon at departure (12:00, closes 12:40),
    // but IS closing soon at that route's ~12:14 arrival: the evidence follows
    // the route's own arrival, while the top-level place list stays at departure.
    const closing = body.places.find((p) => p.name === 'B Cafe Late');
    assert.equal(closing.opening.state, 'open', JSON.stringify(closing.opening));
    const arrivalMinutes = Math.round((Date.parse(best.arrivalAt) - Date.parse(body.departure.at)) / 1000 / 60);
    const departureMinutes = closing.opening.minutesUntilClose;
    assert.equal(departureMinutes - arrivalMinutes, best.business.earliestCloseMinutes);
    assert.match(closing.opening.reason, /cover|open/i);
  });

  it('reports emergency facilities and distances for the access option', async () => {
    const { body } = await fetchPlan();
    const byId = new Map(body.candidates.map((c) => [c.id, c]));

    for (const [id, facilities] of Object.entries(EXPECTED.emergencyFacilities)) {
      assert.equal(byId.get(id).emergency.facilities, facilities, id);
    }
    const access = byId.get(EXPECTED.emergencyAccessId);
    assert.equal(access.emergency.mapped, true);
    assert.ok(Number.isFinite(access.emergency.nearestMeters));
    assert.ok(access.emergency.nearestMeters <= 300);
  });

  it('explains the ranking and ships the limitations that stop it being a safety claim', async () => {
    const { body } = await fetchPlan();
    const explained = body.selection.explanation.join(' ');

    assert.match(explained, /Open-business option: route drive-less_maneuvers/);
    assert.match(explained, /Emergency-access option: route drive-balanced/);
    assert.match(explained, /close within 30 min of arrival/);

    const limitations = body.selection.limitations.join(' ');
    assert.match(limitations, /not a safety guarantee/i);
    assert.match(limitations, /live check/i);
    assert.match(limitations, /mapping gap/i);
    assert.match(body.limitations.join(' '), /Live traffic and vehicle detection are not configured/);
  });

  it('keeps vehicle access, traffic and vehicle detection distinct', async () => {
    const { body } = await fetchPlan();
    for (const candidate of body.candidates) {
      assert.equal(candidate.vehicleAccess.routeKind, 'driving-route-returned');
      assert.equal(candidate.vehicleAccess.mappedRoadAccess, 'unknown');
      assert.equal(candidate.vehicleAccess.liveTrafficState, 'not-configured');
      assert.equal(candidate.vehicleAccess.emergencyVehicleDetected, false);
    }
    assert.equal(body.providers.traffic.configured, false);
    assert.equal(body.routeOptions.closingSoonMinutes, 30);
    assert.equal(body.selection.routeOptionVersion, '1.0.0');
  });
});

describe('ranking under provider failure', () => {
  it('offers only the fastest route, with reasons, when places time out', async () => {
    const stub = createRankingFetchStub({ overpassError: 'timeout' });
    const base = await startServer(stub.fetchImpl);
    const token = await signUp(base);
    const response = await fetch(`${base}${routePath()}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.candidates.length, 3, 'routing still works');
    assert.equal(body.selection.fastestId, 'drive-short');
    assert.equal(body.selection.bestOpenId, null);
    assert.equal(body.selection.emergencyAccessId, null);
    assert.equal(body.placesError.code, 'places-timeout');
    assert.equal(body.degraded, true);

    const explained = body.selection.explanation.join(' ');
    assert.match(explained, /publishes opening hours/);
    assert.match(explained, /mapping gap, not proof of danger/);
  });
});
