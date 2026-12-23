/**
 * Nearby Safe-Location discovery.
 *
 * WHERE THE DATA COMES FROM
 * The backend's `/geo/places` endpoint, not a direct Overpass call. The phone
 * used to POST its own Overpass query with a 6 s budget, which made this screen
 * fail whenever the shared public instance was saturated — and it duplicated the
 * corridor query, caching and circuit-breaker logic the backend already owns.
 * Going through `/geo/places` also means the request is authenticated like every
 * other map call, so a signed-in user is not told to sign in again.
 *
 * TRUTH IN LABELLING (normative)
 * - Results are OpenStreetMap community data: real mapped facilities nobody has
 *   inspected for us, so every result is `verified: false` and the UI must say
 *   "OpenStreetMap community data", never "verified safe location".
 * - There is deliberately NO fabricated fallback directory. On failure the
 *   service returns the most recent *real* cached answer (flagged stale) or an
 *   explicit typed error. A plausible fake police station is worse than none.
 * - Opening hours only come from OSM tags; `is24x7` is true only for a literal
 *   `24/7` tag, and nothing is inferred as "safe" from being mapped.
 * - Discovery never blocks SOS: the manual alert path must work with this
 *   service failing completely.
 */

import type { GeoLocationFix } from '@/core/types';

import { ApiError } from './api';
import {
  describeGeoError,
  fetchNearbyPlaces,
  isSessionError,
  type NearbyPlace,
} from './geo';

export type SafeLocationCategory = 'all' | 'police' | 'hospital' | 'pharmacy' | 'transit' | 'shelter';

export interface SafeLocation {
  id: string;
  name: string;
  category: 'police' | 'hospital' | 'pharmacy' | 'transit' | 'shelter';
  latitude: number;
  longitude: number;
  distanceMeters: number;
  address?: string;
  phone?: string;
  openingHours?: string;
  is24x7?: boolean;
  emergencyDepartment?: boolean;
  source: 'openstreetmap';
  /**
   * True only if a trusted authority attested the facility. Nothing in this
   * build has such an attestation, so this is always false — the field exists
   * so a future curated directory can set it without re-labelling old claims.
   */
  verified: boolean;
}

export interface DiscoveryOptions {
  radiusMeters?: number;
  categories?: SafeLocationCategory[];
  limit?: number;
  forceRefresh?: boolean;
}

export interface DiscoveryResult {
  locations: SafeLocation[];
  /** `cached-stale` = real data from a previous successful query, now expired. */
  source: 'openstreetmap' | 'cached' | 'cached-stale' | 'none';
  timestamp: number;
  isStale: boolean;
  error?: string;
}

/** The one network dependency, injectable so tests never touch a socket. */
export type PlacesFetcher = typeof fetchNearbyPlaces;

export interface DiscoveryDeps {
  fetchPlaces?: PlacesFetcher;
}

const cache = new Map<string, { result: DiscoveryResult; expiresAt: number }>();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

/** Test-only: drop memoised discoveries between suites. */
export function __clearSafeLocationCacheForTests(): void {
  cache.clear();
}

/** Haversine great-circle distance in meters. */
export function calculateDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371000; // Earth's mean radius in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

/** Format distance for the UI (e.g. "350 m" or "1.4 km"). */
export function formatDistance(meters: number): string {
  if (meters < 1000) {
    return `${meters} m`;
  }
  return `${(meters / 1000).toFixed(1)} km`;
}

/**
 * Classify a backend place from its OSM-derived type text.
 *
 * Anything unrecognised is dropped rather than defaulted into "shelter": a wrong
 * label on an emergency facility is harm, and the backend deliberately returns a
 * broader set of public places than this screen shows.
 */
export function classifyPlace(place: NearbyPlace): SafeLocation['category'] | null {
  const text = `${place.type} ${(place.categories ?? []).join(' ')}`.toLowerCase();
  if (/police/.test(text)) return 'police';
  if (/hospital|clinic|medical/.test(text)) return 'hospital';
  if (/pharmacy|chemist/.test(text)) return 'pharmacy';
  if (/transit|bus station|bus stop|railway|train station|station/.test(text)) return 'transit';
  if (/community|shelter|social facility|library|help/.test(text)) return 'shelter';
  return null;
}

