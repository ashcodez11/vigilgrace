/**
 * Typed client for the backend's /geo endpoints.
 *
 * The phone never talks to Geoapify or Overpass directly: routing and geocoding
 * are proxied by the backend so the metered key stays server-side, and the
 * place/safety data is assembled once, consistently, on the server.
 *
 * HONESTY RULES THIS CLIENT ENFORCES
 *  - A missing provider key is a refusal (`503 geo-not-configured`), surfaced to
 *    the caller, never turned into an empty result list.
 *  - A cached answer keeps its original `generatedAt`, so the UI can say "cached
 *    at 14:02" instead of presenting a five-minute-old route as live.
 *  - Nothing is invented on failure: the caller receives the typed `ApiError`
 *    code and decides what to show.
 *
 * Privacy: requests carry origin/destination coordinates for one query. The
 * backend caches them briefly and stores no location history; this client keeps
 * no history either.
 */

import { toCoordParam } from '@/core/geo/route-plan';

import { ApiError, apiFetch } from './api';
import { getSessionToken } from './session';

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

export type TravelMode = 'walk' | 'drive';

export interface ProviderCapability {
  configured: boolean;
  provider: string | null;
  detail: string;
  modes?: TravelMode[];
}

export interface GeoStatus {
  geocoding: ProviderCapability;
  routing: ProviderCapability;
  places: ProviderCapability;
  defaultTimeZone: string;
  safetyScoreVersion: string;
  checkedAt: string;
  notes: string[];
}

export interface Destination {
  id: string;
  name: string;
  formatted: string | null;
  latitude: number;
  longitude: number;
  city: string | null;
  countryCode: string | null;
}

export interface SearchResponse {
  results: Destination[];
  provider: string;
  query: string;
  cached: boolean;
  generatedAt: string;
  attribution: string;
}

/**
 * Reported opening state. `unknown` is a real answer, not "closed", and
 * `closing-soon` is still open — it means the published schedule ends within the
 * configured window (default 30 min) of the evaluated time.
 */
export interface OpeningStatus {
  state: 'open' | 'closing-soon' | 'closed' | 'unknown';
  reason: string;
  confidence: 'tagged' | 'unknown';
  timeZone: string;
  localTime: string | null;
  spec: string | null;
  /** Minutes until the published close, when the schedule allows computing it. */
  minutesUntilClose?: number | null;
  /** Local HH:MM at which the place is published to close. */
  closesAt?: string | null;
}

export interface NearbyPlace {
  id: string;
  name: string | null;
  type: string;
  categories: ('emergency' | 'transit' | 'shop' | 'food' | 'public' | string)[];
  latitude: number;
  longitude: number;
  distanceFromRouteMeters: number | null;
  address: string | null;
  openingHours: string | null;
  opening: OpeningStatus | null;
  phone: string | null;
  website: string | null;
  wheelchair: string | null;
  source: 'openstreetmap';
  osmType: string;
  osmId: number;
  verified: false;
}

export interface SafetyComponent {
  id: string;
  label: string;
  available: boolean;
  value: number | null;
  weight: number;
  points: number | null;
  explanation: string;
  dataSources: string[];
}

export interface RouteSafety {
  version: string;
  state: 'ok' | 'insufficient_data';
  score: number | null;
  confidence: 'none' | 'low' | 'medium';
  coverage: { ratio: number; minRequired: number };
  availableWeight?: number;
  sampleCount: number;
  departure: { at: string; timeZone: string };
  computedAt: string;
  components: SafetyComponent[];
  limitations: string[];
  disclaimer: string;
}

/** Mapped-business evidence for one candidate, at that route's arrival time. */
export interface RouteBusinessEvidence {
  mapped: number;
  hoursKnown: number;
  openOnArrival: number;
  closingSoon: number;
  closedOnArrival: number;
  unknownHours: number;
  earliestCloseMinutes: number | null;
  hoursCoverage: number;
}

/** Mapped emergency facilities near one candidate. */
export interface RouteEmergencyEvidence {
  facilities: number;
  nearestMeters: number | null;
  /** False means "none mapped nearby", never "there are none". */
  mapped: boolean;
  dataSource: string;
}

/**
 * Vehicle access is reported as separate facts. A returned driving route is not
 * the same as mapped vehicle-accessible roads, which is not the same as live
 * traffic, which is not the same as a vehicle actually being nearby.
 */
export interface VehicleAccess {
  mode: TravelMode;
  routeAvailable: boolean;
  routeKind: string;
  mappedRoadAccess: 'unknown' | 'available';
  liveTraffic: string | null;
  liveTrafficState: 'available' | 'not-configured';
  emergencyVehicleDetected: boolean;
  detail: string;
}

