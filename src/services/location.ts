/**
 * Location acquisition + share helpers.
 * All calls are consent-driven: permission is requested explicitly and the
 * user can deny; failures return null instead of throwing into the SOS flow.
 *
 * THE ONE RULE THAT MATTERS FOR SAFETY
 * Location is an enhancement to an emergency alert, never a prerequisite for it.
 * Every path here is time-boxed and every failure mode resolves to `null`:
 *   - permission denied                -> null (alert still sends)
 *   - permission prompt never answered -> null after the budget expires
 *   - GPS takes forever / never fixes  -> null after the budget expires
 *   - the location module itself throws-> null
 * Without the budget, `getCurrentPositionAsync` can hang for minutes on a cold
 * fix indoors, and because the SOS pipeline awaits this call, an unbounded wait
 * would silently delay the alert that the user already committed to sending.
 */

import * as Location from 'expo-location';
import { Linking } from 'react-native';

import type { GeoLocationFix } from '@/core/types';

/** Total time the SOS path may spend on location before sending without it. */
export const LOCATION_ACQUISITION_BUDGET_MS = 10_000;
/** Second, shorter chance to attach a recent cached fix after a cold miss. */
export const LOCATION_LAST_KNOWN_BUDGET_MS = 3_000;

export interface LocationPermissionState {
  granted: boolean;
  canAskAgain: boolean;
  status: string;
}

/**
 * Await `promise` but never longer than `ms`; on expiry report `timedOut`.
 * Never rejects: the caller's contract is a value or null, not an exception.
 * The underlying request is left running (expo-location exposes no cancel); the
 * result is simply no longer awaited, which is the honest limit here.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<{ ok: boolean; value: T | null; timedOut: boolean; reason?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      promise.then((v) => ({ __ok: true as const, v })),
      new Promise<{ __ok: false; v: null }>((resolve) => {
        timer = setTimeout(() => resolve({ __ok: false, v: null }), ms);
      }),
    ]);
    if (value.__ok) return { ok: true, value: value.v, timedOut: false };
    return {
      ok: false,
      value: null,
      timedOut: true,
      reason: `${label} did not answer within ${ms}ms`,
    };
  } catch (err) {
    return { ok: false, value: null, timedOut: false, reason: `${label}: ${(err as Error).message}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function checkLocationPermission(): Promise<LocationPermissionState> {
  const current = await Location.getForegroundPermissionsAsync();
  return {
    granted: current.granted,
    canAskAgain: current.canAskAgain,
    status: current.status,
  };
}

export async function requestLocationPermission(): Promise<LocationPermissionState> {
  const response = await Location.requestForegroundPermissionsAsync();
  return {
    granted: response.granted,
    canAskAgain: response.canAskAgain,
    status: response.status,
  };
}

/**
 * Best-effort current fix: tries a high-accuracy fresh position, falls back to
 * the last known position. Returns null when permission is denied, location
 * services are off, or either attempt outran its budget — the SOS alert is
 * still sent, just without coordinates.
 *
 * `requestPermission` is for the SOS path only: an emergency the user started is
 * the one moment it is legitimate to ask for location, and asking only when
 * permission is not already granted and can still be requested means the prompt
 * appears at most once. The prompt is inside the same budget: an unanswered
 * dialog must not become a reason no alert goes out.
 */
export async function getCurrentFix(
  options: { requestPermission?: boolean; timeoutMs?: number } = {},
): Promise<GeoLocationFix | null> {
  const budgetMs = options.timeoutMs ?? LOCATION_ACQUISITION_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const remaining = () => Math.max(1, deadline - Date.now());

  try {
    const permissionRace = withTimeout(
      (async () => {
        let permission = await checkLocationPermission();
        if (!permission.granted && options.requestPermission && permission.canAskAgain) {
          permission = await requestLocationPermission();
        }
        return permission;
      })(),
      remaining(),
      'Location permission',
    );
    const permission = await permissionRace;
    // A permission prompt we never got an answer to is treated as "no location",
    // not as "no alert": denying coordinates must not deny the emergency.
    if (permission.timedOut || !permission.ok) return null;
    if (!permission.value?.granted) return null;
  } catch {
    // Location must never sink an emergency alert: on a device/emulator where
    // the location module or permission API is unavailable, the call used to
    // reject and took the whole SOS dispatch down with it.
    return null;
  }

  const fresh = await withTimeout(
    Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
    remaining(),
    'GPS fix',
  );
  if (fresh.ok && fresh.value) return toFix(fresh.value, 'fresh');

  // Cold fix failed or ran out of time: a recent cached fix is far better than
  // none, but it gets its own small budget so it cannot extend the stall.
  const last = await withTimeout(
    Location.getLastKnownPositionAsync({ maxAge: 5 * 60 * 1000 }),
    Math.min(LOCATION_LAST_KNOWN_BUDGET_MS, remaining()),
    'Last known position',
  );
  return last.ok && last.value ? toFix(last.value, 'last-known') : null;
}

/**
 * Label the fix with where it came from. The distinction is not cosmetic: a
 * cached fix can be minutes old, and an emergency message that presents it as
 * the current position sends responders to the wrong place.
 */
function toFix(
  position: Location.LocationObject,
  source: 'fresh' | 'last-known',
): GeoLocationFix {
  return {
    latitude: position.coords.latitude,
    longitude: position.coords.longitude,
    accuracyMeters: position.coords.accuracy ?? null,
    altitudeMeters: position.coords.altitude ?? null,
    timestamp: position.timestamp,
    source,
  };
}

/** Universal shareable link (opens Apple/Google Maps or geo: on Android). */
export function buildShareLink(fix: GeoLocationFix): string {
  return `https://maps.google.com/?q=${fix.latitude.toFixed(6)},${fix.longitude.toFixed(6)}`;
}

export function buildGeoLink(fix: GeoLocationFix): string {
  return `geo:${fix.latitude},${fix.longitude}`;
}

/** OpenStreetMap static preview image (no API key required). */
export function buildOsmPreviewUrl(fix: GeoLocationFix, width = 640, height = 360): string {
  const zoom = 16;
  const scale = 1;
  return (
    `https://staticmap.openstreetmap.de/staticmap.php` +
    `?center=${fix.latitude},${fix.longitude}&zoom=${zoom}` +
    `&size=${width}x${height}&scale=${scale}&markers=${fix.latitude},${fix.longitude},red-pushpin`
  );
}

export async function openInMaps(fix: GeoLocationFix): Promise<void> {
  const geo = buildGeoLink(fix);
  const web = buildShareLink(fix);
  try {
    await Linking.openURL(geo);
  } catch {
    await Linking.openURL(web);
  }
}
