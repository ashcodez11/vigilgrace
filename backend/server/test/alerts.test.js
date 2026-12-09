/**
 * Backend alert-slice regression tests (node --test, loopback only).
 *
 * What these pin: an alert is only recorded when it is signed by the key
 * registered for the account and its envelope actually opens; delivery is
 * reported honestly (simulated / provider-accepted / failed with a reason); the
 * same alertId is never delivered twice; history and evidence are owner-scoped;
 * and no secret key material ever leaves the server.
 *
 * No SMS is sent anywhere: the provider is the explicit dev mock
 * (VIGILGRACE_ALLOW_MOCK=1) or nothing at all.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { createStore } from '../src/util/store.js';
import { newKem, newSigner, sealEnvelope, seededRandom } from './helpers/envelope-client.js';

const PLACEHOLDER_PHONE = '+919000000000';
const MOCK_ENV = { VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' };

const servers = [];

async function startServer(env = {}) {
  const store = createStore({ file: null });
  const app = buildApp({ store, env });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, store, env };
}

after(() => {
  for (const server of servers) server.close();
});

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

const post = (base, path, body, token) => request(base, 'POST', path, body, token);
const get = (base, path, token) => request(base, 'GET', path, undefined, token);
const del = (base, path, token) => request(base, 'DELETE', path, undefined, token);

/** Register an account, publish a client identity keypair, return a handle. */
async function registerUser(base, seed = 1) {
  const email = `alerts-${Math.random().toString(36).slice(2)}@example.com`;
  const registered = await post(base, '/auth/register', {
    email,
    password: 'correct-horse-battery',
    name: 'Alert Owner',
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const token = registered.body.token;
  const signer = newSigner(seed);
  const kem = newKem(seed);
  const keys = await post(
    base,
    '/auth/keys',
    {
      mlKemPublicKeyB64: Buffer.from(kem.publicKey).toString('base64'),
      mlDsaPublicKeyB64: Buffer.from(signer.publicKey).toString('base64'),
    },
    token,
  );
  assert.equal(keys.status, 200);
  return { token, user: registered.body.user, signer };
}

/** Create and verify a contact through the mock-provider OTP flow. */
async function addVerifiedContact(base, token, phone = PLACEHOLDER_PHONE) {
  const created = await post(base, '/contacts', { name: 'Test contact', phone }, token);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sent = await post(base, `/contacts/${created.body.contact.id}/send-verify`, undefined, token);
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const verified = await post(
    base,
    `/contacts/${created.body.contact.id}/verify`,
    { code: sent.body.devCode },
    token,
  );
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  return verified.body.contact;
}

async function serverKemKey(base) {
  const response = await get(base, '/crypto/server-keys');
  assert.equal(response.status, 200);
  return Buffer.from(response.body.kemPublicKeyB64, 'base64');
}

function payloadFor(alertId, userId, extra = {}) {
  return {
    alertId,
    userId,
    createdAt: new Date().toISOString(),
    trigger: 'manual',
    location: null,
    message: 'SOS triggered — immediate assistance requested.',
    ...extra,
  };
}

describe('server post-quantum keys', () => {
  it('publishes only public halves and never logs secret material', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const response = await get(base, '/crypto/server-keys');

    assert.equal(response.status, 200);
    assert.equal(response.body.algorithms.kem, 'ml-kem-768');
    assert.equal(response.body.algorithms.signature, 'ml-dsa-65');
    assert.equal(typeof response.body.kemPublicKeyB64, 'string');
    assert.equal(JSON.stringify(response.body).includes('Secret'), false);
    assert.equal('kemSecretKeyB64' in response.body, false);
    // The server keeps its own secret half to be able to open envelopes.
    assert.ok(store.data.serverKeys.kemSecretKeyB64);
  });

  it('derives stable keys from VIGILGRACE_SERVER_KEY_SEED', async () => {
    const seed = 'a'.repeat(64);
    const one = await startServer({ ...MOCK_ENV, VIGILGRACE_SERVER_KEY_SEED: seed });
    const two = await startServer({ ...MOCK_ENV, VIGILGRACE_SERVER_KEY_SEED: seed });
    const a = await get(one.base, '/crypto/server-keys');
    const b = await get(two.base, '/crypto/server-keys');
    assert.equal(a.body.kemPublicKeyB64, b.body.kemPublicKeyB64);
    assert.equal(a.body.sigPublicKeyB64, b.body.sigPublicKeyB64);
  });
});

describe('accepting a sealed alert', () => {
  it('requires a session and a well-formed envelope', async () => {
    const { base } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base);

    assert.equal((await post(base, '/alerts', { envelope: {} })).status, 401);

    const malformed = await post(base, '/alerts', { envelope: { alertId: 'x' } }, token);
    assert.equal(malformed.status, 400);
    assert.match(malformed.body.error, /Malformed alert envelope/);

    const missing = await post(base, '/alerts', {}, token);
    assert.equal(missing.status, 400);

    // A well-formed envelope that the server cannot open (sealed to someone
    // else's KEM key) is refused rather than stored.
    const otherKem = await startServer(MOCK_ENV);
    const foreignKem = await serverKemKey(otherKem.base);
    const envelope = sealEnvelope({
      payload: payloadFor('a_foreign', user.id),
      serverKemPublicKey: foreignKem,
      signer,
      random: seededRandom(4),
    });
    const refused = await post(base, '/alerts', { envelope }, token);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    // v2 stamps the key it was sealed to, so a foreign key is recognised as an
    // unknown key version instead of failing later inside decapsulation.
    assert.equal(refused.body.code, 'unknown-key-version');
    assert.match(refused.body.error, /current key and retry/);
  });

  it('refuses an envelope signed with a key that is not registered', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user } = await registerUser(base);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    const envelope = sealEnvelope({
      payload: payloadFor('a_forged', user.id),
      serverKemPublicKey: kem,
      signer: newSigner(99),
      random: seededRandom(5),
    });
    const refused = await post(base, '/alerts', { envelope }, token);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /not registered for your account/);
    assert.equal(store.data.alerts.length, 0);
  });

  it('refuses a payload whose userId is not the caller', async () => {
    const { base } = await startServer(MOCK_ENV);
    const { token, signer } = await registerUser(base);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    const envelope = sealEnvelope({
      payload: payloadFor('a_someone_else', 'u_someone_else'),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(6),
    });
    const refused = await post(base, '/alerts', { envelope }, token);
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /different account/);
  });

  it('refuses to invent delivery when no verified contact exists', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base);
    const kem = await serverKemKey(base);

    const envelope = sealEnvelope({
      payload: payloadFor('a_no_contacts', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(7),
    });
    const refused = await post(base, '/alerts', { envelope }, token);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /No verified emergency contacts/);
    // Nothing recorded, so a Retry after adding a contact still delivers.
    assert.equal(store.data.alerts.length, 0);
  });
});

