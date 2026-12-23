/**
 * "Safer Route Estimate" — a transparent, versioned score with an explicit
 * refusal state.
 *
 * WHAT THIS IS NOT
 * It is not a crime prediction, not a crowd measurement and not a guarantee. It
 * only summarises what mapped data says about a corridor: are emergency
 * facilities mapped near it, are public places mapped along it, is any of that
 * reported open at the chosen time, and how much of the route is covered by
 * mapped data at all.
 *
 * THE HONESTY RULES THIS MODULE ENFORCES
 *  1. No data is not bad data. A route through a thinly mapped area scores
 *     `insufficient_data`, never 0 — otherwise rural routes would look dangerous
 *     purely because nobody has mapped them.
 *  2. Every component reports where its numbers came from and whether it was
 *     available. Missing components are excluded from the weighted mean instead
 *     of being silently counted as zero.
 *  3. The score is only returned with its coverage, confidence and limitations,
 *     so the UI can show "why" and not just a number.
 *  4. The algorithm is versioned. A stored comparison is only valid for the
 *     version that produced it.
 *  5. Shop density is never called proof of safety; an open shop is never called
 *     staffed or safe. Those limitations ship with the score.
 *
 * Sources used here: OpenStreetMap (community-mapped facilities, shops, transit
 * stops and their `opening_hours` tags). The time component comes from parsing
 * those tags, never from invented traffic or incident data.
 */

import { isReportedOpen } from './opening-hours.js';

export const SAFETY_SCORE_VERSION = '1.0.0';

/** Component weights (only used for available components, then renormalised). */
export const SAFETY_COMPONENTS = Object.freeze([
  { id: 'emergency_access', weight: 30, label: 'Mapped emergency facilities nearby' },
  { id: 'open_activity', weight: 25, label: 'Public places reported open at this time' },
  { id: 'transit_access', weight: 15, label: 'Mapped transit access' },
  { id: 'mapped_coverage', weight: 15, label: 'Route covered by mapped places' },
  { id: 'lighting', weight: 15, label: 'Mapped street lighting' },
]);

const EARTH_RADIUS_M = 6_371_000;
const SAMPLE_SPACING_M = 250;
const MAX_SAMPLES = 40;

/** Below this share of mapped coverage the estimate is refused. */
const MIN_COVERAGE = 0.5;
/** Below this share of available weight the estimate is refused. */
const MIN_AVAILABLE_WEIGHT = 50;

export function haversineMeters(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Sample a route geometry roughly every `spacingMeters`, bounded so a 200 km
 * drive does not turn into 800 Overpass-distance calculations.
 */
export function sampleRoute(geometry, { spacingMeters = SAMPLE_SPACING_M, maxSamples = MAX_SAMPLES } = {}) {
  const points = (Array.isArray(geometry) ? geometry : [])
    .map((point) => (Array.isArray(point) ? { latitude: Number(point[0]), longitude: Number(point[1]) } : point))
    .filter((p) => Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude));
  if (points.length === 0) return [];

  const step = Math.max(1, Math.ceil(points.length / maxSamples));
  const samples = [];
  let travelled = 0;
  for (let i = 0; i < points.length; i += 1) {
    if (i > 0) travelled += haversineMeters(points[i - 1], points[i]);
    const isEndpoint = i === 0 || i === points.length - 1;
    if (isEndpoint || i % step === 0 || travelled >= spacingMeters) {
      samples.push(points[i]);
      travelled = 0;
    }
  }
  return samples.slice(0, maxSamples);
}

function pointNear(samples, target, radiusMeters) {
  return samples.some((sample) => haversineMeters(sample, target) <= radiusMeters);
}

function fractionOf(count, total) {
  return total === 0 ? 0 : Math.min(1, count / total);
}

/**
 * @param {object} input
 * @param {{geometry:Array, distanceMeters:number, timeSeconds:number}} input.route
 * @param {Array<{latitude:number, longitude:number, category:string}>} [input.facilities]
 * @param {Array<{latitude:number, longitude:number, opening?:{state:string}|null}>} [input.places]
 * @param {Date|number|string} [input.departure]
 * @param {string} [input.timeZone]
 * @param {() => number} [input.now]
 */
