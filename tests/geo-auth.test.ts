/**
 * Regression tests for the "signed in, but asked to sign in again" defect.
 *
 * What was wrong: every `/geo/*` call was made without an Authorization header
 * while the backend requires a session. The backend's own 401 message ("Sign in
 * to use map search and routing") was then shown to a user who was already
 * signed in — and nearby discovery failed for a second, unrelated reason
 * (a direct, unbudgeted Overpass call from the phone).
 *
 * These tests pin the contract: the session token is sent, a 401 is reported as
 * a session problem, and a timeout/provider failure is NOT.
 *
 * Nothing leaves the machine: fetch is stubbed and the session is a fixture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Native storage path: the session is read through expo-secure-store, so the
// storage mock below is the real seam (the web fallback uses sessionStorage).
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-constants', () => ({
  default: { expoConfig: { extra: { apiBaseUrl: 'http://127.0.0.1:4001' } } },
}));
vi.mock('expo-device', () => ({ isDevice: true }));

const STORED_USER = JSON.stringify({
  id: 'u_1',
  email: 'user@example.test',
  name: 'Test User',
  createdAt: '2026-10-01T00:00:00.000Z',
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => {
    if (key === 'auth_token') return 'session-token-abc';
    if (key === 'auth_user') return STORED_USER;
    return null;
  },
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

import {
  GeoSessionError,
  describeGeoError,
  fetchNearbyPlaces,
  fetchRoutePlan,
  searchDestinations,
} from '@/services/geo';

const originalFetch = globalThis.fetch;

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(status: number, body: unknown): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return calls;
}

function authHeader(call: Call): string | null {
  const headers = (call.init?.headers ?? {}) as Record<string, string>;
  return headers.Authorization ?? null;
}

beforeEach(() => {
  // Each test installs its own stub.
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('authenticated map calls', () => {
  it('sends the session token on destination search', async () => {
    const calls = stubFetch(200, {
      results: [],
      provider: 'geoapify',
      query: 'mg road',
      cached: false,
      generatedAt: new Date().toISOString(),
      attribution: 'Geoapify',
    });

    await searchDestinations('mg road');

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('/geo/search');
    expect(authHeader(calls[0])).toBe('Bearer session-token-abc');
  });

  it('sends the session token on nearby places', async () => {
    const calls = stubFetch(200, {
      places: [],
      cached: false,
      generatedAt: new Date().toISOString(),
      note: 'none mapped',
    });

    await fetchNearbyPlaces({ latitude: 12.9716, longitude: 77.5946 });

    expect(authHeader(calls[0])).toBe('Bearer session-token-abc');
  });

  it('sends the session token on a route request', async () => {
    const calls = stubFetch(200, {
      origin: { latitude: 12.97, longitude: 77.59 },
      destination: { latitude: 12.98, longitude: 77.6 },
      mode: 'walk',
      departure: { at: new Date().toISOString(), timeZone: 'Asia/Kolkata' },
      candidates: [],
      selection: {
        fastestId: null,
        saferId: null,
        balancedId: null,
        alternativesAvailable: false,
        explanation: [],
      },
      places: [],
      providers: { routing: { provider: 'geoapify', alternativesGuaranteed: false }, places: null },
      placesError: null,
      limitations: [],
      cached: false,
      generatedAt: new Date().toISOString(),
      attribution: 'Geoapify',
    });

    await fetchRoutePlan({
      from: { latitude: 12.97, longitude: 77.59 },
      to: { latitude: 12.98, longitude: 77.6 },
      mode: 'walk',
    });

    expect(calls[0].url).toContain('/geo/route');
    expect(authHeader(calls[0])).toBe('Bearer session-token-abc');
  });
});

describe('failure classification', () => {
  it('reports a 401 as a session problem, not as "not signed in" during a retry', async () => {
    stubFetch(401, { error: 'Sign in to use map search and routing.' });

    await expect(searchDestinations('mg road')).rejects.toBeInstanceOf(GeoSessionError);
    await expect(searchDestinations('mg road')).rejects.toThrow(/session is no longer valid/i);
  });

  it('does not treat a provider timeout as a session problem', async () => {
    globalThis.fetch = (async () => {
      throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    }) as unknown as typeof fetch;

    const error = await searchDestinations('mg road').catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(GeoSessionError);
    expect(describeGeoError(error)).toMatch(/cannot reach|failed/i);
  });

  it('keeps a provider refusal distinct from a session failure', async () => {
    stubFetch(503, { error: 'Map routing is not configured', code: 'geo-not-configured' });

    const error = await fetchRoutePlan({
      from: { latitude: 1, longitude: 2 },
      to: { latitude: 3, longitude: 4 },
      mode: 'walk',
    }).catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(GeoSessionError);
    expect(describeGeoError(error)).toMatch(/GEOAPIFY_API_KEY/);
  });
});
