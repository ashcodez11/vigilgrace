/**
 * TextBee integration tests (node --test).
 *
 * A loopback HTTP server speaks TextBee's documented wire contract, and the
 * backend is pointed at it with TEXTBEE_BASE_URL. That means these tests drive
 * the real route → dispatcher → provider path and assert the exact request the
 * phone gateway would receive, without any real SMS or any call to textbee.dev.
 *
 * What is pinned:
 *  - only verified, owner-scoped contacts are ever sent to the gateway
 *  - an SMS failure cannot block alert persistence or another channel
 *  - a timeout is reported as `outcome_unknown` and is not re-sent on retry
 *  - the API key and full phone numbers never appear in stored records or logs
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { createStore } from '../src/util/store.js';
import { newKem, newSigner, sealEnvelope, seededRandom } from './helpers/envelope-client.js';

const VERIFIED_PHONE = '+919000000001';
const UNVERIFIED_PHONE = '+919000000099';
const API_KEY = 'tb-test-key-do-not-leak';

const closers = [];
after(() => {
  for (const close of closers) close();
});

/** A fake TextBee gateway on 127.0.0.1. Records every request it receives. */
async function startGateway(sendBehaviour = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, headers: req.headers, raw });

    if (req.url !== '/api/v1/gateway/send-sms') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (sendBehaviour.delayMs) await new Promise((r) => setTimeout(r, sendBehaviour.delayMs));
    const status = sendBehaviour.status ?? 200;
    const body = sendBehaviour.body ?? { data: { success: true, smsBatchId: 'batch_test_1', recipientCount: 1 } };
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  closers.push(() => server.close());
  return { url, requests, close: () => server.close() };
}

