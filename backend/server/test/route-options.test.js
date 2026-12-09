/**
 * Route-option ranking: open businesses, emergency access, vehicle access.
 *
 * What this pins:
 *  - the fastest route is always the provider's quickest one;
 *  - an open-business option is only produced from places whose published hours
 *    cover that route's OWN arrival time, and never relabels the fastest route;
 *  - a missing-hours place is unknown, not closed and not evidence of danger;
 *  - an emergency-access option needs mapped facilities, and is not a duplicate
 *    of another role;
 *  - vehicle access, a returned driving route, live traffic and a detected
 *    vehicle are four separate states.
 *
 * Pure fixtures only: no provider, no network, no alerts.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { evaluateOpeningHours } from '../src/geo/opening-hours.js';
import {
  rankRouteOptions,
  summarizeBusiness,
  summarizeEmergency,
  vehicleAccess,
} from '../src/geo/route-options.js';

const IST = 'Asia/Kolkata';

/** A place as geo.js hands it over: already evaluated at a specific instant. */
function place({ id, opening = null, categories = ['public'], distance = 100 }) {
  return {
    id,
    name: id,
    categories,
    distanceFromRouteMeters: distance,
    opening: opening
      ? evaluateOpeningHours(opening, { at: new Date('2026-10-24T12:00:00+05:30'), timeZone: IST })
      : null,
  };
}

function candidate({ id, timeSeconds, business, emergency, hours = 1 }) {
  return {
    id,
    timeSeconds,
    business: business
      ? { hoursKnown: hours, openOnArrival: 0, closingSoon: 0, closedOnArrival: 0, mapped: 0, unknownHours: 0, earliestCloseMinutes: null, hoursCoverage: 0, ...business }
      : undefined,
    emergency,
  };
}

describe('summarizeBusiness', () => {
  it('counts open, closing-soon, closed and unknown separately', () => {
    const summary = summarizeBusiness([
      place({ id: 'open', opening: 'Mo-Su 00:00-23:59' }),
      place({ id: 'unknown' }),
      place({ id: 'closed', opening: 'Mo-Su 01:00-02:00' }),
    ]);

    assert.equal(summary.mapped, 3);
    assert.equal(summary.hoursKnown, 2);
    assert.equal(summary.openOnArrival, 1);
    assert.equal(summary.unknownHours, 1);
    assert.equal(summary.closedOnArrival, 1);
    assert.ok(summary.hoursCoverage > 0 && summary.hoursCoverage < 1);
  });

  it('does not treat missing hours as closed', () => {
    const summary = summarizeBusiness([place({ id: 'a' }), place({ id: 'b' })]);
    assert.equal(summary.openOnArrival, 0);
    assert.equal(summary.closedOnArrival, 0, 'absence of hours is unknown, not closed');
    assert.equal(summary.unknownHours, 2);
  });

  it('reports the earliest closing time among open places', () => {
    const summary = summarizeBusiness([
      place({ id: 'late', opening: 'Mo-Su 00:00-23:59' }),
      place({ id: 'soon', opening: 'Mo-Su 11:00-12:10' }),
    ]);
    assert.equal(summary.openOnArrival, 2);
    assert.ok(summary.earliestCloseMinutes !== null && summary.earliestCloseMinutes <= 30);
  });
});

describe('summarizeEmergency', () => {
  it('counts mapped emergency facilities and the nearest one', () => {
    const summary = summarizeEmergency([
      place({ id: 'police', categories: ['emergency'], distance: 250 }),
      place({ id: 'cafe', categories: ['food'], distance: 40 }),
      place({ id: 'hospital', categories: ['emergency'], distance: 90 }),
    ]);
    assert.equal(summary.facilities, 2);
    assert.equal(summary.nearestMeters, 90);
    assert.equal(summary.mapped, true);
  });

  it('reports no evidence as a mapping gap, not danger', () => {
    const summary = summarizeEmergency([]);
    assert.equal(summary.facilities, 0);
    assert.equal(summary.mapped, false);
    assert.equal(summary.nearestMeters, null);
  });
});

describe('vehicleAccess', () => {
  it('keeps mapped road access, live traffic and vehicle detection distinct', () => {
    const walk = vehicleAccess({ mode: 'walk', liveTraffic: null });
    assert.equal(walk.routeKind, 'walking-route-returned');
    assert.equal(walk.mappedRoadAccess, 'unknown');
    assert.equal(walk.liveTrafficState, 'not-configured');
    assert.equal(walk.liveTraffic, null);
    assert.equal(walk.emergencyVehicleDetected, false);

    const drive = vehicleAccess({ mode: 'drive', liveTraffic: null });
    assert.equal(drive.routeAvailable, true);
    assert.equal(drive.routeKind, 'driving-route-returned');
    assert.equal(drive.mappedRoadAccess, 'unknown', 'a driving route is not road-access mapping');
    assert.equal(drive.liveTrafficState, 'not-configured');

    const withTraffic = vehicleAccess({ mode: 'drive', liveTraffic: { configured: true, provider: 'example' } });
    assert.equal(withTraffic.liveTrafficState, 'available');
    assert.equal(withTraffic.liveTraffic, 'example');
    assert.equal(withTraffic.emergencyVehicleDetected, false, 'traffic is not vehicle detection');
  });
});

