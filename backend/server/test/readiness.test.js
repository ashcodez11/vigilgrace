/**
 * Readiness regression tests (node --test, loopback only).
 *
 * The defect these pin: `/health` answered 200 while `smsProvider` was
 * `unknown`, so a monitoring system could report the emergency path healthy
 * while every SOS was being recorded as failed. Readiness must fail loudly,
 * distinguish "configured" from "credentials verified" from "can actually
 * deliver", and never leak a credential.
 *
 * No network: every probe uses an injected fetch.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { assessReadiness, configProvenance, probeSmsProvider, smsReadiness } from '../src/delivery/readiness.js';
import { createStore } from '../src/util/store.js';

const servers = [];
after(() => {
  for (const server of servers) server.close();
});

async function startServer(env = {}) {
  const store = createStore({ file: null });
  const server = createServer(buildApp({ store, env }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

const TWILIO_ENV = {
  VIGILGRACE_SMS_PROVIDER: 'twilio',
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000001',
  TWILIO_AUTH_TOKEN: 'super-secret-token-value',
  TWILIO_FROM: '+15005550006',
};

describe('smsReadiness (configuration only)', () => {
  it('reports an unconfigured backend as not ready, with an action', () => {
    const verdict = smsReadiness({});
    assert.equal(verdict.configured, false);
    assert.equal(verdict.state, 'unconfigured');
    assert.equal(verdict.productionCapable, false);
    assert.match(verdict.nextAction, /twilio|webhook|textbee/);
  });

  it('never treats mock as production capable', () => {
    const verdict = smsReadiness({ VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' });
    assert.equal(verdict.configured, true);
    assert.equal(verdict.state, 'simulated-only');
    assert.equal(verdict.productionCapable, false);
    assert.match(verdict.note, /no SMS/i);
  });

  it('treats mock without the explicit allow flag as unconfigured', () => {
    const verdict = smsReadiness({ VIGILGRACE_SMS_PROVIDER: 'mock' });
    assert.equal(verdict.state, 'unconfigured');
  });

  it('fails closed on an unknown provider name', () => {
    const verdict = smsReadiness({ ...TWILIO_ENV, VIGILGRACE_SMS_PROVIDER: 'twilo' });
    assert.equal(verdict.state, 'invalid');
    assert.equal(verdict.productionCapable, false);
  });

  it('accepts a fully configured Twilio setup as configured (unverified)', () => {
    const verdict = smsReadiness(TWILIO_ENV);
    assert.equal(verdict.configured, true);
    assert.equal(verdict.productionCapable, true);
    assert.equal(verdict.state, 'configured-unverified');
  });

  it('does not silently fall back when Twilio is selected but incomplete', () => {
    const env = { VIGILGRACE_SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1' };
    const verdict = smsReadiness(env);
    assert.equal(verdict.state, 'unconfigured');
    assert.equal(verdict.productionCapable, false);
    assert.match(verdict.problems.join(' '), /TWILIO_AUTH_TOKEN/);
  });
});

describe('probeSmsProvider (read-only credentials)', () => {
  it('skips the probe for mock mode', async () => {
    const verdict = await probeSmsProvider({
      env: { VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' },
      fetchImpl: async () => {
        throw new Error('must not be called');
      },
    });
    assert.equal(verdict.state, 'skipped');
  });

  it('verifies Twilio credentials without sending a message and never echoes secrets', async () => {
    const seen = [];
    const verdict = await probeSmsProvider({
      env: TWILIO_ENV,
      fetchImpl: async (url, init) => {
        seen.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ status: 'active' }) };
      },
    });
    assert.equal(verdict.state, 'verified');
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /Accounts\/AC00000000000000000000000000000001\.json$/);
    assert.match(seen[0].init.headers.Authorization, /^Basic /);
    assert.ok(!verdict.detail.includes(TWILIO_ENV.TWILIO_AUTH_TOKEN));
    assert.ok(!JSON.stringify(verdict).includes(TWILIO_ENV.TWILIO_AUTH_TOKEN));
  });

  it('reports rejected credentials as invalid', async () => {
    const verdict = await probeSmsProvider({
      env: TWILIO_ENV,
      fetchImpl: async () => ({ status: 401, json: async () => ({}) }),
    });
    assert.equal(verdict.state, 'invalid');
    assert.match(verdict.detail, /TWILIO_ACCOUNT_SID/);
    assert.ok(!verdict.detail.includes(TWILIO_ENV.TWILIO_AUTH_TOKEN));
  });

  it('reports a suspended account as invalid', async () => {
    const verdict = await probeSmsProvider({
      env: TWILIO_ENV,
      fetchImpl: async () => ({ status: 200, json: async () => ({ status: 'suspended' }) }),
    });
    assert.equal(verdict.state, 'invalid');
    assert.match(verdict.detail, /suspended/);
  });

  it('treats an unreachable provider as unverified, not as bad credentials', async () => {
    const verdict = await probeSmsProvider({
      env: TWILIO_ENV,
      fetchImpl: async () => {
        const err = new Error('getaddrinfo ENOTFOUND');
        err.name = 'TypeError';
        throw err;
      },
    });
    assert.equal(verdict.state, 'unreachable');
  });

  it('treats a Twilio 5xx as unverified', async () => {
    const verdict = await probeSmsProvider({
      env: TWILIO_ENV,
      fetchImpl: async () => ({ status: 503, json: async () => ({}) }),
    });
    assert.equal(verdict.state, 'unverified');
  });

  it('cannot verify a webhook without posting to it', async () => {
    const verdict = await probeSmsProvider({
      env: { VIGILGRACE_SMS_PROVIDER: 'webhook', VIGILGRACE_SMS_WEBHOOK_URL: 'https://example.test/hook' },
      fetchImpl: async () => {
        throw new Error('must not be called');
      },
    });
    assert.equal(verdict.attempted, false);
    assert.equal(verdict.state, 'unverified');
    assert.match(verdict.detail, /without sending/i);
  });
});

describe('assessReadiness', () => {
  it('is not ready when nothing is configured', async () => {
    const verdict = await assessReadiness({ env: {} });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.sms.state, 'unconfigured');
    assert.ok(verdict.warnings.length > 0);
  });

  it('is not ready in mock mode, even though mock is configured', async () => {
    const verdict = await assessReadiness({
      env: { VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' },
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.environment, 'development');
  });

  it('is ready for a configured provider even before the probe runs', async () => {
    const verdict = await assessReadiness({ env: TWILIO_ENV });
    assert.equal(verdict.ready, true);
    assert.equal(verdict.sms.live.state, 'skipped');
  });

  it('is NOT ready when the live probe proves the credentials wrong', async () => {
    const verdict = await assessReadiness({
      env: TWILIO_ENV,
      live: true,
      fetchImpl: async () => ({ status: 401, json: async () => ({}) }),
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.sms.live.state, 'invalid');
  });

  it('stays ready through a transient provider outage, with a warning', async () => {
    const verdict = await assessReadiness({
      env: TWILIO_ENV,
      live: true,
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    assert.equal(verdict.ready, true);
    assert.match(verdict.warnings.join(' '), /not verified/i);
  });
});

describe('configProvenance (which config the process actually loaded)', () => {
  const START = Date.UTC(2026, 9, 23, 3, 32, 2);

  it('says so when no env file was passed', () => {
    const provenance = configProvenance({ execArgv: [] });
    assert.equal(provenance.loaded, false);
    assert.equal(provenance.stale, false);
    assert.equal(provenance.nextAction, null);
  });

  it('parses both --env-file forms', () => {
    assert.deepEqual(
      configProvenance({ execArgv: ['--env-file=.env'], startedAt: START, statFile: () => null }).file,
      '.env',
    );
    assert.equal(
      configProvenance({
        execArgv: ['--env-file', 'secrets/.env'],
        cwd: '/srv/app',
        startedAt: START,
        statFile: () => null,
      }).file,
      '.env',
      'only the file name is exposed, never the directory layout',
    );
  });

  it('is not stale when the file predates the process', () => {
    const provenance = configProvenance({
      execArgv: ['--env-file=.env'],
      startedAt: START,
      statFile: () => ({ mtimeMs: START - 60_000 }),
    });
    assert.equal(provenance.stale, false);
    assert.equal(provenance.nextAction, null);
    assert.equal(provenance.readable, true);
  });

  it('flags an env file edited after the process started', () => {
    // The live failure: process booted 03:32:02, .env written at 03:38 with
    // VIGILGRACE_SMS_PROVIDER=textbee, server still reporting the old mock value.
    const provenance = configProvenance({
      execArgv: ['--env-file=.env'],
      startedAt: START,
      statFile: () => ({ mtimeMs: START + 6 * 60_000 }),
    });
    assert.equal(provenance.stale, true);
    assert.match(provenance.detail, /modified after this process started/);
    assert.match(provenance.nextAction, /[Rr]estart/);
  });

  it('does not throw when the env file cannot be read', () => {
    const provenance = configProvenance({
      execArgv: ['--env-file=.env'],
      startedAt: START,
      statFile: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    assert.equal(provenance.loaded, true);
    assert.equal(provenance.readable, false);
    assert.equal(provenance.stale, false);
    assert.match(provenance.detail, /cannot be read/);
  });

  it('warns in readiness but never turns a stale config into "not ready"', async () => {
    const verdict = await assessReadiness({
      env: TWILIO_ENV,
      config: configProvenance({
        execArgv: ['--env-file=.env'],
        startedAt: START,
        statFile: () => ({ mtimeMs: START + 6 * 60_000 }),
      }),
    });
    assert.equal(verdict.ready, true, 'readiness describes the loaded config, which is valid');
    assert.equal(verdict.config.stale, true);
    assert.match(verdict.warnings.join(' '), /restart/i);
  });
});

describe('GET /ready', () => {
  it('answers 503 when SMS cannot reach a handset', async () => {
    const base = await startServer({});
    const response = await fetch(`${base}/ready`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.ready, false);
    assert.equal(body.sms.state, 'unconfigured');
  });

  it('answers 503 in mock mode and says so', async () => {
    const base = await startServer({ VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' });
    const response = await fetch(`${base}/ready`);
    const body = await response.json();
    assert.equal(response.status, 503);
    assert.equal(body.sms.state, 'simulated-only');
  });

  it('answers 200 for a configured production provider', async () => {
    const base = await startServer(TWILIO_ENV);
    const response = await fetch(`${base}/ready`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.ready, true);
    assert.equal(body.sms.mode, 'twilio');
    assert.equal(body.sms.productionCapable, true);
  });

  it('reports which env file the process loaded', async () => {
    const base = await startServer(TWILIO_ENV);
    const body = await (await fetch(`${base}/ready`)).json();
    assert.equal(typeof body.config, 'object');
    assert.equal(typeof body.config.loaded, 'boolean');
    assert.equal(typeof body.config.stale, 'boolean');
    // Tests run without --env-file, so provenance must degrade quietly.
    assert.equal(body.config.loaded, false);
  });

  it('never returns the auth token in the body', async () => {
    const base = await startServer(TWILIO_ENV);
    const raw = await (await fetch(`${base}/ready`)).text();
    assert.ok(!raw.includes(TWILIO_ENV.TWILIO_AUTH_TOKEN));
  });
});