async function startBackend() {
  const store = createStore({ file: null });
  // Contacts are verified through the mock provider (no SMS); the provider is
  // switched to textbee only for the alert itself.
  const env = { VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' };
  const server = createServer(buildApp({ store, env }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  closers.push(() => server.close());
  return { base: `http://127.0.0.1:${port}`, store, env };
}

async function request(base, method, path, body, token) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function registerUser(base, seed = 1) {
  const registered = await request(base, 'POST', '/auth/register', {
    email: `textbee-${Math.random().toString(36).slice(2)}@example.com`,
    password: 'correct-horse-battery',
    name: 'SMS Owner',
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const signer = newSigner(seed);
  const kem = newKem(seed);
  const keys = await request(
    base,
    'POST',
    '/auth/keys',
    {
      mlKemPublicKeyB64: Buffer.from(kem.publicKey).toString('base64'),
      mlDsaPublicKeyB64: Buffer.from(signer.publicKey).toString('base64'),
    },
    registered.body.token,
  );
  assert.equal(keys.status, 200);
  return { token: registered.body.token, user: registered.body.user, signer };
}

async function addContact(base, token, phone, { verified = true } = {}) {
  const created = await request(base, 'POST', '/contacts', { name: 'Contact', phone }, token);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  if (!verified) return created.body.contact;
  const sent = await request(base, 'POST', `/contacts/${created.body.contact.id}/send-verify`, undefined, token);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const done = await request(
    base,
    'POST',
    `/contacts/${created.body.contact.id}/verify`,
    { code: sent.body.devCode },
    token,
  );
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return done.body.contact;
}

async function serverKemKey(base) {
  const response = await request(base, 'GET', '/crypto/server-keys');
  assert.equal(response.status, 200);
  return Buffer.from(response.body.kemPublicKeyB64, 'base64');
}

function useTextbee(env, gatewayUrl, extra = {}) {
  env.VIGILGRACE_SMS_PROVIDER = 'textbee';
  env.TEXTBEE_API_KEY = API_KEY;
  env.TEXTBEE_DEVICE_ID = 'device-test-1';
  env.TEXTBEE_BASE_URL = gatewayUrl;
  Object.assign(env, extra);
}

function alertPayload(alertId, userId) {
  return {
    alertId,
    userId,
    createdAt: new Date().toISOString(),
    trigger: 'manual',
    location: { latitude: 12.9716, longitude: 77.5946, accuracyMeters: 9, timestamp: new Date().toISOString() },
    message: 'SOS triggered — immediate assistance requested.',
  };
}

describe('textbee emergency delivery', () => {
  it('messages only verified contacts, with the real location and no API key leak', async () => {
    const gateway = await startGateway();
    const { base, store, env } = await startBackend();
    const { token, user, signer } = await registerUser(base, 11);
    await addContact(base, token, VERIFIED_PHONE, { verified: true });
    await addContact(base, token, UNVERIFIED_PHONE, { verified: false });

    useTextbee(env, gateway.url);
    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: alertPayload('tb_ok', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(41),
    });
    const accepted = await request(base, 'POST', '/alerts', { envelope }, token);

    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.report.deliveryMode, 'textbee');
    assert.equal(accepted.body.report.status, 'delivered');
    assert.equal(accepted.body.report.results.length, 1, 'only verified contacts are dispatched');
    assert.equal(accepted.body.report.results[0].state, 'sent');
    assert.match(accepted.body.report.results[0].detail, /not confirmed/i);

    const sends = gateway.requests.filter((r) => r.url === '/api/v1/gateway/send-sms');
    assert.equal(sends.length, 1, 'exactly one SMS for one verified contact');
    assert.equal(sends[0].method, 'POST');
    assert.equal(sends[0].headers['x-api-key'], API_KEY);
    const body = JSON.parse(sends[0].raw);
    assert.deepEqual(body.recipients, [VERIFIED_PHONE]);
    assert.equal(body.deviceId, 'device-test-1');
    assert.match(body.message, /maps\.google\.com\/\?q=12\.971600,77\.594600/);
    assert.ok(!gateway.requests.some((r) => r.raw.includes(UNVERIFIED_PHONE)), 'unverified contact never sent');

    // The stored record and the job table hold no key, and no detail text (the
    // part that is surfaced in the app and copied into logs) holds a number.
    assert.ok(!JSON.stringify(store.data).includes(API_KEY), 'the API key is never persisted');
    const smsJob = store.data.deliveryJobs.find((j) => j.channel === 'sms');
    assert.ok(!String(smsJob.detail).includes(VERIFIED_PHONE));
    assert.ok(!JSON.stringify(accepted.body).includes(API_KEY));
    assert.equal(store.data.alerts.length, 1);
  });

  it('keeps the alert and the other channels when TextBee rejects the key', async () => {
    const gateway = await startGateway({ status: 401, body: { message: 'invalid api key' } });
    const { base, store, env } = await startBackend();
    const { token, user, signer } = await registerUser(base, 12);
    await addContact(base, token, VERIFIED_PHONE);

    useTextbee(env, gateway.url);
    env.VIGILGRACE_ALERT_WEBHOOK_URL = `${gateway.url}/alert-webhook`;

    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: alertPayload('tb_401', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(42),
    });
    const accepted = await request(base, 'POST', '/alerts', { envelope }, token);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));

    // The emergency is recorded even though its SMS channel failed.
    assert.equal(store.data.alerts.length, 1);
    assert.equal(store.data.alerts[0].id, 'tb_401');

    const smsJob = store.data.deliveryJobs.find((j) => j.channel === 'sms');
    const webhookJob = store.data.deliveryJobs.find((j) => j.channel === 'webhook');
    assert.equal(smsJob.state, 'failed');
    assert.match(smsJob.detail, /API key/);
    assert.equal(webhookJob.state, 'provider_accepted', 'a dead SMS channel does not stop the webhook');
    assert.ok(
      gateway.requests.some((r) => r.url === '/alert-webhook'),
      'the alert webhook was actually called',
    );
    // Only one SMS attempt: a permanent refusal is not retried in the same request.
    assert.equal(gateway.requests.filter((r) => r.url === '/api/v1/gateway/send-sms').length, 1);
  });

  it('reports a timeout as outcome_unknown and does not send a second SMS on retry', async () => {
    const gateway = await startGateway({ delayMs: 400 });
    const { base, store, env } = await startBackend();
    const { token, user, signer } = await registerUser(base, 13);
    await addContact(base, token, VERIFIED_PHONE);

    useTextbee(env, gateway.url, { TEXTBEE_TIMEOUT_MS: '120' });
    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: alertPayload('tb_timeout', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(43),
    });
    const accepted = await request(base, 'POST', '/alerts', { envelope }, token);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.deepEqual(
      accepted.body.report.results.map((r) => r.state),
      ['outcome_unknown'],
      'a timed-out send is neither success nor failure',
    );
    assert.match(accepted.body.report.results[0].detail, /NOT retried automatically/);

    const job = store.data.deliveryJobs.find((j) => j.channel === 'sms');
    assert.equal(job.state, 'outcome_unknown');

    // The user taps Retry: the same alert ID must not produce a second SMS that
    // may already have been queued by the gateway.
    const retried = await request(base, 'POST', '/alerts', { envelope }, token);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.duplicate, true);
    assert.equal(store.data.alerts.length, 1);
    assert.equal(
      gateway.requests.filter((r) => r.url === '/api/v1/gateway/send-sms').length,
      1,
      'an ambiguous send is never repeated automatically',
    );
    assert.equal(store.data.deliveryJobs.find((j) => j.channel === 'sms').state, 'outcome_unknown');
  });

  it('never sends anything when the provider is unconfigured, and still records the alert', async () => {
    const gateway = await startGateway();
    const { base, store, env } = await startBackend();
    const { token, user, signer } = await registerUser(base, 14);
    await addContact(base, token, VERIFIED_PHONE);

    // textbee selected but the device id is missing: resolveMode must fail closed.
    env.VIGILGRACE_SMS_PROVIDER = 'textbee';
    env.TEXTBEE_API_KEY = API_KEY;
    env.TEXTBEE_BASE_URL = gateway.url;

    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: alertPayload('tb_unconfigured', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(44),
    });
    const accepted = await request(base, 'POST', '/alerts', { envelope }, token);

    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.report.status, 'failed');
    assert.equal(accepted.body.report.deliveryMode, 'unknown');
    assert.match(accepted.body.report.results[0].detail, /No SMS provider is configured/);
    assert.equal(gateway.requests.length, 0, 'an incomplete configuration sends nothing');
    assert.equal(store.data.alerts.length, 1, 'the emergency is still recorded');
  });
});
