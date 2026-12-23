/**
 * Route alternatives: open businesses, emergency access, and vehicle access.
 *
 * WHAT THESE OPTIONS ARE
 * Three *documented* comparisons between the real candidate routes the provider
 * returned:
 *   fastest          — lowest travel time. Always present when a route exists.
 *   best-open        — the route with the most mapped businesses reported open at
 *                      that route's own estimated arrival time, preferring the
 *                      ones that stay open longest.
 *   emergency-access — the route with the most mapped emergency facilities near
 *                      it (police, hospital, pharmacy/clinic), using the place
 *                      layer's own distances.
 *
 * WHAT THEY ARE NOT
 *  - Not safety guarantees, and not a crime, crowd, lighting or staffing signal.
 *  - An open shop is not "staffed", "busy", "welcoming" or "safe"; the tag is
 *    only a published schedule. A place with no `opening_hours` is `unknown`, not
 *    closed and not dangerous.
 *  - Absence of a mapped emergency facility is not evidence that none exists.
 *  - "Vehicle access" here means a driving route was returnable plus whatever the
 *    routing provider actually reported. This deployment has no live-traffic
 *    feed and detects no vehicles, so those stay explicitly unavailable.
 *
 * Every option carries the evidence that produced it, or is omitted with a
 * reason. Identical routes are never relabelled to fill three slots: a role is
 * only assigned to a candidate that is not already carrying another role.
 */

import { isReportedOpen } from './opening-hours.js';

export const ROUTE_OPTION_VERSION = '1.0.0';

const EMERGENCY_CATEGORIES = ['emergency', 'police', 'hospital', 'pharmacy', 'clinic'];

function categoriesOf(place) {
  if (Array.isArray(place?.categories)) return place.categories.map(String);
  return place?.category ? [String(place.category)] : [];
}

/**
 * Business picture for one candidate route.
 *
 * `places` must already have been evaluated at THAT route's arrival time; this
 * function only counts, so the arrival-time logic lives in one place (geo.js).
 */
export function summarizeBusiness(places = []) {
  const mapped = places.length;
  let hoursKnown = 0;
  let openOnArrival = 0;
  let closingSoon = 0;
  let closedOnArrival = 0;
  let earliestCloseMinutes = null;

  for (const place of places) {
    const opening = place?.opening;
    if (!opening || opening.state === 'unknown') continue;
    hoursKnown += 1;
    if (isReportedOpen(opening.state)) {
      openOnArrival += 1;
      if (opening.state === 'closing-soon') closingSoon += 1;
      if (Number.isFinite(opening.minutesUntilClose)) {
        earliestCloseMinutes =
          earliestCloseMinutes === null
            ? opening.minutesUntilClose
            : Math.min(earliestCloseMinutes, opening.minutesUntilClose);
      }
    } else if (opening.state === 'closed') {
      closedOnArrival += 1;
    }
  }

  return {
    mapped,
    hoursKnown,
    openOnArrival,
    closingSoon,
    closedOnArrival,
    unknownHours: mapped - hoursKnown,
    earliestCloseMinutes,
    /** Share of mapped places whose published hours are known (evidence, not quality). */
    hoursCoverage: mapped === 0 ? 0 : Number((hoursKnown / mapped).toFixed(3)),
  };
}

/** Emergency picture for one candidate route, from mapped facilities only. */
export function summarizeEmergency(places = []) {
  const facilities = places.filter((place) =>
    categoriesOf(place).some((category) => EMERGENCY_CATEGORIES.includes(category)),
  );
  const distances = facilities
    .map((place) => place.distanceFromRouteMeters)
    .filter((value) => Number.isFinite(value));
  return {
    facilities: facilities.length,
    nearestMeters: distances.length > 0 ? Math.min(...distances) : null,
    /** False means "we found none nearby", never "there are none". */
    mapped: facilities.length > 0,
    dataSource: 'OpenStreetMap: amenity=police|hospital|pharmacy|clinic',
  };
}

/**
 * Vehicle-access states, kept deliberately separate.
 *
 * `mappedRoadAccess` is `unknown` because the routing provider's response used
 * here carries no road-access tags; claiming "vehicle-accessible roads" from it
 * would be invented data. A returned driving route is a weaker, honest fact.
 */
export function vehicleAccess({ mode, liveTraffic = null } = {}) {
  const trafficConfigured = Boolean(liveTraffic?.configured);
  return {
    mode,
    routeAvailable: mode === 'drive' || mode === 'walk',
    routeKind: mode === 'drive' ? 'driving-route-returned' : 'walking-route-returned',
    mappedRoadAccess: 'unknown',
    liveTraffic: trafficConfigured ? liveTraffic.provider ?? 'configured' : null,
    liveTrafficState: trafficConfigured ? 'available' : 'not-configured',
    emergencyVehicleDetected: false,
    detail:
      mode === 'drive'
        ? 'A driving route was returned by the routing provider. The response does not include road-access tags, so ' +
          'vehicle-accessible road mapping is unknown, and no live traffic or vehicle detection is configured.'
        : 'A walking route was returned by the routing provider. Vehicle access is not evaluated for walking routes; ' +
          'no live traffic or vehicle detection is configured.',
  };
}

function fastestOf(candidates) {
  return candidates.reduce((best, c) => (c.timeSeconds < best.timeSeconds ? c : best), candidates[0]);
}

function minutesLonger(candidate, fastest) {
  return Math.round((candidate.timeSeconds - fastest.timeSeconds) / 60);
}

