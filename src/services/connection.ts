/**
 * Backend reachability: probing, failure classification, and last-known-good memory.
 *
 * Why this module exists
 * ----------------------
 * The app used to answer every transport problem with one sentence: "Cannot
 * reach the VigilGrace backend at <url>". That is true but useless — it is also
 * what you see when the phone is on mobile data instead of the office Wi-Fi,
 * when the Mac's LAN address changed after a router restart, when a release APK
 * blocks plaintext HTTP, and when the backend process is simply not running.
 * Four different fixes behind one message.
 *
 * So the failure is now classified (`ConnectionFailure`) and rendered as an
 * ordered list of checks the user can act on, and the app remembers the last URL
 * that actually answered so a changed LAN address self-heals.
 *
 * Nothing here sends emergency traffic: `/health` is a read-only, unauthenticated
 * GET that reports configuration state only (never a credential or a phone
 * number), so probing is always safe — including from the SOS screen while the
 * user is panicking.
 */

import {
  ANDROID_EMULATOR_HOST,
  DEFAULT_BACKEND_PORT,
  getApiTarget,
  isHostMachineAlias,
  isLanReachableHost,
  resolveApiContext,
  type ApiResolutionContext,
  type ApiTargetInfo,
} from './api';
import { getSecureItem, setSecureItem } from './secure-store';

/** SecureStore key holding the last base URL that answered `/health`. */
const LAST_GOOD_KEY = 'apiBaseUrlLastGood';

/**
 * Probe ceiling. Deliberately short: this runs from a screen the user is staring
 * at, and a 4 s ceiling still tolerates a slow phone-to-Mac round trip on Wi-Fi.
 * Ordinary API calls use the longer DEFAULT_REQUEST_TIMEOUT_MS.
 */
export const PROBE_TIMEOUT_MS = 4_000;

export type ConnectionFailure =
  /** Request exceeded PROBE_TIMEOUT_MS. Host may exist but not answer. */
  | 'timeout'
  /** Connection actively refused: host reachable, nothing listening on the port. */
  | 'refused'
  /** Plaintext HTTP blocked by the platform (Android release APK). */
  | 'cleartext-blocked'
  /** No route at all: wrong network, wrong subnet, or the host is not there. */
  | 'unreachable'
  /** Something answered, but not this backend (proxy/captive portal/other app). */
  | 'bad-response'
  /** The device itself reports no connectivity. */
  | 'offline'
  | 'unknown';

/** The subset of /health the app actually shows. Never contains secrets. */
export interface HealthSummary {
  name: string;
  version: string;
  /** `unknown` means no SMS provider is configured — codes will be refused. */
  smsProvider: string;
  /** null = channel not configured on this deployment. */
  channels: Record<string, string | null>;
}

export interface ProbeResult {
  baseUrl: string;
  ok: boolean;
  latencyMs: number | null;
  failure: ConnectionFailure | null;
  /** Transport-level detail for the diagnostics list, e.g. "TypeError: …". */
  detail: string | null;
  health: HealthSummary | null;
}

export interface ProbeOptions {
  timeoutMs?: number;
  /** Injected in tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

function parseHealth(payload: unknown): HealthSummary | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as Record<string, unknown>;
  // `ok` is the backend's own liveness flag; anything else is not our server.
  if (body.ok !== true) return null;
  return {
    name: typeof body.name === 'string' ? body.name : 'VigilGrace Backend',
    version: typeof body.version === 'string' ? body.version : 'unknown',
    smsProvider: typeof body.smsProvider === 'string' ? body.smsProvider : 'unknown',
    channels:
      body.channels && typeof body.channels === 'object'
        ? (body.channels as Record<string, string | null>)
        : {},
  };
}

/**
 * Classify a thrown fetch error.
 *
 * React Native collapses every transport problem into `TypeError: Network
 * request failed`, so this is a best-effort attribution. Where the signal is
 * genuinely ambiguous the answer is `unreachable`, and the diagnostics list
 * covers the remaining possibilities rather than asserting one.
 */
export function classifyFetchError(
  err: unknown,
  ctx: { timedOut: boolean; scheme: 'http' | 'https' | 'other' },
): { failure: ConnectionFailure; detail: string } {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  if (ctx.timedOut) return { failure: 'timeout', detail: message };
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
    return { failure: 'timeout', detail: message };
  }