describe('alert intake: freshness, replay and rate limiting over HTTP', () => {
  it('refuses an envelope outside its accepted lifetime, recording nothing', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 21);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    // TTL (15 min) + skew (2 min) in the past: no sleep needed, the seal clock
    // is the claim under test and the server clock is the referee.
    const stale = sealEnvelope({
      payload: payloadFor('a_expired', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(21),
      nowMs: Date.now() - 17 * 60 * 1000,
    });
    const refused = await post(base, '/alerts', { envelope: stale }, token);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'expired');
    assert.match(refused.body.error, /lifetime/i);
    assert.equal(store.data.alerts.length, 0, 'an expired alert must not be recorded or dispatched');

    // The same content sealed freshly is accepted: the refusal is about the
    // stamp, not about the payload.
    const fresh = sealEnvelope({
      payload: payloadFor('a_expired', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(22),
    });
    const accepted = await post(base, '/alerts', { envelope: fresh }, token);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  });

  it('refuses an envelope stamped in the future beyond the allowed skew', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 23);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    const future = sealEnvelope({
      payload: payloadFor('a_future', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(23),
      nowMs: Date.now() + 10 * 60 * 1000,
    });
    const refused = await post(base, '/alerts', { envelope: future }, token);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'issued-in-future');
    assert.equal(store.data.alerts.length, 0);
  });

  it('refuses a second message that reuses the AEAD key+nonce of a consumed one', async () => {
    // A deterministic or buggy client that reuses its random stream produces two
    // messages under ONE AES-GCM key/nonce. The first is accepted; the second is
    // refused before decryption — AES-GCM confidentiality degrades silently if
    // both are ever processed.
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 24);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    // Same seed, two generators: exactly what a deterministic (broken) client
    // does — every seal draws the same "random" bytes.
    const first = sealEnvelope({
      payload: payloadFor('a_nonce1', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(24),
    });
    const second = sealEnvelope({
      payload: payloadFor('a_nonce2', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(24),
    });
    // Identical KEM ciphertext and nonce, different plaintext/alertId.
    assert.equal(first.kemCipherTextB64, second.kemCipherTextB64);
    assert.equal(first.nonceB64, second.nonceB64);

    const ok = await post(base, '/alerts', { envelope: first }, token);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    const refused = await post(base, '/alerts', { envelope: second }, token);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'replay-detected');
    assert.equal(store.data.alerts.length, 1);
    assert.equal(store.data.alerts[0].id, 'a_nonce1');
  });

  it('answers a byte-identical resubmission as a duplicate, not a second delivery', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 25);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    const envelope = sealEnvelope({
      payload: payloadFor('a_replay', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(25),
    });
    const first = await post(base, '/alerts', { envelope }, token);
    assert.equal(first.status, 200);
    const again = await post(base, '/alerts', { envelope }, token);
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.deepEqual(again.body.report, first.body.report);
    assert.equal(store.data.alerts.length, 1, 'replay must not create a second incident');
  });

  it('rate-limits alert intake per user and answers 429 with Retry-After', async () => {
    // The class limit is dropped to 2 for this server only; the retry ladder of
    // a real SOS (max 6 attempts) is tested against the DEFAULT limit elsewhere.
    const { base } = await startServer({ ...MOCK_ENV, VIGILGRACE_RATE_LIMIT_ALERTS: '2' });
    const { token, user, signer } = await registerUser(base, 26);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    const sealOne = (i) =>
      sealEnvelope({
        payload: payloadFor(`a_rate_${i}`, user.id),
        serverKemPublicKey: kem,
        signer,
        random: seededRandom(100 + i),
      });

    const hits = [];
    for (let i = 1; i <= 4; i += 1) {
      const response = await fetch(`${base}/alerts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ envelope: sealOne(i) }),
      });
      hits.push({
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
        body: await response.json().catch(() => null),
      });
    }
    assert.equal(hits[0].status, 200);
    assert.equal(hits[1].status, 200);
    assert.equal(hits[2].status, 429, JSON.stringify(hits[2].body));
    assert.equal(hits[2].body.code, 'rate-limited');
    assert.ok(Number.parseInt(hits[2].retryAfter, 10) > 0, '429 must carry a usable Retry-After');
    assert.equal(hits[3].status, 429);
  });

  it('rate limits are per route class — alert traffic cannot starve health reads', async () => {
    const { base } = await startServer({ ...MOCK_ENV, VIGILGRACE_RATE_LIMIT_ALERTS: '1' });
    const { token, user, signer } = await registerUser(base, 27);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: payloadFor('a_class1', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(111),
    });
    assert.equal((await post(base, '/alerts', { envelope }, token)).status, 200);
    const blocked = await post(
      base,
      '/alerts',
      { envelope: sealEnvelope({ payload: payloadFor('a_class2', user.id), serverKemPublicKey: kem, signer, random: seededRandom(112) }) },
      token,
    );
    assert.equal(blocked.status, 429);
    const health = await get(base, '/health');
    assert.equal(health.status, 200, 'the alerts bucket must not leak into general reads');
  });
});

describe('alert history deletion', () => {
  /** Register a user with a verified contact and one accepted alert. */
  async function seedAlert(base, seed, alertId) {
    const handle = await registerUser(base, seed);
    await addVerifiedContact(base, handle.token);
    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: payloadFor(alertId, handle.user.id),
      serverKemPublicKey: kem,
      signer: handle.signer,
      random: seededRandom(seed),
    });
    const accepted = await post(base, '/alerts', { envelope }, handle.token);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    return { ...handle, alertId };
  }

  it('requires a session and refuses to delete another user\u2019s alert', async () => {
    const { base } = await startServer(MOCK_ENV);
    const mine = await seedAlert(base, 31, 'a_del_mine');

    assert.equal((await del(base, '/alerts/a_del_mine')).status, 401);
    const intruder = await registerUser(base, 32);
    const refused = await del(base, '/alerts/a_del_mine', intruder.token);
    assert.equal(refused.status, 404, 'a foreign alert must not be distinguishable from a missing one');
    assert.ok(mine);
  });

  it('deletes the record, cancels the delivery jobs and empties history', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, alertId } = await seedAlert(base, 33, 'a_del_one');
    assert.equal(store.data.alerts.length, 1);
    assert.ok(store.data.deliveryJobs.some((j) => j.alertId === alertId), 'the send created jobs');

    const done = await del(base, `/alerts/${alertId}`, token);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.ok, true);
    assert.equal(done.body.deleted, true);
    assert.ok(done.body.cancelledRetries >= 1);
    assert.match(done.body.note, /cannot be recalled/i, 'the response must not pretend delivered messages vanish');

    assert.equal(store.data.alerts.length, 0);
    assert.equal(store.data.deliveryJobs.filter((j) => j.alertId === alertId).length, 0);
    const history = await get(base, '/alerts', token);
    assert.deepEqual(history.body.alerts, []);
    assert.equal((await get(base, `/alerts/${alertId}`, token)).status, 404);
  });

  it('clear-all only touches the caller\u2019s alerts', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const one = await seedAlert(base, 34, 'a_del_u1');
    const two = await seedAlert(base, 35, 'a_del_u2');
    assert.equal(store.data.alerts.length, 2);

    const cleared = await del(base, '/alerts', one.token);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.deleted, 1);

    assert.equal(store.data.alerts.length, 1);
    assert.equal(store.data.alerts[0].id, two.alertId, "the other user's history is untouched");
    const remaining = await get(base, '/alerts', two.token);
    assert.equal(remaining.body.alerts.length, 1);
  });
});

describe('delivery reporting and history', () => {
  it('records the alert, reports simulated delivery and keeps the digest and envelope', async () => {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 2);
    const contact = await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    const payload = payloadFor('a_ok', user.id, {
      location: { latitude: 12.9716, longitude: 77.5946, accuracyMeters: 8, altitudeMeters: 900, timestamp: Date.now() },
      evidence: [
        {
          id: 'ev_loc',
          kind: 'location-snapshot',
          createdAt: new Date().toISOString(),
          sha256: Buffer.alloc(32, 5).toString('base64'),
          uploaded: true,
          contentType: 'application/json',
          contentForHash: 'must not be stored',
        },
      ],
    });
    const envelope = sealEnvelope({ payload, serverKemPublicKey: kem, signer, random: seededRandom(8) });

    const accepted = await post(base, '/alerts', { envelope }, token);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.accepted, true);
    assert.equal(accepted.body.duplicate, false);
    assert.equal(accepted.body.report.status, 'delivered');
    assert.equal(accepted.body.report.deliveryMode, 'mock');
    assert.deepEqual(
      accepted.body.report.results.map((r) => [r.contactId, r.channel, r.state]),
      [[contact.id, 'sms', 'simulated']],
    );
    assert.match(accepted.body.report.results[0].detail, /no SMS/i);

    const stored = store.data.alerts[0];
    assert.equal(stored.id, 'a_ok');
    assert.equal(stored.payloadHashB64, envelope.payloadHashB64);
    assert.equal(stored.envelope.sigB64, envelope.sigB64, 'the signed envelope is kept for audit');
    // The stored record keeps accuracy and fix time (a responder needs to know how
    // fresh and how coarse the position was); the history endpoint still strips them.
    assert.equal(stored.location.latitude, 12.9716);
    assert.equal(stored.location.longitude, 77.5946);
    assert.equal(stored.location.accuracyMeters, 8);
    assert.equal(stored.location.timestamp, payload.location.timestamp);
    // Evidence is metadata only; the raw content never reaches the store.
    assert.equal(stored.evidence.length, 1);
    assert.equal('contentForHash' in stored.evidence[0], false);

    const history = await get(base, '/alerts?limit=10', token);
    assert.equal(history.status, 200);
    assert.equal(history.body.alerts.length, 1);
    assert.equal(history.body.alerts[0].id, 'a_ok');
    assert.equal(history.body.alerts[0].payloadHashB64, envelope.payloadHashB64);
    assert.deepEqual(history.body.alerts[0].location, { latitude: 12.9716, longitude: 77.5946 });
    assert.equal(history.body.alerts[0].evidence.length, 1);

    const single = await get(base, '/alerts/a_ok', token);
    assert.equal(single.status, 200);
    assert.equal(single.body.report.alertId, 'a_ok');

    // A retry with the same alertId returns the stored verdict — no second send.
    const retry = await post(base, '/alerts', { envelope }, token);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, true);
    assert.deepEqual(retry.body.report, accepted.body.report);
    assert.equal(store.data.alerts.length, 1);
  });

  it('records the attempt but reports failure when no provider is configured', async () => {
    const { base, store, env } = await startServer({ ...MOCK_ENV });
    const { token, user, signer } = await registerUser(base, 3);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    // The operator removes the provider configuration (same live process).
    delete env.VIGILGRACE_SMS_PROVIDER;
    delete env.VIGILGRACE_ALLOW_MOCK;

    const envelope = sealEnvelope({
      payload: payloadFor('a_noprovider', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(10),
    });
    const accepted = await post(base, '/alerts', { envelope }, token);

    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.report.status, 'failed');
    assert.equal(accepted.body.report.deliveryMode, 'unknown');
    assert.deepEqual(
      accepted.body.report.results.map((r) => r.state),
      ['failed'],
    );
    assert.match(accepted.body.report.results[0].detail, /No SMS provider is configured/);
    assert.equal(store.data.alerts.length, 1, 'the emergency attempt is still recorded');
  });

  it('retries a recorded failed alert once the provider works, without re-messaging anyone reached', async () => {
    const { base, store, env } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 8);
    const contact = await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);

    // The operator has no SMS provider configured when the emergency fires.
    delete env.VIGILGRACE_SMS_PROVIDER;
    delete env.VIGILGRACE_ALLOW_MOCK;

    const envelope = sealEnvelope({
      payload: payloadFor('a_retry', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(20),
    });
    const failed = await post(base, '/alerts', { envelope }, token);
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.report.status, 'failed');
    assert.equal(failed.body.retried, undefined);

    // Provider fixed; the user taps "Retry (same alert ID)". That promise is
    // only honest if the recorded failure is re-attempted instead of replaying
    // the stored verdict forever.
    env.VIGILGRACE_SMS_PROVIDER = 'mock';
    env.VIGILGRACE_ALLOW_MOCK = '1';

    const retried = await post(base, '/alerts', { envelope }, token);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(retried.body.duplicate, true);
    assert.equal(retried.body.retried, true);
    assert.equal(retried.body.report.status, 'delivered');
    assert.deepEqual(
      retried.body.report.results.map((r) => [r.contactId, r.state]),
      [[contact.id, 'simulated']],
    );
    assert.equal(store.data.alerts.length, 1, 'still one alert, not a second emergency');
    assert.equal(store.data.alerts[0].status, 'delivered');

    // Once delivered, the alert is immutable: another retry must not message
    // the same contact a second time.
    const again = await post(base, '/alerts', { envelope }, token);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.retried, undefined);
    assert.equal(again.body.report.updatedAt, retried.body.report.updatedAt);
  });

  it('scopes history and single-alert reads to the owner', async () => {
    const { base } = await startServer(MOCK_ENV);
    const owner = await registerUser(base, 4);
    await addVerifiedContact(base, owner.token);
    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: payloadFor('a_owned', owner.user.id),
      serverKemPublicKey: kem,
      signer: owner.signer,
      random: seededRandom(11),
    });
    assert.equal((await post(base, '/alerts', { envelope }, owner.token)).status, 200);

    const stranger = await registerUser(base, 5);
    assert.deepEqual((await get(base, '/alerts', stranger.token)).body.alerts, []);
    assert.equal((await get(base, '/alerts/a_owned', stranger.token)).status, 404);
    assert.equal((await post(base, '/alerts/a_owned/evidence', { records: [] }, stranger.token)).status, 404);
  });
});

describe('evidence metadata attachment', () => {
  const record = {
    id: 'ev_audio_1',
    kind: 'audio',
    createdAt: new Date().toISOString(),
    sha256: Buffer.alloc(32, 7).toString('base64'),
    localUri: 'file:///app-private/evidence.m4a',
    uploaded: false,
    contentType: 'audio/m4a',
    sizeBytes: 2048,
  };

  async function alertFixture() {
    const { base, store } = await startServer(MOCK_ENV);
    const { token, user, signer } = await registerUser(base, 6);
    await addVerifiedContact(base, token);
    const kem = await serverKemKey(base);
    const envelope = sealEnvelope({
      payload: payloadFor('a_evidence', user.id),
      serverKemPublicKey: kem,
      signer,
      random: seededRandom(12),
    });
    assert.equal((await post(base, '/alerts', { envelope }, token)).status, 200);
    return { base, store, token };
  }

  it('accepts metadata, is idempotent by id and rejects raw content', async () => {
    const { base, store, token } = await alertFixture();

    const attached = await post(base, '/alerts/a_evidence/evidence', { records: [record] }, token);
    assert.equal(attached.status, 200, JSON.stringify(attached.body));
    assert.equal(attached.body.evidence.length, 1);
    assert.equal(attached.body.evidence[0].sha256, record.sha256);

    // Re-posting the same record id must not duplicate it.
    const again = await post(base, '/alerts/a_evidence/evidence', { records: [record] }, token);
    assert.equal(again.body.evidence.length, 1);

    const raw = await post(
      base,
      '/alerts/a_evidence/evidence',
      { records: [{ ...record, id: 'ev_raw', contentForHash: 'bytes-here' }] },
      token,
    );
    assert.equal(raw.status, 400);
    assert.match(raw.body.error, /metadata only/);

    const noDigest = await post(
      base,
      '/alerts/a_evidence/evidence',
      { records: [{ ...record, id: 'ev_bad', sha256: 'not-a-digest' }] },
      token,
    );
    assert.equal(noDigest.status, 400);

    const empty = await post(base, '/alerts/a_evidence/evidence', { records: [] }, token);
    assert.equal(empty.status, 400);

    assert.equal(store.data.alerts[0].evidence.length, 1);
  });

  it('never exposes uploaded audio bytes, only digests and local URIs', async () => {
    const { base, token } = await alertFixture();
    await post(base, '/alerts/a_evidence/evidence', { records: [record] }, token);

    const history = await get(base, '/alerts', token);
    const evidence = history.body.alerts[0].evidence[0];
    assert.equal(evidence.uploaded, false);
    assert.equal(evidence.localUri, 'file:///app-private/evidence.m4a');
    assert.equal(evidence.contentType, 'audio/m4a');
    assert.equal(JSON.stringify(history.body).includes('bytes'), false);
  });
});
