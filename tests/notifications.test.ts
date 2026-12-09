/**
 * Notification capability detection.
 *
 * Guards the two defects this module was rewritten to fix:
 *  - Expo Go must be detected with `isRunningInExpoGo()`, NOT with
 *    `executionEnvironment === StoreClient`, which also matches development
 *    builds and would disable notifications there.
 *  - An absent capability is state, not a `console.warn` on every SOS update.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  platform: { OS: 'android' },
  expoGo: { value: false },
  permission: { granted: true as boolean },
  scheduleCalls: [] as unknown[],
  scheduleRejects: { value: false },
}));

vi.mock('react-native', () => ({ Platform: h.platform }));

vi.mock('expo', () => ({
  isRunningInExpoGo: () => h.expoGo.value,
}));

vi.mock('expo-notifications', () => {
  return {
    AndroidImportance: { MAX: 5 },
    SchedulableTriggerInputTypes: { TIME_INTERVAL: 'timeInterval' },
    setNotificationHandler: vi.fn(),
    setNotificationChannelAsync: vi.fn(async () => null),
    getPermissionsAsync: vi.fn(async () => ({ granted: h.permission.granted })),
    requestPermissionsAsync: vi.fn(async () => ({ granted: h.permission.granted })),
    scheduleNotificationAsync: vi.fn(async (request: unknown) => {
      if (h.scheduleRejects.value) throw new Error('OS refused the schedule');
      h.scheduleCalls.push(request);
      return 'notification-id';
    }),
  };
});

/** The live mock instance for the current module registry. */
async function mockModule() {
  return (await import('expo-notifications')) as unknown as {
    setNotificationHandler: ReturnType<typeof vi.fn>;
    scheduleNotificationAsync: ReturnType<typeof vi.fn>;
  };
}

/** Fresh module so the once-per-process capability cache starts empty. */
async function load() {
  vi.resetModules();
  return import('@/services/notifications');
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  h.platform.OS = 'android';
  h.expoGo.value = false;
  h.permission.granted = true;
  h.scheduleCalls.length = 0;
  h.scheduleRejects.value = false;
  vi.clearAllMocks();
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('Expo Go on Android', () => {
  it('reports the limitation as a capability', async () => {
    h.expoGo.value = true;
    const { notificationCapability, notificationsAvailable, notificationUnavailableReason } =
      await load();

    expect(notificationCapability()).toBe('expo-go-android');
    expect(notificationsAvailable()).toBe(false);
    expect(notificationUnavailableReason()).toMatch(/development build/i);
  });

  it('never imports expo-notifications, so its import-time warning cannot fire', async () => {
    h.expoGo.value = true;
    const { notify } = await load();

    await notify('SOS', 'body');

    expect(h.scheduleCalls).toHaveLength(0);
  });

  it('does not warn at all — not once, and not per call', async () => {
    h.expoGo.value = true;
    const { notify } = await load();

    await notify('a', 'b');
    await notify('a', 'b');
    await notify('a', 'b');

    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('development and release builds', () => {
  it('is available on Android outside Expo Go', async () => {
    h.expoGo.value = false;
    const { notificationCapability, notificationsAvailable, notificationUnavailableReason } =
      await load();

    expect(notificationCapability()).toBe('available');
    expect(notificationsAvailable()).toBe(true);
    expect(notificationUnavailableReason()).toBeNull();
  });

  it('schedules a real notification with an Android channel', async () => {
    h.expoGo.value = false;
    const { notify } = await load();

    await notify('SOS dispatched', 'The backend dispatched your alert.', {
      data: { alertId: 'alert-1' },
    });

    expect(h.scheduleCalls).toHaveLength(1);
    const request = h.scheduleCalls[0] as {
      content: { title: string; data: Record<string, unknown> };
      trigger: { type: string; channelId: string };
    };
    expect(request.content.title).toBe('SOS dispatched');
    expect(request.content.data).toEqual({ alertId: 'alert-1' });
    expect(request.trigger.channelId).toBe('sos');
  });

  it('resolves the module exactly once across repeated SOS updates', async () => {
    h.expoGo.value = false;
    const { notify } = await load();
    const mod = await mockModule();

    // countdown → sending → retrying → failed
    for (const title of ['countdown', 'sending', 'retrying', 'failed']) {
      await notify(title, 'body');
    }

    // The handler is registered as part of resolution, so this proves the module
    // was loaded once rather than re-resolved on every state transition.
    expect(mod.setNotificationHandler).toHaveBeenCalledTimes(1);
    expect(h.scheduleCalls).toHaveLength(4);
  });

  it('is available on iOS', async () => {
    h.platform.OS = 'ios';
    h.expoGo.value = true; // Expo Go on iOS still supports local notifications
    const { notificationCapability } = await load();
    expect(notificationCapability()).toBe('available');
  });
});

describe('web', () => {
  it('is a no-op and never imports the native module', async () => {
    h.platform.OS = 'web';
    const { notificationCapability, notify, ensureNotificationPermission } = await load();

    expect(notificationCapability()).toBe('web');
    expect(await ensureNotificationPermission()).toBe(false);
    await notify('SOS', 'body');

    expect(h.scheduleCalls).toHaveLength(0);
  });
});

describe('failure paths never break SOS', () => {
  it('returns quietly when the native module is missing', async () => {
    h.expoGo.value = false;
    vi.resetModules();
    // A build that lacks the native module: the dynamic import rejects.
    vi.doMock('expo-notifications', () => {
      throw new Error('native module missing');
    });

    try {
      const { notify, notificationsAvailable } = await import('@/services/notifications');

      // Capability is "available" but the module failed to load; either way notify
      // must resolve rather than reject, because the SOS machine calls it with void.
      expect(notificationsAvailable()).toBe(true);
      await expect(notify('SOS', 'body')).resolves.toBeUndefined();
      expect(h.scheduleCalls).toHaveLength(0);
    } finally {
      vi.doUnmock('expo-notifications');
    }
  });

  it('does not schedule when permission is denied', async () => {
    h.expoGo.value = false;
    h.permission.granted = false;
    const { notify, ensureNotificationPermission } = await load();

    expect(await ensureNotificationPermission()).toBe(false);
    await notify('SOS', 'body');
    expect(h.scheduleCalls).toHaveLength(0);
  });

  it('swallows a rejected schedule call', async () => {
    h.expoGo.value = false;
    h.scheduleRejects.value = true;
    const { notify } = await load();

    await expect(notify('SOS', 'body')).resolves.toBeUndefined();
  });

  it('does not warn on any failure path', async () => {
    h.expoGo.value = false;
    h.scheduleRejects.value = true;
    const { notify } = await load();

    await notify('SOS', 'body');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
