/**
 * Pure route-planning helpers: formatting, departure parsing, role labels and
 * GeoJSON conversion. These are the parts that decide what the screen claims,
 * so they are tested without a device or a network.
 */

import { describe, expect, it } from 'vitest';

import {
  candidateRole,
  formatDistance,
  formatDuration,
  isStale,
  parseLocalDateTime,
  placesToGeoJson,
  resolveDeparture,
  routesToGeoJson,
  toCoordParam,
} from '@/core/geo/route-plan';
import type { NearbyPlace, RouteCandidate, RouteSelection } from '@/services/geo';

const selection: RouteSelection = {
  fastestId: 'walk-short',
  saferId: 'walk-balanced',
  balancedId: 'walk-balanced',
  bestOpenId: 'walk-open',
  emergencyAccessId: 'walk-emergency',
  alternativesAvailable: true,
  explanation: [],
};

function candidate(overrides: Partial<RouteCandidate> = {}): RouteCandidate {
  return {
    id: 'walk-balanced',
    providerType: 'balanced',
    mode: 'walk',
    distanceMeters: 1250,
    timeSeconds: 640,
    geometry: [
      [12.9716, 77.5946],
      [12.9816, 77.6046],
    ],
    legs: 1,
    safety: {
      version: '1.0.0',
      state: 'insufficient_data',
      score: null,
      confidence: 'none',
      coverage: { ratio: 0, minRequired: 0.5 },
      sampleCount: 2,
      departure: { at: '2026-10-23T10:00:00.000Z', timeZone: 'Asia/Kolkata' },
      computedAt: '2026-10-23T10:00:00.000Z',
      components: [],
      limitations: [],
      disclaimer: '',
    },
    ...overrides,
  };
}

describe('route labels', () => {
  it('takes the role from the backend selection, not from array order', () => {
    expect(candidateRole('walk-short', selection)).toBe('fastest');
    expect(candidateRole('walk-balanced', selection)).toBe('safer');
    expect(candidateRole('walk-other', selection)).toBe('alternative');
  });

  it('reports no safer route when the backend did not find one', () => {
    expect(candidateRole('walk-short', { ...selection, saferId: null })).toBe('fastest');
  });

  it('labels the open-business and emergency-access options', () => {
    expect(candidateRole('walk-open', selection)).toBe('best-open');
    expect(candidateRole('walk-emergency', selection)).toBe('emergency-access');
  });

  it('gives a route only one label, fastest first', () => {
    expect(
      candidateRole('walk-open', { ...selection, fastestId: 'walk-open', bestOpenId: 'walk-open' }),
    ).toBe('fastest');
  });

  it('falls back to safer/balanced when no evidence option exists', () => {
    const noOptions: RouteSelection = { ...selection, bestOpenId: null, emergencyAccessId: null };
    expect(candidateRole('walk-balanced', noOptions)).toBe('safer');
    expect(candidateRole('walk-other', noOptions)).toBe('alternative');
  });
});

describe('formatting', () => {
  it('formats durations honestly', () => {
    expect(formatDuration(640)).toBe('11 min');
    expect(formatDuration(3600)).toBe('1 h');
    expect(formatDuration(5400)).toBe('1 h 30 min');
    expect(formatDuration(Number.NaN)).toBe('—');
  });

  it('formats distances in metres and kilometres', () => {
    expect(formatDistance(240)).toBe('240 m');
    expect(formatDistance(1250)).toBe('1.3 km');
    expect(formatDistance(12_000)).toBe('12 km');
  });

  it('rounds coordinates to a fixed, comparable precision', () => {
    expect(toCoordParam({ latitude: 12.971612345, longitude: 77.594612345 })).toBe(
      '12.971612,77.594612',
    );
  });
});

describe('departure selection', () => {
  const now = new Date('2026-10-23T10:00:00.000Z');

  it('sends "now" as the current instant', () => {
    expect(resolveDeparture({ kind: 'now' }, now).at).toBe('2026-10-23T10:00:00.000Z');
  });

  it('adds the preset offset instead of rounding', () => {
    expect(resolveDeparture({ kind: 'preset', minutes: 30 }, now).at).toBe('2026-10-23T10:30:00.000Z');
  });

  it('accepts a valid future local date and time', () => {
    const result = parseLocalDateTime('2026-10-24', '21:30', now);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.at.getHours()).toBe(21);
      expect(result.at.getMinutes()).toBe(30);
    }
  });

  it('rejects malformed, impossible and past times instead of guessing', () => {
    expect(parseLocalDateTime('24-10-2026', '21:30', now)).toMatchObject({ ok: false });
    expect(parseLocalDateTime('2026-10-24', '9:30', now)).toMatchObject({ ok: false });
    expect(parseLocalDateTime('2026-02-30', '21:30', now)).toMatchObject({ ok: false });
    expect(parseLocalDateTime('2020-01-01', '09:00', now)).toMatchObject({ ok: false });
    expect(parseLocalDateTime('2027-12-01', '09:00', now)).toMatchObject({ ok: false });
  });

  it('marks a cached answer as stale only after the window', () => {
    const nowMs = Date.parse('2026-10-23T10:10:00.000Z');
    expect(isStale('2026-10-23T10:08:00.000Z', nowMs)).toBe(false);
    expect(isStale('2026-10-23T10:00:00.000Z', nowMs)).toBe(true);
    expect(isStale('not-a-date', nowMs)).toBe(false);
  });
});

describe('GeoJSON conversion', () => {
  it('flips [lat, lon] into GeoJSON [lon, lat]', () => {
    const geo = routesToGeoJson([candidate()]);
    expect(geo.features[0].geometry.coordinates).toEqual([
      [77.5946, 12.9716],
      [77.6046, 12.9816],
    ]);
  });

  it('emits one point per place with its first category', () => {
    const place = {
      id: 'osm-node-1',
      name: 'Test Police Station',
      type: 'Police station',
      categories: ['emergency'],
      latitude: 12.972,
      longitude: 77.595,
      distanceFromRouteMeters: 62,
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
    } satisfies NearbyPlace;

    const geo = placesToGeoJson([place]);
    expect(geo.features).toHaveLength(1);
    expect(geo.features[0].geometry.coordinates).toEqual([77.595, 12.972]);
    expect(geo.features[0].properties.category).toBe('emergency');
  });
});