export function scoreRoute({
  route,
  facilities = [],
  places = [],
  departure,
  timeZone = 'Asia/Kolkata',
  now = () => Date.now(),
} = {}) {
  const samples = sampleRoute(route?.geometry ?? []);
  const computedAt = new Date(now()).toISOString();
  const departureAt = departure ? new Date(departure) : new Date(now());

  const base = {
    version: SAFETY_SCORE_VERSION,
    departure: {
      at: Number.isNaN(departureAt.getTime()) ? computedAt : departureAt.toISOString(),
      timeZone,
    },
    computedAt,
    sampleCount: samples.length,
    disclaimer:
      'An estimate from OpenStreetMap community data, not a safety guarantee. Missing data is not evidence ' +
      'of danger, and mapped activity is not proof that people are present.',
  };

  if (samples.length < 2) {
    return {
      ...base,
      state: 'insufficient_data',
      score: null,
      confidence: 'none',
      coverage: { ratio: 0, minRequired: MIN_COVERAGE },
      components: [],
      limitations: ['The route geometry was too short or unavailable to evaluate.'],
    };
  }

  // Facilities arrive from the place layer with a `categories` array; older callers
  // pass a single `category`. Both are honoured, because reading only one of them
  // silently emptied this indicator on real data.
  const categoriesOf = (entry) => {
    if (Array.isArray(entry?.categories)) return entry.categories.map(String);
    return entry?.category ? [String(entry.category)] : [];
  };
  // The place layer groups police/hospital/pharmacy/clinic as `emergency`; older
  // callers pass the specific tag. Accepting only the specific names silently
  // dropped the 30-point indicator on every real Overpass result.
  const emergency = facilities.filter((f) =>
    categoriesOf(f).some((category) =>
      ['emergency', 'police', 'hospital', 'pharmacy', 'clinic'].includes(category),
    ),
  );
  const transit = facilities.filter((f) => categoriesOf(f).includes('transit'));
  const allMapped = [...facilities, ...places].filter(
    (p) => Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude),
  );

  const emergencySamples = samples.filter((s) => emergency.some((f) => haversineMeters(s, f) <= 1200)).length;
  const coverageSamples = samples.filter((s) => allMapped.some((p) => haversineMeters(s, p) <= 500)).length;

  const placesWithHours = places.filter((p) => p?.opening && p.opening.state !== 'unknown');
  // "Closing soon" is still open at the evaluated time, so it counts; excluding
  // it would quietly punish a route for a shop that is open right now.
  const openPlaces = places.filter((p) => isReportedOpen(p?.opening?.state));
  const closingSoonCount = openPlaces.filter((p) => p.opening.state === 'closing-soon').length;
  const openSamples = samples.filter((s) => openPlaces.some((p) => haversineMeters(s, p) <= 300)).length;

  const transitSamples = samples.filter((s) => transit.some((t) => haversineMeters(s, t) <= 600)).length;

  const coverageRatio = fractionOf(coverageSamples, samples.length);
  const placesWithUnknownHours = places.length - placesWithHours.length;

  const components = [
    {
      id: 'emergency_access',
      available: emergency.length > 0,
      value: fractionOf(emergencySamples, samples.length),
      dataSources: ['OpenStreetMap: amenity=police|hospital|pharmacy'],
      explanation:
        emergency.length === 0
          ? 'No emergency facility is mapped within 1.2 km of this route, so this indicator is unavailable rather than scored as zero.'
          : `${emergencySamples} of ${samples.length} route samples have a mapped police station, hospital or pharmacy within 1.2 km.`,
    },
    {
      id: 'open_activity',
      available: placesWithHours.length > 0,
      value: fractionOf(openSamples, samples.length),
      dataSources: ['OpenStreetMap: opening_hours on mapped shops and public places'],
      explanation:
        placesWithHours.length === 0
          ? 'No mapped place on this route publishes opening hours, so "open at this time" cannot be scored.'
          : `${openPlaces.length} of ${places.length} mapped places are reported open at ${departureAt.toISOString()} in ${timeZone}` +
            (closingSoonCount > 0 ? ` (${closingSoonCount} closing soon)` : '') +
            `; ${placesWithUnknownHours} have unknown or unsupported hours.`,
    },
    {
      id: 'transit_access',
      available: transit.length > 0,
      value: fractionOf(transitSamples, samples.length),
      dataSources: ['OpenStreetMap: railway=station, amenity=bus_station, public_transport'],
      explanation:
        transit.length === 0
          ? 'No transit stop is mapped near this route.'
          : `${transitSamples} of ${samples.length} route samples are within 600 m of a mapped transit stop.`,
    },
    {
      id: 'mapped_coverage',
      available: coverageSamples > 0,
      value: coverageRatio,
      dataSources: ['OpenStreetMap: mapped facilities and public places'],
      explanation: `${coverageSamples} of ${samples.length} route samples have any mapped place or facility within 500 m.`,
    },
    {
      id: 'lighting',
      available: false,
      value: null,
      dataSources: ['No street-lighting dataset is connected to this deployment'],
      explanation:
        'Street lighting is not available: OpenStreetMap `lit` tags are too sparse to score, and no lighting ' +
        'dataset is connected. This indicator is excluded, not assumed.',
    },
  ].map((component) => {
    const meta = SAFETY_COMPONENTS.find((c) => c.id === component.id);
    return {
      ...component,
      label: meta.label,
      weight: meta.weight,
      points: component.available && component.value !== null ? Math.round(component.value * meta.weight * 10) / 10 : null,
    };
  });

  const available = components.filter((c) => c.available && c.value !== null);
  const availableWeight = available.reduce((sum, c) => sum + c.weight, 0);
  const weighted = available.reduce((sum, c) => sum + c.weight * c.value, 0);
  const rawScore = availableWeight > 0 ? Math.round((weighted / availableWeight) * 100) : null;

  const limitations = [
    'Based on OpenStreetMap community data, which is incomplete in many areas; absence of mapped facilities is not evidence of danger.',
    'Shop density and open hours are not proof of staffing, CCTV, lighting or that anyone would help.',
    'Street lighting could not be evaluated in this deployment.',
    'Reported opening hours may be out of date; the label reflects the tag, not a live check.',
  ];

  const insufficientReasons = [];
  if (coverageRatio < MIN_COVERAGE) {
    insufficientReasons.push(
      `Only ${Math.round(coverageRatio * 100)}% of the route has mapped places within 500 m (needs ${Math.round(
        MIN_COVERAGE * 100,
      )}%).`,
    );
  }
  if (availableWeight < MIN_AVAILABLE_WEIGHT) {
    insufficientReasons.push(
      `Only ${availableWeight} of ${SAFETY_COMPONENTS.reduce((s, c) => s + c.weight, 0)} indicator weight has data.`,
    );
  }

  const confidence =
    availableWeight >= 70 && coverageRatio >= 0.8 ? 'medium' : availableWeight >= MIN_AVAILABLE_WEIGHT ? 'low' : 'none';

  if (insufficientReasons.length > 0 || rawScore === null) {
    return {
      ...base,
      state: 'insufficient_data',
      score: null,
      confidence: 'none',
      coverage: { ratio: Number(coverageRatio.toFixed(3)), minRequired: MIN_COVERAGE },
      availableWeight,
      components,
      limitations: [...limitations, ...insufficientReasons],
    };
  }

  return {
    ...base,
    state: 'ok',
    score: Math.max(0, Math.min(100, rawScore)),
    confidence,
    coverage: { ratio: Number(coverageRatio.toFixed(3)), minRequired: MIN_COVERAGE },
    availableWeight,
    components,
    limitations,
  };
}