/** Convert one backend place into the shape this screen renders. */
export function toSafeLocation(place: NearbyPlace, fix: GeoLocationFix): SafeLocation | null {
  const category = classifyPlace(place);
  if (!category) return null;
  const distanceMeters =
    place.distanceFromRouteMeters ??
    calculateDistanceMeters(fix.latitude, fix.longitude, place.latitude, place.longitude);
  return {
    id: place.id,
    name: place.name ?? place.type,
    category,
    latitude: place.latitude,
    longitude: place.longitude,
    distanceMeters,
    address: place.address ?? undefined,
    phone: place.phone ?? undefined,
    openingHours: place.openingHours ?? undefined,
    is24x7: place.openingHours === '24/7',
    emergencyDepartment: category === 'hospital' && /hospital/i.test(place.type),
    source: 'openstreetmap',
    // Community map data: mapped, not verified by anyone we trust.
    verified: false,
  };
}

function filterByCategories(locations: SafeLocation[], options: DiscoveryOptions): SafeLocation[] {
  if (!options.categories || options.categories.length === 0 || options.categories.includes('all')) {
    return locations;
  }
  return locations.filter((l) => options.categories!.includes(l.category));
}

/**
 * Discover real nearby emergency and safe locations around the user's fix.
 *
 * Never throws: every failure path returns a typed result with `error` set,
 * because the caller chain that matters (SOS) must not depend on this.
 */
export async function discoverSafeLocations(
  userFix: GeoLocationFix | null,
  options: DiscoveryOptions = {},
  deps: DiscoveryDeps = {},
): Promise<DiscoveryResult> {
  const radius = options.radiusMeters ?? 2500;
  const limit = options.limit ?? 20;
  const fetchPlaces = deps.fetchPlaces ?? fetchNearbyPlaces;

  if (!userFix) {
    return {
      locations: [],
      source: 'none',
      timestamp: Date.now(),
      isStale: false,
      error: 'Location unavailable — enable GPS to find nearby emergency facilities.',
    };
  }

  const cacheKey = `${userFix.latitude.toFixed(3)},${userFix.longitude.toFixed(3)},${radius}`;
  const cached = cache.get(cacheKey);
  const now = Date.now();
  if (!options.forceRefresh && cached && now < cached.expiresAt) {
    return {
      ...cached.result,
      locations: filterByCategories(cached.result.locations, options).slice(0, limit),
      source: 'cached',
    };
  }

  try {
    const response = await fetchPlaces(
      { latitude: userFix.latitude, longitude: userFix.longitude },
      { radiusMeters: radius },
    );

    const seen = new Set<string>();
    const parsed: SafeLocation[] = [];
    for (const place of response.places) {
      const item = toSafeLocation(place, userFix);
      if (!item || item.distanceMeters > radius) continue;
      const key = `${item.name.toLowerCase()}-${item.latitude.toFixed(3)}-${item.longitude.toFixed(3)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      parsed.push(item);
    }
    parsed.sort((a, b) => a.distanceMeters - b.distanceMeters);

    const result: DiscoveryResult = {
      locations: parsed,
      source: 'openstreetmap',
      timestamp: Date.parse(response.generatedAt) || Date.now(),
      isStale: false,
      // An empty list is a real answer ("nothing is mapped here"), not an error.
      error:
        parsed.length === 0
          ? 'No police stations, hospitals or other help points are mapped within this radius.'
          : undefined,
    };

    cache.set(cacheKey, { result, expiresAt: Date.now() + CACHE_TTL_MS });

    return {
      ...result,
      locations: filterByCategories(parsed, options).slice(0, limit),
    };
  } catch (error) {
    // Honest degradation: serve the last real data and flag it, or say exactly
    // why nothing could be loaded. No invented facilities, ever.
    const reason = failureReason(error);
    if (cached) {
      return {
        ...cached.result,
        locations: filterByCategories(cached.result.locations, options).slice(0, limit),
        source: 'cached-stale',
        isStale: true,
        timestamp: cached.result.timestamp,
        error: `Live data unavailable (${reason}). Showing the last known facilities.`,
      };
    }
    return {
      locations: [],
      source: 'none',
      timestamp: Date.now(),
      isStale: false,
      error: reason,
    };
  }
}

/**
 * Why the lookup failed, in words the screen can use. A session refusal is kept
 * distinct from a provider failure so the UI only offers "sign in" when the
 * session really is the problem.
 */
export function failureReason(error: unknown): string {
  if (isSessionError(error)) return describeGeoError(error);
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return describeGeoError(error);
    return describeGeoError(error);
  }
  if (error instanceof Error && error.message) return error.message;
  return 'Could not reach the map service. Check the connection and retry.';
}
