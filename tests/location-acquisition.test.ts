/**
 * Phase 1 — location must never be able to prevent a manual SOS.
 *
 * These cases drive the real `src/services/location.ts` against a stubbed
 * expo-location. The point is not "location works"; the point is every way
 * location can go wrong resolves to `null` inside a bounded time, because the
 * SOS pipeline awaits this call before sealing and sending the alert.
 *
 * A previously shipped version awaited `getCurrentPositionAsync` with no
 * deadline at all: on a cold GPS fix indoors that is tens of seconds of
 * "Sending…" with nothing leaving the device, and an unanswered permission
 * dialog could stop the alert indefinitely.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const locationMock = vi.hoisted(() => ({
  getForegroundPermissionsAsync: vi.fn(),
  requestForegroundPermissionsAsync: vi.fn(),
  getCurrentPositionAsync: vi.fn(),
  getLastKnownPositionAsync: vi.fn(),
  Accuracy: { High: 6 },
}));

vi.mock('expo-location', () => locationMock);
vi.mock('react-native', () => ({ Linking: { openURL: vi.fn() } }));

import {
    LOCATION_ACQUISITION_BUDGET_MS,
    checkLocationPermission,
    getCurrentFix,
    withTimeout,
} from '@/services/location';

const granted = { granted: true, canAskAgain: true, status: 'granted' };
const denied = { granted: false, canAskAgain: false, status: 'denied' };

function fix(lat = 12.9716, lon = 77.5946) {
  return {
    coords: { latitude: lat, longitude: lon, accuracy: 12, altitude: null, speed: null },
    timestamp: 1_700_000_000_000,
    attrs: {},
  };
}

const never = () => new Promise<never>(() => {});

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  locationMock.Accuracy = { High: 6 };
  locationMock.getForegroundPermissionsAsync.mockResolvedValue(granted);
  locationMock.requestForegroundPermissionsAsync.mockResolvedValue(granted);
  locationMock.getCurrentPositionAsync.mockResolvedValue(fix());
  locationMock.getLastKnownPositionAsync.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('location acquisition is always bounded', () => {
  it('returns a fresh fix when everything works', async () => {
    const result = await getCurrentFix();
    expect(result).toMatchObject({ latitude: 12.9716, longitude: 77.5946, accuracyMeters: 12 });
  });

  it('gives up on a GPS that never answers, within the documented budget', async () => {
    locationMock.getCurrentPositionAsync.mockImplementation(never);
    locationMock.getLastKnownPositionAsync.mockImplementation(never);

    const pending = getCurrentFix();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(LOCATION_ACQUISITION_BUDGET_MS - 1000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toBeNull();
  });

  it('an unanswered permission dialog does not block the alert', async () => {
    // The dialog is genuinely on screen and unanswered: `canAskAgain: true` is
    // what makes the SOS path show it, so the request must be the thing that
    // stalls. The app has to run out of budget and send without coordinates
    // rather than wait for a person who is in danger.
    locationMock.getForegroundPermissionsAsync.mockResolvedValue({
      granted: false,
      canAskAgain: true,
      status: 'denied',
    });
    locationMock.requestForegroundPermissionsAsync.mockImplementation(never);

    const pending = getCurrentFix({ requestPermission: true });
    await vi.advanceTimersByTimeAsync(LOCATION_ACQUISITION_BUDGET_MS + 1000);
    await expect(pending).resolves.toBeNull();
    expect(locationMock.requestForegroundPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(locationMock.getCurrentPositionAsync).not.toHaveBeenCalled();
  });

  it('a denied permission that cannot be re-asked is a fast null', async () => {
    // No prompt is possible, so there is no reason to spend any of the budget.
    locationMock.getForegroundPermissionsAsync.mockResolvedValue(denied);
    const pending = getCurrentFix({ requestPermission: true });
    await expect(pending).resolves.toBeNull();
    expect(locationMock.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(locationMock.getCurrentPositionAsync).not.toHaveBeenCalled();
  });

  it('permission denied is a null fix, not an error', async () => {
    locationMock.getForegroundPermissionsAsync.mockResolvedValue(denied);
    await expect(getCurrentFix()).resolves.toBeNull();
    expect(locationMock.getCurrentPositionAsync).not.toHaveBeenCalled();
  });

  it('falls back to a recent cached fix when the fresh fix throws', async () => {
    locationMock.getCurrentPositionAsync.mockRejectedValue(new Error('GPS unavailable'));
    locationMock.getLastKnownPositionAsync.mockResolvedValue(fix(1.23, 4.56));

    await expect(getCurrentFix()).resolves.toMatchObject({ latitude: 1.23, longitude: 4.56 });
  });

  it('a last-known fallback also gets its own short budget and cannot extend the stall', async () => {
    locationMock.getCurrentPositionAsync.mockRejectedValue(new Error('no fix'));
    locationMock.getLastKnownPositionAsync.mockImplementation(never);

    const started = Date.now();
    const pending = getCurrentFix({ timeoutMs: 4000 });
    await vi.advanceTimersByTimeAsync(4000 + 3000);
    await expect(pending).resolves.toBeNull();
    // Total elapsed fake time is capped by the budget, not by the hung fallback.
    expect(Date.now() - started).toBeLessThanOrEqual(4000 + 3000);
  });

  it('a location module that is not installed at all still yields null', async () => {
    locationMock.getForegroundPermissionsAsync.mockRejectedValue(new Error('module missing'));
    await expect(getCurrentFix()).resolves.toBeNull();
  });

  it('an explicit shorter budget is honoured (used by non-emergency screens)', async () => {
    locationMock.getCurrentPositionAsync.mockImplementation(never);
    const pending = getCurrentFix({ timeoutMs: 1500 });
    await vi.advanceTimersByTimeAsync(1500);
    await expect(pending).resolves.toBeNull();
  });

  it('checkLocationPermission passes the platform state through unchanged', async () => {
    await expect(checkLocationPermission()).resolves.toEqual(granted);
  });
});

describe('withTimeout', () => {
  it('never rejects — a throwing promise becomes a described failure', async () => {
    const result = await withTimeout(Promise.reject(new Error('boom')), 50, 'Test call');
    expect(result).toMatchObject({ ok: false, timedOut: false, value: null });
    expect(result.reason).toMatch(/Test call: boom/);
  });

  it('reports the timeout rather than hanging the caller', async () => {
    const pending = withTimeout(new Promise<string>(() => {}), 30, 'Slow thing');
    await vi.advanceTimersByTimeAsync(30);
    const result = await pending;
    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result.reason).toMatch(/Slow thing did not answer within 30ms/);
  });

  it('returns the value when it arrives in time', async () => {
    await expect(withTimeout(Promise.resolve(7), 1000, 'Fast')).resolves.toMatchObject({
      ok: true,
      value: 7,
      timedOut: false,
    });
  });
});