/**
 * Choose the three route options from real candidates.
 *
 * The provider (Geoapify) has no documented "give me alternatives" parameter, so
 * candidates come from separate documented requests with different preferences
 * and are only offered when their geometry actually differs. This function never
 * invents a route, and `available: false` is a valid answer.
 */
export function chooseRoutes({ candidates = [], mode = 'walk' } = {}) {
  const scored = candidates.filter((c) => c && Number.isFinite(c.timeSeconds));
  if (scored.length === 0) {
    return {
      fastestId: null,
      saferId: null,
      balancedId: null,
      alternativesAvailable: false,
      explanation: 'No route was returned, so no option can be offered.',
    };
  }

  const fastest = scored.reduce((best, c) => (c.timeSeconds < best.timeSeconds ? c : best), scored[0]);
  const evaluated = scored.filter((c) => c.safety?.state === 'ok' && Number.isFinite(c.safety.score));

  const explanation = [];
  let safer = null;
  let balanced = null;

  if (evaluated.length === 0) {
    explanation.push(
      'No candidate route had enough mapped data for a Safer Route Estimate, so only the fastest route is offered.',
    );
  } else {
    safer = evaluated.reduce(
      (best, c) => (c.safety.score > best.safety.score ? c : best),
      evaluated[0],
    );
    const times = evaluated.map((c) => c.timeSeconds);
    const minTime = Math.min(...times);
    const maxTime = Math.max(...times);
    const span = maxTime - minTime;
    const utility = (c) => {
      const timeScore = span === 0 ? 1 : (maxTime - c.timeSeconds) / span;
      return 0.55 * (c.safety.score / 100) + 0.45 * timeScore;
    };
    balanced = evaluated.reduce((best, c) => (utility(c) > utility(best) ? c : best), evaluated[0]);

    if (safer.id !== fastest.id) {
      explanation.push(
        `Safer estimate: route ${safer.id} scores ${safer.safety.score}/100 versus ${fastest.safety?.score ?? 'n/a'} for the fastest, and takes ${Math.round(
          (safer.timeSeconds - fastest.timeSeconds) / 60,
        )} min longer.`,
      );
    } else {
      explanation.push('The fastest route also has the highest mapped-safety estimate among the candidates.');
    }
  }

  return {
    fastestId: fastest.id,
    saferId: safer?.id ?? null,
    balancedId: balanced?.id ?? null,
    alternativesAvailable: scored.length > 1,
    mode,
    explanation,
  };
}
