/**
 * Local notifications for SOS status + monitoring alerts.
 *
 * STANCE: notifications are a convenience, never part of delivery. On web the
 * module methods do not exist, on a device the user can deny permission, and the
 * OS can reject a schedule call — none of that may break an emergency. Every
 * entry point here is guarded and swallows failures, because `void notify(...)`
 * from the SOS machine would otherwise surface as an unhandled rejection.
 *
 * WHY THIS FILE WAS REWRITTEN
 * ---------------------------
 * Two defects, both from guessing at the runtime instead of asking it:
 *
 *  1. Expo Go was detected with `Constants.executionEnvironment ===
 *     ExecutionEnvironment.StoreClient`. Per `expo-constants`' own typings,
 *     `StoreClient` means "Expo Go **or a development build built with
 *     expo-dev-client**". So every development build was misclassified as Expo
 *     Go and had its notifications silently disabled — the exact opposite of
 *     "preserve behaviour in supported builds". The supported detector is
 *     `isRunningInExpoGo()` from `expo`, which is what `expo-notifications`
 *     itself imports.
 *
 *  2. The limitation was announced with `console.warn`, which on React Native
 *     raises a LogBox overlay. A capability that is simply absent should be
 *     queryable state, not a warning: callers now read
 *     `notificationCapability()` and the UI can state it once.
 *
 * Android push (remote) was removed from Expo Go in SDK 53; Android *local*
 * notifications still exist there. This app only schedules local notifications.
 * They are nonetheless disabled in Expo Go on Android on purpose: importing
 * `expo-notifications` there runs a `console.warn` at module scope that no
 * amount of guarding on our side can suppress. A development build is the
 * supported way to exercise them.
 */

import { isRunningInExpoGo } from 'expo';
import { Platform } from 'react-native';

type NotificationsModule = typeof import('expo-notifications');

/** Why notifications are unavailable, or `available`. Resolved once, then cached. */
export type NotificationCapability =
  | 'available'
  /** Browser preview: no native notification module. */
  | 'web'
  /** Expo Go on Android: see the module comment above. */
  | 'expo-go-android';

let capability: NotificationCapability | null = null;

/**
 * Detect the capability once per process.
 *
 * Caching matters for behaviour, not just speed: `notify()` runs on every SOS
 * state transition (countdown → sending → retrying → failed) and must not
 * re-derive the environment on each one.
 */
export function notificationCapability(): NotificationCapability {
  if (capability !== null) return capability;

  if (Platform.OS === 'web') {
    capability = 'web';
  } else if (Platform.OS === 'android' && isRunningInExpoGo()) {
    capability = 'expo-go-android';
  } else {
    // A development build or a standalone/release build: all features present.
    capability = 'available';
  }
  return capability;
}

export function notificationsAvailable(): boolean {
  return notificationCapability() === 'available';
}

/** One factual sentence for a settings/profile row, or null when available. */
export function notificationUnavailableReason(): string | null {
  switch (notificationCapability()) {
    case 'web':
      return 'Local notifications are not available in the web preview.';
    case 'expo-go-android':
      return 'Notifications are turned off in Expo Go on Android. Use a development build to test them.';
    default:
      return null;
  }
}

/**
 * Cached loader for the native module.
 *
 * Deliberately lazy: in Expo Go on Android the package warns at import time, so
 * it must never be evaluated on an unsupported runtime. A dynamic `import()` is
 * used instead of `require` because it behaves identically under Metro and under
 * the Node/Vitest module loader, which is what makes this testable at all.
 *
 * The promise itself is cached, so concurrent SOS updates share one resolution.
 */
let modulePromise: Promise<NotificationsModule | null> | null = null;

function getNotifications(): Promise<NotificationsModule | null> {
  if (!notificationsAvailable()) return Promise.resolve(null);
  if (modulePromise) return modulePromise;

  modulePromise = import('expo-notifications')
    .then((mod) => {
      try {
        mod.setNotificationHandler({
          handleNotification: async () => ({
            shouldShowBanner: true,
            shouldShowList: true,
            shouldPlaySound: true,
            shouldSetBadge: false,
          }),
        });
      } catch {
        // Handler registration is best-effort; scheduling still works.
      }
      return mod;
    })
    .catch(() => {
      // A build without the native module degrades to no notifications.
      return null;
    });
  return modulePromise;
}

const ANDROID_CHANNEL_ID = 'sos';
let androidChannelReady = false;

async function ensureAndroidChannel(): Promise<void> {
  if (Platform.OS !== 'android' || androidChannelReady) return;
  const Notifications = await getNotifications();
  if (!Notifications) return;
  try {
    await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL_ID, {
      name: 'Emergency alerts',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#B3261E',
    });
    androidChannelReady = true;
  } catch {
    // No channel: notifications degrade, the alert itself is unaffected.
  }
}

/**
 * Session cache for a granted permission.
 *
 * Only `true` is cached. A denial is re-checked every time, because the user may
 * grant it later in system settings; caching `false` would make the app ignore a
 * permission it actually has.
 */
let permissionGranted = false;

export async function ensureNotificationPermission(): Promise<boolean> {
  const Notifications = await getNotifications();
  if (!Notifications) return false;
  if (permissionGranted) return true;
  try {
    await ensureAndroidChannel();
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) {
      permissionGranted = true;
      return true;
    }
    const requested = await Notifications.requestPermissionsAsync();
    permissionGranted = requested.granted;
    return permissionGranted;
  } catch {
    return false;
  }
}

export interface NotifyOptions {
  data?: Record<string, unknown>;
}

/**
 * Fire a local notification. Never throws, never blocks, and is a no-op when the
 * runtime cannot support it.
 */
export async function notify(title: string, body: string, options: NotifyOptions = {}): Promise<void> {
  const Notifications = await getNotifications();
  if (!Notifications) return;
  try {
    const granted = await ensureNotificationPermission();
    if (!granted) return;
    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        sound: true,
        data: options.data ?? {},
      },
      // Android requires a channel for high-priority delivery; a 1s interval
      // trigger is the SDK-supported way to attach one.
      trigger:
        Platform.OS === 'android'
          ? {
              type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
              seconds: 1,
              channelId: ANDROID_CHANNEL_ID,
            }
          : null,
    });
  } catch {
    // Swallowed on purpose: see the module comment.
  }
}
