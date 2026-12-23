/**
 * Nearby Safe-Location discovery, after it was moved behind the authenticated
 * backend `/geo/places` endpoint.
 *
 * What was wrong: the phone POSTed its own Overpass query with a 6 s budget, so
 * the screen failed whenever the shared public instance was at capacity — and it
 * carried no session, unlike every other map call. These tests pin the mapping,
 * ordering, radius filter, caching and honest degradation, with an injected
 * transport so nothing touches a socket.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The service reaches the backend's typed client, which imports Expo/React
// Native modules that cannot load under Node. Only those seams are replaced.
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-constants', () => ({
  default: { expoConfig: { extra: { apiBaseUrl: 'http://127.0.0.1:4001' } } },
}));
vi.mock('expo-device', () => ({ isDevice: true }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

import type { GeoLocationFix } from '@/core/types';
import type { NearbyPlace } from '@/services/geo';
import {
  __clearSafeLocationCacheForTests,
  calculateDistanceMeters,
  classifyPlace,
  discoverSafeLocations,
  formatDistance,
  type PlacesFetcher,
} from '@/services/safe-locations';

const FIX: GeoLocationFix = {
  latitude: 12.9716,
  longitude: 77.5946,
  accuracyMeters: 10,
  altitudeMeters: null,
  timestamp: Date.now(),
};

function place(overrides: Partial<NearbyPlace>): NearbyPlace {
  return {
    id: 'osm-node-1',
    name: 'Place',
    type: 'Public place',
    categories: ['public'],
    latitude: FIX.latitude,
    longitude: FIX.longitude,
    distanceFromRouteMeters: null,
    address: null,
    openingHours: null,
    opening: null,
    phone: null,
    website: null,
    wheelchair: null,
    source: 'openstreetmap',
    osmType: 'node',
    osmId: 1,
    verified: false,
    ...overrides,
  };
}

/** Deliberately NOT in distance order, plus an unclassifiable public place. */
const PLACES: NearbyPlace[] = [
  place({
    id: 'osm-node-3',
    name: 'City Hospital',
    type: 'Hospital',
    categories: ['emergency'],
    latitude: 12.9796, // ~900 m north
  }),
  place({
    id: 'osm-node-1',
    name: 'Central Police Station',
    type: 'Police station',
    categories: ['emergency'],
    latitude: 12.9746, // ~330 m north
    openingHours: '24/7',
    phone: '+91-1100-0000',
    address: 'Residency Road',
  }),
  place({
    id: 'osm-node-2',
    name: 'Care Pharmacy',
    type: 'Pharmacy',
    categories: ['emergency'],
    latitude: 12.9766, // ~550 m north
  }),
  place({
    id: 'osm-node-4',
    name: 'Corner Cafe',
    type: 'Cafe',
    categories: ['food'],
    latitude: 12.9756,
  }),
];

function stubbed(places: NearbyPlace[] = PLACES): { fetchPlaces: PlacesFetcher; calls: number } {
  const state = { calls: 0 };
  const fetchPlaces: PlacesFetcher = async () => {
    state.calls += 1;
    return {
      places,
      cached: false,
      generatedAt: new Date().toISOString(),
      note: 'stub',
    };
  };
  return {
    fetchPlaces,
    get calls() {
      return state.calls;
    },
  } as { fetchPlaces: PlacesFetcher; calls: number };
}

beforeEach(() => {
  __clearSafeLocationCacheForTests();
});

describe('pure helpers', () => {
  it('calculates geographic distance accurately', () => {
    const dist = calculateDistanceMeters(51.5074, -0.1278, 48.8566, 2.3522);
    expect(dist).toBeGreaterThan(340000);
    expect(dist).toBeLessThan(350000);
    expect(calculateDistanceMeters(12.9716, 77.5946, 12.9716, 77.5946)).toBe(0);
  });

  it('formats distances for the UI', () => {
    expect(formatDistance(350)).toBe('350 m');
    expect(formatDistance(1400)).toBe('1.4 km');
  });

  it('classifies facilities and drops anything unrecognised', () => {
    expect(classifyPlace(place({ type: 'Police station' }))).toBe('police');
    expect(classifyPlace(place({ type: 'Hospital' }))).toBe('hospital');
    expect(classifyPlace(place({ type: 'Pharmacy' }))).toBe('pharmacy');
    expect(classifyPlace(place({ type: 'Transit station' }))).toBe('transit');
    expect(classifyPlace(place({ type: 'Community centre' }))).toBe('shelter');
    // A cafe is mapped but is not an emergency facility; it must not be
    // relabelled into one.
    expect(classifyPlace(place({ type: 'Cafe' }))).toBeNull();
  });
});