  const text = message.toLowerCase();
  if (text.includes('cleartext') || text.includes('networksecuritypolicy')) {
    return { failure: 'cleartext-blocked', detail: message };
  }
  if (text.includes('econnrefused') || text.includes('connection refused')) {
    return { failure: 'refused', detail: message };
  }
  if (
    text.includes('network is unreachable') ||
    text.includes('no route to host') ||
    text.includes('ehostunreach') ||
    text.includes('enotfound')
  ) {
    return { failure: 'unreachable', detail: message };
  }
  if (text.includes('offline') || text.includes('airplane')) {
    return { failure: 'offline', detail: message };
  }
  return { failure: 'unreachable', detail: message };
}

function schemeOf(baseUrl: string): 'http' | 'https' | 'other' {
  try {
    const protocol = new URL(baseUrl).protocol;
    if (protocol === 'http:') return 'http';
    if (protocol === 'https:') return 'https';
    return 'other';
  } catch {
    return 'other';
  }
}

/**
 * Read-only GET `/health` against one explicit base URL.
 *
 * Deliberately bypasses `apiFetch`: that helper resolves the *configured* URL,
 * so it cannot be pointed at a candidate during recovery.
 */
export async function probeBaseUrl(
  baseUrl: string,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const doFetch = options.fetchImpl ?? fetch;
  const url = `${baseUrl.replace(/\/+$/, '')}/health`;
  const scheme = schemeOf(baseUrl);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await doFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    const text = await response.text();
    let payload: unknown = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = text;
    }

    const health = parseHealth(payload);
    if (!health) {
      // A captive portal or an unrelated server on that port also answers 200.
      return {
        baseUrl,
        ok: false,
        latencyMs,
        failure: 'bad-response',
        detail: `HTTP ${response.status} from ${url} was not a VigilGrace /health response.`,
        health: null,
      };
    }
    if (!response.ok) {
      return {
        baseUrl,
        ok: false,
        latencyMs,
        failure: 'bad-response',
        detail: `VigilGrace backend answered HTTP ${response.status} on /health.`,
        health,
      };
    }
    return { baseUrl, ok: true, latencyMs, failure: null, detail: null, health };
  } catch (err) {
    const classified = classifyFetchError(err, { timedOut, scheme });
    return {
      baseUrl,
      ok: false,
      latencyMs: null,
      failure: classified.failure,
      detail: classified.detail,
      health: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Every address worth trying, most-likely first, de-duplicated.
 *
 * Order matters: the configured URL is what the user asked for, then the last
 * address that actually worked (self-heals a changed LAN IP), then the dev
 * server's host, then the emulator alias.
 */
export function candidateBaseUrls(input: {
  target: ApiTargetInfo;
  lastGood?: string | null;
  context?: ApiResolutionContext;
}): string[] {
  const context = input.context ?? resolveApiContext();
  const out: string[] = [];
  const push = (value: string | null | undefined) => {
    if (!value) return;
    const normalized = value.trim().replace(/\/+$/, '');
    if (!normalized) return;
    if (!out.includes(normalized)) out.push(normalized);
  };

  push(input.target.baseUrl);
  push(input.lastGood);

  const devHost = input.target.devServerHost;
  if (devHost && isLanReachableHost(devHost)) {
    push(`http://${devHost}:${DEFAULT_BACKEND_PORT}`);
  }

  // Only meaningful where the alias exists (the Android emulator).
  if (context.platform === 'android' && !context.isPhysicalDevice) {
    push(`http://${ANDROID_EMULATOR_HOST}:${DEFAULT_BACKEND_PORT}`);
  }

  return out;
}

/**
 * Human-readable checks, ordered from "most likely" to "least likely" for the
 * given failure. Each line is an action, not a restatement of the error.
 */
export function diagnoseFailure(
  failure: ConnectionFailure,
  target: ApiTargetInfo,
  context: ApiResolutionContext = resolveApiContext(),
): string[] {
  const scheme = schemeOf(target.baseUrl);
  const onPhone = context.platform !== 'web' && context.isPhysicalDevice;

  switch (failure) {
    case 'cleartext-blocked':
      return [
        'Android blocked this plain-HTTP request. Release APKs block cleartext by default.',
        'Use a development build (`npx expo run:android`) instead of the release APK, or serve the backend over HTTPS.',
      ];
    case 'refused':
      return [
        'The computer answered, but nothing is listening on that port.',
        'Start the backend on the computer: `npm run backend:start`. Then press Retry.',
        `Confirm the port matches — the bundled backend defaults to ${DEFAULT_BACKEND_PORT}.`,
      ];
    case 'timeout':
      return [
        'The address did not answer in time. This is usually a different network or an idle Wi-Fi link.',
        'Check the phone is on the same Wi-Fi as the computer (not mobile data, not a guest network).',
        'Wake the computer and press Retry.',
      ];
    case 'offline':
      return [
        'The device reports no network connection.',
        'Turn off airplane mode and join the same Wi-Fi as the computer, then press Retry.',
        'Manual SOS still works offline — the alert is queued on this device.',
      ];
    case 'bad-response':
      return [
        'Something answered on that address, but it was not the VigilGrace backend.',
        'A captive portal, VPN or another service may be using that port. Re-enter the correct backend URL.',
      ];
    case 'unreachable':
    default:
      if (scheme === 'http' && onPhone) {
        return [
          'No route from this phone to that address. The most common cause is being on a different Wi-Fi network.',
          'On the computer run `ipconfig getifaddr en0` (macOS) and compare it with the address shown above.',
          'If the computer address changed, save the new one in Settings → Backend and press Retry.',
          'A release APK also blocks plain HTTP; use `npx expo run:android` for a development build.',
        ];
      }
      return [
        'No route to that address. Confirm the address and port, then press Retry.',
        'Make sure the backend is running with `npm run backend:start`.',
      ];
  }
}

/** One-line summary for a status chip / banner title. */
export function failureLabel(failure: ConnectionFailure | null): string {
  switch (failure) {
    case 'cleartext-blocked':
      return 'Plain HTTP blocked';
    case 'refused':
      return 'Nothing listening';
    case 'timeout':
      return 'Timed out';
    case 'offline':
      return 'Device offline';
    case 'bad-response':
      return 'Not the backend';
    case 'unreachable':
      return 'No route';
    case 'unknown':
      return 'Unknown failure';
    default:
      return 'Reachable';
  }
}

export async function getLastGoodBaseUrl(): Promise<string | null> {
  try {
    return await getSecureItem(LAST_GOOD_KEY);
  } catch {
    return null;
  }
}

export async function rememberWorkingBaseUrl(baseUrl: string): Promise<void> {
  try {
    await setSecureItem(LAST_GOOD_KEY, baseUrl.replace(/\/+$/, ''));
  } catch {
    // A missing convenience cache must never break a successful request.
  }
}

export interface ConnectionCheck {
  ok: boolean;
  /** The address that answered, or the configured one when nothing did. */
  baseUrl: string;
  target: ApiTargetInfo;
  health: HealthSummary | null;
  failure: ConnectionFailure | null;
  detail: string | null;
  diagnosis: string[];
  /** Every candidate that was tried, in order. */
  tried: ProbeResult[];
  latencyMs: number | null;
}

/**
 * Try each candidate until one answers `/health` in its VigilGrace form.
 *
 * Probing stops at the first success, so the normal case costs one round trip.
 * A working candidate is remembered, which is how a router that hands out a new
 * LAN address stops being a permanent failure.
 */
export async function checkConnection(options: ProbeOptions = {}): Promise<ConnectionCheck> {
  const target = await getApiTarget();
  const context = resolveApiContext();
  const lastGood = await getLastGoodBaseUrl();
  const candidates = candidateBaseUrls({ target, lastGood, context });

  // A warning for the configured address is shown even when a fallback works,
  // so the user can fix the root cause instead of relying on the probe.
  const tried: ProbeResult[] = [];
  for (const candidate of candidates) {
    const result = await probeBaseUrl(candidate, options);
    tried.push(result);
    if (result.ok) {
      if (candidate !== target.baseUrl) await rememberWorkingBaseUrl(candidate);
      return {
        ok: true,
        baseUrl: candidate,
        target,
        health: result.health,
        failure: null,
        detail: null,
        diagnosis: result.health?.smsProvider === 'unknown'
          ? ['The backend is reachable but has no SMS provider configured, so verification codes are refused.']
          : [],
        tried,
        latencyMs: result.latencyMs,
      };
    }
  }

  const first = tried[0];
  const failure = first?.failure ?? 'unknown';
  const diagnosis = diagnoseFailure(failure, target, context);
  if (target.warning) diagnosis.unshift(target.warning);

  return {
    ok: false,
    baseUrl: target.baseUrl,
    target,
    health: null,
    failure,
    detail: first?.detail ?? null,
    diagnosis,
    tried,
    latencyMs: null,
  };
}

/** True when the configured URL is a simulator-only alias on a real handset. */
export function targetCannotWorkFromThisDevice(target: ApiTargetInfo): boolean {
  try {
    if (!isHostMachineAlias(new URL(target.baseUrl).hostname)) return false;
  } catch {
    return false;
  }
  const context = resolveApiContext();
  return context.platform !== 'web' && context.isPhysicalDevice;
}