export interface RouteCandidate {
  id: string;
  providerType: string;
  mode: TravelMode;
  distanceMeters: number;
  timeSeconds: number;
  /** `[latitude, longitude]` pairs, already normalised by the backend. */
  geometry: [number, number][];
  legs: number;
  /** ISO instant: departure + this candidate's travel time. */
  arrivalAt?: string;
  business?: RouteBusinessEvidence;
  emergency?: RouteEmergencyEvidence;
  vehicleAccess?: VehicleAccess;
  safety: RouteSafety;
}

export type RouteRole = 'fastest' | 'best-open' | 'emergency-access' | 'safer' | 'balanced' | 'alternative';

export interface RouteSelection {
  fastestId: string | null;
  saferId: string | null;
  balancedId: string | null;
  /** Route with the most mapped businesses open at its own arrival time. */
  bestOpenId?: string | null;
  /** Route with the most mapped emergency facilities near it. */
  emergencyAccessId?: string | null;
  routeOptions?: { role: RouteRole; id: string }[];
  routeOptionVersion?: string;
  closingSoonMinutes?: number;
  vehicle?: VehicleAccess;
  alternativesAvailable: boolean;
  explanation: string[];
  limitations?: string[];
}

export interface RoutePlan {
  origin: GeoPoint;
  destination: GeoPoint;
  mode: TravelMode;
  departure: { at: string; timeZone: string };
  candidates: RouteCandidate[];
  selection: RouteSelection;
  places: NearbyPlace[];
  providers: {
    routing: { provider: string; alternativesGuaranteed: boolean };
    /** Present only when a live traffic provider is configured (never inferred). */
    traffic?: { configured: boolean; provider: string | null };
    places: { provider: string } | null;
  };
  /** Metadata for the ranking: version, closing-soon window, retrieval time. */
  routeOptions?: {
    version: string;
    closingSoonMinutes: number;
    dataRetrievedAt: string;
    liveTraffic: { configured: boolean; provider: string | null };
  };
  /**
   * Set when the place layer failed. `retryAfterSeconds` is the server's own
   * cooldown (the public Overpass instance is shared and can be at capacity).
   */
  placesError: { code: string; message: string; retryAfterSeconds?: number } | null;
  /** True when routes are real but the safety estimate had no place data. */
  degraded?: boolean;
  limitations: string[];
  cached: boolean;
  generatedAt: string;
  attribution: string;
}

export interface RouteQuery {
  from: GeoPoint;
  to: GeoPoint;
  mode: TravelMode;
  /** ISO-8601 instant; the backend evaluates opening hours at this moment. */
  at?: string;
  timeZone?: string;
  radiusMeters?: number;
  /** Ask the backend to skip its short-lived cache for this one request. */
  refresh?: boolean;
  signal?: AbortSignal;
}

/**
 * Formatting, departure and GeoJSON helpers are pure functions in
 * src/core/geo/route-plan.ts; re-exported here so callers have one import.
 */
export {
  candidateRole,
  formatDistance,
  formatDuration,
  isStale,
  parseLocalDateTime,
  placesToGeoJson,
  resolveDeparture,
  routesToGeoJson,
  toCoordParam,
  type DepartureChoice,
} from '@/core/geo/route-plan';

export class GeoQuotaError extends Error {
  constructor() {
    super('The map provider quota is exhausted, so no fresh route is available right now.');
    this.name = 'GeoQuotaError';
  }
}

export class GeoNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeoNotConfiguredError';
  }
}

/**
 * The backend refused the request because the session is missing or no longer
 * valid (HTTP 401/403). This is the ONLY map failure that may point the user at
 * signing in: timeouts, provider errors and network failures must never do so.
 */
export class GeoSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GeoSessionError';
  }
}

/** True only for a genuine session refusal. */
export function isSessionError(error: unknown): boolean {
  return error instanceof GeoSessionError;
}

/**
 * Turn a backend geo failure into a message the UI can show without pretending
 * anything worked. Unknown failures keep the backend's own wording.
 */