describe('discoverSafeLocations', () => {
  it('returns mapped facilities nearest first and drops unrelated places', async () => {
    const result = await discoverSafeLocations(FIX, { radiusMeters: 1000 }, stubbed());

    expect(result.source).toBe('openstreetmap');
    expect(result.locations.map((l) => l.name)).toEqual([
      'Central Police Station',
      'Care Pharmacy',
      'City Hospital',
    ]);
    expect(result.locations[0].category).toBe('police');
    expect(result.locations[0].is24x7).toBe(true);
    expect(result.locations[0].verified).toBe(false);
  });

  it('filters by category without inventing results', async () => {
    const result = await discoverSafeLocations(
      FIX,
      { radiusMeters: 1000, categories: ['pharmacy'] },
      stubbed(),
    );
    expect(result.locations.map((l) => l.name)).toEqual(['Care Pharmacy']);
  });

  it('honours the radius', async () => {
    const result = await discoverSafeLocations(FIX, { radiusMeters: 400 }, stubbed());
    expect(result.locations.map((l) => l.name)).toEqual(['Central Police Station']);
  });

  it('says so when nothing is mapped inside the radius', async () => {
    const result = await discoverSafeLocations(FIX, { radiusMeters: 200 }, stubbed());
    expect(result.locations).toEqual([]);
    expect(result.source).toBe('openstreetmap');
    expect(result.error).toMatch(/no police stations|no .*mapped/i);
  });

  it('serves a cached answer without another request, and forceRefresh bypasses it', async () => {
    const deps = stubbed();
    await discoverSafeLocations(FIX, { radiusMeters: 1000 }, deps);
    const cached = await discoverSafeLocations(FIX, { radiusMeters: 1000 }, deps);
    expect(cached.source).toBe('cached');

    const refreshed = await discoverSafeLocations(FIX, { radiusMeters: 1000, forceRefresh: true }, deps);
    expect(refreshed.source).toBe('openstreetmap');
    expect(deps.calls).toBe(2);
  });

  it('falls back to the last real answer, flagged stale, when the provider fails', async () => {
    await discoverSafeLocations(FIX, { radiusMeters: 1000 }, stubbed());
    __clearSafeLocationCacheForTests();

    const deps: { fetchPlaces: PlacesFetcher } = {
      fetchPlaces: async () => {
        throw Object.assign(new Error('OpenStreetMap is at capacity right now.'), { name: 'Error' });
      },
    };
    // Prime the cache, then make the transport fail.
    await discoverSafeLocations(FIX, { radiusMeters: 1000 }, {
      fetchPlaces: async () => ({
        places: PLACES,
        cached: false,
        generatedAt: new Date().toISOString(),
        note: 'stub',
      }),
    });
    const stale = await discoverSafeLocations(FIX, { radiusMeters: 1000, forceRefresh: true }, deps);

    expect(stale.source).toBe('cached-stale');
    expect(stale.isStale).toBe(true);
    expect(stale.locations.length).toBeGreaterThan(0);
    expect(stale.error).toMatch(/last known facilities/i);
  });

  it('reports a session refusal distinctly from a provider failure', async () => {
    const { GeoSessionError } = await import('@/services/geo');
    const result = await discoverSafeLocations(FIX, { radiusMeters: 1000 }, {
      fetchPlaces: async () => {
        throw new GeoSessionError('Your session is no longer valid, so the map request was refused.');
      },
    });

    expect(result.source).toBe('none');
    expect(result.error).toMatch(/session is no longer valid/i);
  });

  it('explains that GPS is needed instead of returning an empty list as success', async () => {
    const result = await discoverSafeLocations(null, {}, stubbed());
    expect(result.source).toBe('none');
    expect(result.error).toMatch(/Location unavailable/i);
  });
});