/**
 * Choose the route roles from real candidates.
 *
 * Deterministic tie-breaks: more open businesses, then fewer closing-soon, then
 * shorter travel time, then the provider's own order. Deterministic output
 * matters because the same request must not relabel routes between refreshes.
 */
export function rankRouteOptions({
  candidates = [],
  mode = 'walk',
  closingSoonMinutes = 30,
  liveTraffic = null,
} = {}) {
  const usable = candidates.filter((c) => c && Number.isFinite(c.timeSeconds));
  if (usable.length === 0) {
    return {
      version: ROUTE_OPTION_VERSION,
      fastestId: null,
      bestOpenId: null,
      emergencyAccessId: null,
      options: [],
      explanation: ['No route was returned, so no alternative can be offered.'],
      limitations: [],
    };
  }

  const fastest = fastestOf(usable);
  const assigned = new Map([[fastest.id, 'fastest']]);
  const explanation = [];
  const limitations = [];

  const withBusiness = usable.filter((c) => (c.business?.hoursKnown ?? 0) > 0);
  const openCandidates = usable.filter((c) => (c.business?.openOnArrival ?? 0) > 0);

  let bestOpen = null;
  if (openCandidates.length === 0) {
    explanation.push(
      withBusiness.length === 0
        ? 'No mapped place near these routes publishes opening hours, so no “open businesses” alternative is claimed.'
        : 'Published hours say every mapped place near these routes is closed at the estimated arrival time, so no open-business alternative is claimed.',
    );
  } else {
    const sorted = [...openCandidates].sort((a, b) => {
      const openDiff = (b.business?.openOnArrival ?? 0) - (a.business?.openOnArrival ?? 0);
      if (openDiff !== 0) return openDiff;
      const soonDiff = (a.business?.closingSoon ?? 0) - (b.business?.closingSoon ?? 0);
      if (soonDiff !== 0) return soonDiff;
      return a.timeSeconds - b.timeSeconds;
    });
    const winner = sorted[0];
    if (winner.id === fastest.id) {
      explanation.push(
        `The fastest route is also the best-supported one for open businesses (${winner.business.openOnArrival} mapped ` +
          `business(es) reported open at arrival), so no separate open-business route is offered.`,
      );
    } else {
      bestOpen = winner;
      assigned.set(winner.id, 'best-open');
    }
  }

  const emergencyCandidates = usable.filter((c) => (c.emergency?.facilities ?? 0) > 0);
  let emergencyAccess = null;
  if (emergencyCandidates.length === 0) {
    explanation.push(
      'No mapped police station, hospital or pharmacy was found near any candidate route, so an emergency-access ' +
        'alternative would have no evidence behind it. That is a mapping gap, not proof of danger.',
    );
  } else {
    const sorted = [...emergencyCandidates].sort((a, b) => {
      const facilityDiff = (b.emergency?.facilities ?? 0) - (a.emergency?.facilities ?? 0);
      if (facilityDiff !== 0) return facilityDiff;
      return a.timeSeconds - b.timeSeconds;
    });
    const winner = sorted.find((c) => !assigned.has(c.id));
    const fastestFacilities = fastest.emergency?.facilities ?? 0;
    if (!winner) {
      explanation.push(
        'The route with the most mapped emergency facilities is already offered under another label, so it is not ' +
          'repeated as an emergency-access option.',
      );
    } else if ((winner.emergency?.facilities ?? 0) <= fastestFacilities) {
      explanation.push(
        `No candidate has more mapped emergency facilities than the fastest route (${fastestFacilities}), so the ` +
          'fastest route is already the emergency-access option and is not duplicated.',
      );
    } else {
      emergencyAccess = winner;
      assigned.set(winner.id, 'emergency-access');
    }
  }

  if (bestOpen) {
    explanation.push(
      `Open-business option: route ${bestOpen.id} has ${bestOpen.business.openOnArrival} mapped business(es) reported ` +
        `open at its ${Math.round(bestOpen.timeSeconds / 60)} min arrival` +
        (bestOpen.business.closingSoon > 0
          ? `, ${bestOpen.business.closingSoon} of which close within ${closingSoonMinutes} min of arrival.`
          : '.'),
    );
  }
  if (emergencyAccess) {
    explanation.push(
      `Emergency-access option: route ${emergencyAccess.id} passes ${emergencyAccess.emergency.facilities} mapped ` +
        `emergency facilit${emergencyAccess.emergency.facilities === 1 ? 'y' : 'ies'} and takes ${minutesLonger(
          emergencyAccess,
          fastest,
        )} min more than the fastest route.`,
    );
  }

  limitations.push(
    'Open businesses are reported from published OpenStreetMap opening_hours, not from a live check. The tag does not ' +
      'mean a place is staffed, busy, lit, or that anyone would help.',
    'Mapped emergency facilities come from community data; a missing facility is a mapping gap, not evidence that none exists.',
    'Route indicators are not a safety guarantee.',
  );

  const options = [
    { role: 'fastest', id: fastest.id },
    ...(bestOpen ? [{ role: 'best-open', id: bestOpen.id }] : []),
    ...(emergencyAccess ? [{ role: 'emergency-access', id: emergencyAccess.id }] : []),
  ];

  return {
    version: ROUTE_OPTION_VERSION,
    fastestId: fastest.id,
    bestOpenId: bestOpen?.id ?? null,
    emergencyAccessId: emergencyAccess?.id ?? null,
    closingSoonMinutes,
    options,
    vehicle: vehicleAccess({ mode, liveTraffic }),
    explanation,
    limitations,
  };
}
