/**
 * Backend reachability: probing, failure classification, retry candidates and
 * last-known-good recovery.
 *
 * These tests use an injected `fetch`, so no socket is opened and no real
 * backend is needed. The behaviours pinned here are the ones the Contacts screen
 * relies on to stop saying "Cannot reach the backend" without saying why.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-device', () => ({ isDevice: true }));
vi.mock('expo-constants', () => ({
  default: {
    expoConfig: {
      extra: { apiBaseUrl: 'http://localhost:4001' },
      hostUri: '192.168.1.20:8081',
    },
  },
}));

const secure = new Map<string, string>();
vi.mock('expo-secure-store', () => ({
  getItemAsync: async (key: string) => secure.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    secure.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    secure.delete(key);
  },
}));

import {
  getApiTarget,
  setApiBaseUrlOverride,
  type ApiResolutionContext,
  type ApiTargetInfo,
} from '@/services/api';
import {
  candidateBaseUrls,
  checkConnection,
  classifyFetchError,
  diagnoseFailure,
  failureLabel,
  getLastGoodBaseUrl,
  probeBaseUrl,
  rememberWorkingBaseUrl,
} from '@/services/connection';

const PHYSICAL_ANDROID: ApiResolutionContext = {
  platform: 'android',
  isPhysicalDevice: true,
  devServerHost: '192.168.1.20',
};

const TARGET: ApiTargetInfo = {
  baseUrl: 'http://192.168.1.2:4001',
  source: 'config',
  devServerHost: '192.168.1.20',
  warning: null,
};

function okResponse(body: unknown = { ok: true, name: 'VigilGrace Backend', version: '1.0.0', smsProvider: 'mock', channels: { sms: 'mock' } }) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

beforeEach(() => {
  secure.clear();
});

describe('probeBaseUrl', () => {
  it('reports a healthy backend with its configuration summary', async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const result = await probeBaseUrl('http://192.168.1.2:4001', { fetchImpl: fetchImpl as never });

    expect(result.ok).toBe(true);
    expect(result.failure).toBeNull();
    expect(result.health?.smsProvider).toBe('mock');
    // The probe must hit /health on the given base URL, not the configured one.
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://192.168.1.2:4001/health',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('strips a trailing slash from the base URL', async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    await probeBaseUrl('http://192.168.1.2:4001/', { fetchImpl: fetchImpl as never });
    expect(fetchImpl).toHaveBeenCalledWith('http://192.168.1.2:4001/health', expect.anything());
  });

  it('rejects a 200 that is not a VigilGrace /health response', async () => {
    // A captive portal or an unrelated service on the same port also answers 200.
    const fetchImpl = vi.fn(async () => okResponse({ status: 'login required' }));
    const result = await probeBaseUrl('http://192.168.1.2:4001', { fetchImpl: fetchImpl as never });

    expect(result.ok).toBe(false);
    expect(result.failure).toBe('bad-response');
    expect(result.detail).toContain('not a VigilGrace');
  });

  it('times out instead of hanging forever', async () => {
    const fetchImpl = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const result = await probeBaseUrl('http://192.168.1.2:4001', {
      timeoutMs: 20,
      fetchImpl: fetchImpl as never,
    });

    expect(result.ok).toBe(false);
    expect(result.failure).toBe('timeout');
  });

  it('maps a refused connection to "refused"', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Network request failed (ECONNREFUSED)');
    });
    const result = await probeBaseUrl('http://192.168.1.2:4001', { fetchImpl: fetchImpl as never });
    expect(result.failure).toBe('refused');
  });
});

describe('classifyFetchError', () => {
  it('detects an explicit cleartext block', () => {
    const classified = classifyFetchError(
      new Error('CLEARTEXT communication to 192.168.1.2 not permitted by network security policy'),
      { timedOut: false, scheme: 'http' },
    );
    expect(classified.failure).toBe('cleartext-blocked');
  });

  it('treats a DNS failure as unreachable', () => {
    const classified = classifyFetchError(new TypeError('getaddrinfo ENOTFOUND vigilgrace.local'), {
      timedOut: false,
      scheme: 'http',
    });
    expect(classified.failure).toBe('unreachable');
  });

  it('prefers the timeout reason when the abort came from our own timer', () => {
    const classified = classifyFetchError(new TypeError('Network request failed'), {
      timedOut: true,
      scheme: 'http',
    });
    expect(classified.failure).toBe('timeout');
  });
});

describe('candidateBaseUrls', () => {
  it('tries the configured address first, then the last working one', () => {
    const urls = candidateBaseUrls({
      target: TARGET,
      lastGood: 'http://192.168.1.77:4001',
      context: PHYSICAL_ANDROID,
    });
    expect(urls[0]).toBe('http://192.168.1.2:4001');
    expect(urls[1]).toBe('http://192.168.1.77:4001');
    expect(urls).toContain('http://192.168.1.20:4001');
  });

  it('de-duplicates when the configured address is the last working one', () => {
    const urls = candidateBaseUrls({
      target: TARGET,
      lastGood: 'http://192.168.1.2:4001',
      context: PHYSICAL_ANDROID,
    });
    expect(urls.filter((u) => u === 'http://192.168.1.2:4001')).toHaveLength(1);
  });

  it('does not offer the emulator alias on a physical phone', () => {
    const urls = candidateBaseUrls({ target: TARGET, context: PHYSICAL_ANDROID });
    expect(urls).not.toContain('http://10.0.2.2:4001');
  });

  it('offers the emulator alias on an emulator', () => {
    const urls = candidateBaseUrls({
      target: TARGET,
      context: { platform: 'android', isPhysicalDevice: false, devServerHost: null },
    });
    expect(urls).toContain('http://10.0.2.2:4001');
  });
});

describe('diagnoseFailure', () => {
  it('tells the user to start the backend when nothing is listening', () => {
    const lines = diagnoseFailure('refused', TARGET, PHYSICAL_ANDROID);
    expect(lines.join(' ')).toContain('npm run backend:start');
  });

  it('names the APK cleartext restriction instead of blaming the network', () => {
    const lines = diagnoseFailure('cleartext-blocked', TARGET, PHYSICAL_ANDROID);
    expect(lines.join(' ')).toMatch(/release APK|cleartext/i);
  });

  it('points a physical phone at the Wi-Fi network, not at localhost', () => {
    const lines = diagnoseFailure('unreachable', TARGET, PHYSICAL_ANDROID);
    expect(lines.join(' ')).toMatch(/same Wi-Fi|different Wi-Fi/);
  });

  it('reassures that SOS survives an offline device', () => {
    const lines = diagnoseFailure('offline', TARGET, PHYSICAL_ANDROID);
    expect(lines.join(' ')).toContain('Manual SOS still works offline');
  });

  it('has a distinct label per failure', () => {
    expect(failureLabel('refused')).toBe('Nothing listening');
    expect(failureLabel('timeout')).toBe('Timed out');
    expect(failureLabel(null)).toBe('Reachable');
  });
});

describe('checkConnection', () => {
  it('falls back to the last working address when the derived one went stale', async () => {
    // The router handed out a new LAN address to the computer: the address derived
    // from the dev server (192.168.1.20) no longer answers, but the previously
    // working one (192.168.1.99) does. The user should not have to retype it.
    await rememberWorkingBaseUrl('http://192.168.1.99:4001');
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith('http://192.168.1.99:4001')) return okResponse();
      throw new TypeError('Network request failed');
    });

    const result = await checkConnection({ fetchImpl: fetchImpl as never, timeoutMs: 50 });

    expect(result.ok).toBe(true);
    expect(result.baseUrl).toBe('http://192.168.1.99:4001');
    expect(result.tried.length).toBeGreaterThanOrEqual(2);
    expect(await getLastGoodBaseUrl()).toBe('http://192.168.1.99:4001');
  });

  it('keeps the configured target distinct so the UI can offer an explicit switch', async () => {
    // The banner decides whether to show "Use this address" by comparing these
    // two fields. If `target` were overwritten with the working address, the app
    // would look fine while every request still went to the dead one.
    await rememberWorkingBaseUrl('http://192.168.1.99:4001');
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.startsWith('http://192.168.1.99:4001')) return okResponse();
      throw new TypeError('Network request failed');
    });

    const result = await checkConnection({ fetchImpl: fetchImpl as never, timeoutMs: 50 });

    expect(result.baseUrl).toBe('http://192.168.1.99:4001');
    expect(result.target.baseUrl).toBe('http://192.168.1.20:4001');
    expect(result.baseUrl).not.toBe(result.target.baseUrl);
  });

  it('honours an adopted override on the next check', async () => {
    // What "Use this address" does: persist the working URL as the override.
    await setApiBaseUrlOverride('http://192.168.1.99:4001');
    const target = await getApiTarget();

    expect(target.baseUrl).toBe('http://192.168.1.99:4001');
    expect(target.source).toBe('override');
  });

  it('reports every candidate as tried when nothing answers', async () => {
    await rememberWorkingBaseUrl('http://192.168.1.99:4001');
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('Network request failed');
    });

    const result = await checkConnection({ fetchImpl: fetchImpl as never, timeoutMs: 50 });

    expect(result.ok).toBe(false);
    expect(result.failure).toBe('unreachable');
    expect(result.tried.length).toBeGreaterThanOrEqual(2);
    // The diagnosis must be actionable, never empty.
    expect(result.diagnosis.length).toBeGreaterThan(0);
  });

  it('surfaces a missing SMS provider even when the backend is healthy', async () => {
    const fetchImpl = vi.fn(async () =>
      okResponse({ ok: true, name: 'VigilGrace Backend', version: '1.0.0', smsProvider: 'unknown', channels: {} }),
    );

    const result = await checkConnection({ fetchImpl: fetchImpl as never, timeoutMs: 50 });

    expect(result.ok).toBe(true);
    expect(result.diagnosis.join(' ')).toMatch(/no SMS provider/i);
  });
});

describe('last-known-good memory', () => {
  it('round-trips through secure storage', async () => {
    await rememberWorkingBaseUrl('http://192.168.1.20:4001/');
    expect(await getLastGoodBaseUrl()).toBe('http://192.168.1.20:4001');
  });

  it('treats a missing entry as null rather than throwing', async () => {
    expect(await getLastGoodBaseUrl()).toBeNull();
  });
});