export function describeGeoError(error: unknown): string {
  if (error instanceof GeoNotConfiguredError) return error.message;
  if (error instanceof GeoQuotaError) return error.message;
  if (error instanceof GeoSessionError) return error.message;
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'geo-not-configured':
        return 'Map routing is not configured on the server (GEOAPIFY_API_KEY is missing), so no route can be calculated.';
      case 'geo-invalid-key':
        return 'The server\'s map provider key was rejected. Fix GEOAPIFY_API_KEY on the backend.';
      case 'geo-quota-exceeded':
      case 'places-rate-limited':
        return 'The map provider quota or rate limit was reached. Try again later.';
      case 'geo-provider-timeout':
      case 'places-timeout':
        return 'The map provider did not answer in time. Try again.';
      case 'places-at-capacity':
        return 'OpenStreetMap is at capacity right now, so nearby places could not be loaded. Routes are unaffected; try again in a minute.';
      case 'places-paused':
        return 'Place data is paused briefly after OpenStreetMap refused repeated requests. Try again in a minute.';
      case 'places-unavailable':
        return 'OpenStreetMap rejected the place request, so nearby places could not be loaded.';
      case 'places-unreachable':
        return 'OpenStreetMap could not be reached, so nearby places could not be loaded. Check the connection and try again.';
      case 'geo-unsupported-mode':
        return error.message;
      default:
        return error.message;
    }
  }
  if (error instanceof Error && error.name === 'AbortError') return 'The request was cancelled.';
  return 'The map request failed. Check the connection and try again.';
}

/** Wrap the typed refusals so callers can distinguish them without string matching. */
function translateError(error: unknown): never {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      throw new GeoSessionError(
        'Your session is no longer valid, so the map request was refused. Sign in again to search ' +
          'destinations and calculate routes.',
      );
    }
    if (error.code === 'geo-quota-exceeded' || error.code === 'places-rate-limited') {
      throw new GeoQuotaError();
    }
    if (error.code === 'geo-not-configured' || error.code === 'geo-invalid-key') {
      throw new GeoNotConfiguredError(describeGeoError(error));
    }
  }
  throw error;
}

export async function fetchGeoStatus(): Promise<GeoStatus> {
  return apiFetch<GeoStatus>('/geo/status', { timeoutMs: 8000 });
}

export async function searchDestinations(
  query: string,
  options: { bias?: GeoPoint; limit?: number; signal?: AbortSignal } = {},
): Promise<SearchResponse> {
  const text = query.trim();
  if (text.length < 2) {
    throw new Error('Enter at least two characters to search.');
  }
  const params = new URLSearchParams({ q: text, limit: String(options.limit ?? 5) });
  if (options.bias) {
    params.set('biasLat', options.bias.latitude.toFixed(5));
    params.set('biasLon', options.bias.longitude.toFixed(5));
  }
  try {
    return await apiFetch<SearchResponse>(`/geo/search?${params.toString()}`, {
      // /geo/* is authenticated: without this header every search from a signed-in
      // user was refused with 401 and read as "please sign in".
      token: await getSessionToken(),
      signal: options.signal,
      timeoutMs: 12_000,
    });
  } catch (error) {
    translateError(error);
  }
}

export async function fetchNearbyPlaces(
  center: GeoPoint,
  options: { radiusMeters?: number; at?: string; timeZone?: string; signal?: AbortSignal } = {},
): Promise<{ places: NearbyPlace[]; cached: boolean; generatedAt: string; note: string }> {
  const params = new URLSearchParams({
    lat: center.latitude.toFixed(6),
    lon: center.longitude.toFixed(6),
    radius: String(Math.round(options.radiusMeters ?? 800)),
  });
  if (options.at) params.set('at', options.at);
  if (options.timeZone) params.set('timeZone', options.timeZone);
  try {
    return await apiFetch(`/geo/places?${params.toString()}`, {
      token: await getSessionToken(),
      signal: options.signal,
      timeoutMs: 20_000,
    });
  } catch (error) {
    translateError(error);
  }
}

export async function fetchRoutePlan(query: RouteQuery): Promise<RoutePlan> {
  const params = new URLSearchParams({
    from: toCoordParam(query.from),
    to: toCoordParam(query.to),
    mode: query.mode,
  });
  if (query.at) params.set('at', query.at);
  if (query.timeZone) params.set('timeZone', query.timeZone);
  if (query.radiusMeters) params.set('radius', String(Math.round(query.radiusMeters)));
  if (query.refresh) params.set('refresh', '1');

  try {
    return await apiFetch<RoutePlan>(`/geo/route?${params.toString()}`, {
      token: await getSessionToken(),
      signal: query.signal,
      // The server caps routing at 10 s per preference and the whole place lookup
      // (including one fallback attempt) at 24 s, so this stays above that worst case.
      timeoutMs: 50_000,
    });
  } catch (error) {
    translateError(error);
  }
}