describe('rankRouteOptions', () => {
  const fastest = candidate({ id: 'fastest', timeSeconds: 600, business: { openOnArrival: 1 }, emergency: { facilities: 1 } });
  const open = candidate({ id: 'open', timeSeconds: 660, business: { openOnArrival: 4, closingSoon: 1 }, emergency: { facilities: 2 } });
  const parking = candidate({ id: 'unknown-data', timeSeconds: 720, business: { openOnArrival: 0 }, emergency: { facilities: 3 } });

  it('keeps the fastest route and picks distinct evidence-backed options', () => {
    const ranked = rankRouteOptions({ candidates: [fastest, open, parking], mode: 'walk' });
    assert.equal(ranked.fastestId, 'fastest');
    assert.equal(ranked.bestOpenId, 'open');
    assert.equal(ranked.emergencyAccessId, 'unknown-data');
    const ids = ranked.options.map((o) => o.id);
    assert.equal(new Set(ids).size, ids.length, 'no route is labelled twice');
  });

  it('does not claim an open-business alternative when every place is closed', () => {
    const ranked = rankRouteOptions({
      candidates: [
        candidate({ id: 'a', timeSeconds: 600, business: { openOnArrival: 0 }, emergency: { facilities: 1 } }),
        candidate({ id: 'b', timeSeconds: 700, business: { openOnArrival: 0 }, emergency: { facilities: 1 } }),
      ],
    });
    assert.equal(ranked.bestOpenId, null);
    assert.ok(ranked.explanation.join(' ').includes('closed at the estimated arrival'));
  });

  it('does not claim an open-business alternative when no hours are published', () => {
    const ranked = rankRouteOptions({
      candidates: [
        candidate({ id: 'a', timeSeconds: 600, business: { hoursKnown: 0, openOnArrival: 0 } }),
        candidate({ id: 'b', timeSeconds: 700, business: { hoursKnown: 0, openOnArrival: 0 } }),
      ],
    });
    assert.equal(ranked.bestOpenId, null);
    assert.match(ranked.explanation.join(' '), /publishes opening hours/);
  });

  it('does not duplicate the fastest route as the open-business option', () => {
    const ranked = rankRouteOptions({
      candidates: [
        candidate({ id: 'fast', timeSeconds: 500, business: { openOnArrival: 5 } }),
        candidate({ id: 'slow', timeSeconds: 900, business: { openOnArrival: 2 } }),
      ],
    });
    assert.equal(ranked.fastestId, 'fast');
    assert.equal(ranked.bestOpenId, null);
    assert.match(ranked.explanation.join(' '), /fastest route is also the best-supported/i);
  });

  it('does not claim an emergency option without mapped facilities', () => {
    const ranked = rankRouteOptions({
      candidates: [
        candidate({ id: 'a', timeSeconds: 600, emergency: { facilities: 0 } }),
        candidate({ id: 'b', timeSeconds: 700, emergency: { facilities: 0 } }),
      ],
    });
    assert.equal(ranked.emergencyAccessId, null);
    assert.match(ranked.explanation.join(' '), /mapping gap, not proof of danger/);
  });

  it('does not relabel a route already used by the open-business option', () => {
    const ranked = rankRouteOptions({
      candidates: [
        candidate({ id: 'fast', timeSeconds: 500, business: { openOnArrival: 1 }, emergency: { facilities: 1 } }),
        candidate({ id: 'both', timeSeconds: 800, business: { openOnArrival: 6 }, emergency: { facilities: 4 } }),
      ],
    });
    assert.equal(ranked.bestOpenId, 'both');
    assert.equal(ranked.emergencyAccessId, null, 'the same route is not offered under two labels');
  });

  it('explains why an alternative takes longer and states its window', () => {
    const ranked = rankRouteOptions({
      candidates: [fastest, open, parking],
      closingSoonMinutes: 45,
    });
    assert.equal(ranked.closingSoonMinutes, 45);
    assert.match(ranked.explanation.join(' '), /2 min more than the fastest route/);
    assert.match(ranked.limitations.join(' '), /not a safety guarantee/i);
  });

  it('returns no options for an empty candidate list', () => {
    const ranked = rankRouteOptions({ candidates: [] });
    assert.equal(ranked.fastestId, null);
    assert.equal(ranked.options.length, 0);
  });
});
