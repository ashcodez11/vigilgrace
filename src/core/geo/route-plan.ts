/**
 * Pure route-planning helpers.
 *
 * Kept free of Expo/React Native imports so they can be unit-tested in plain
 * Node, and so the screen's formatting and coordinate rules have exactly one
 * implementation. Everything here is a pure function of its arguments.
 */

import type { NearbyPlace, RouteCandidate, RouteSelection } from '@/services/geo';

export type DepartureChoice =
  | { kind: 'now' }
  | { kind: 'preset'; minutes: number }
  | { kind: 'custom'; at: Date };

/** Human label for a candidate, derived from the backend's own selection. */
export function candidateRole(
  id: string,
  selection: RouteSelection,
): 'fastest' | 'best-open' | 'emergency-access' | 'safer' | 'balanced' | 'alternative' {
  // One route, one primary label. The order reflects what the label promises: a
  // time fact first, then the two evidence-based options, then the estimate.
  if (selection.fastestId === id) return 'fastest';
  if (selection.bestOpenId === id) return 'best-open';
  if (selection.emergencyAccessId === id) return 'emergency-access';
  if (selection.saferId === id) return 'safer';
  if (selection.balancedId === id) return 'balanced';
  return 'alternative';
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const totalMinutes = Math.round(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters) || meters < 0) return '—';
  if (meters < 950) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(meters < 10_000 ? 1 : 0)} km`;
}

/** Round coordinates for the wire; never more precision than the device has. */
export function toCoordParam(point: { latitude: number; longitude: number }): string {
  return `${point.latitude.toFixed(6)},${point.longitude.toFixed(6)}`;
}

export function resolveDeparture(
  choice: DepartureChoice,
  now = new Date(),
): { at: string; label: string } {
  if (choice.kind === 'custom') {
    return { at: choice.at.toISOString(), label: choice.at.toLocaleString() };
  }
  if (choice.kind === 'preset') {
    const at = new Date(now.getTime() + choice.minutes * 60_000);
    return { at: at.toISOString(), label: `in ${choice.minutes} min` };
  }
  return { at: now.toISOString(), label: 'now' };
}

/**
 * Parse a manually entered local date + time. Strict on purpose: a typo must be
 * reported, not silently rolled into a different departure time.
 */
export function parseLocalDateTime(
  dateText: string,
  timeText: string,
  now = new Date(),
): { ok: true; at: Date } | { ok: false; error: string } {
  const date = dateText.trim();
  const time = timeText.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, error: 'Use a date like 2026-10-24.' };
  if (!/^\d{2}:\d{2}$/.test(time)) return { ok: false, error: 'Use a time like 21:30.' };

  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const at = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    at.getFullYear() !== year ||
    at.getMonth() !== month - 1 ||
    at.getDate() !== day ||
    at.getHours() !== hour ||
    at.getMinutes() !== minute
  ) {
    return { ok: false, error: 'That date and time do not exist. Check the day and hour.' };
  }
  if (at.getTime() < now.getTime() - 60_000) {
    return { ok: false, error: 'Choose a departure time in the future.' };
  }
  if (at.getTime() > now.getTime() + 30 * 24 * 60 * 60 * 1000) {
    return { ok: false, error: 'Choose a departure within the next 30 days.' };
  }
  return { ok: true, at };
}

/** A stale answer keeps its own timestamp; the UI must not relabel it "just now". */
export function isStale(generatedAt: string, now = Date.now(), maxAgeMs = 5 * 60_000): boolean {
  const at = Date.parse(generatedAt);
  if (Number.isNaN(at)) return false;
  return now - at > maxAgeMs;
}

/** Route polyline as a GeoJSON FeatureCollection for MapLibre. */
export function routesToGeoJson(candidates: RouteCandidate[]) {
  return {
    type: 'FeatureCollection' as const,
    features: candidates.map((candidate) => ({
      type: 'Feature' as const,
      id: candidate.id,
      properties: { id: candidate.id, mode: candidate.mode },
      geometry: {
        type: 'LineString' as const,
        // GeoJSON is [longitude, latitude]; the backend hands us [lat, lon].
        coordinates: candidate.geometry.map(([lat, lon]) => [lon, lat]),
      },
    })),
  };
}

/** Point collection for place markers. */
export function placesToGeoJson(places: NearbyPlace[]) {
  return {
    type: 'FeatureCollection' as const,
    features: places.map((place) => ({
      type: 'Feature' as const,
      id: place.id,
      properties: { id: place.id, category: place.categories[0] ?? 'public' },
      geometry: { type: 'Point' as const, coordinates: [place.longitude, place.latitude] },
    })),
  };
}
