/**
 * Incident timeline intake (node --test, loopback only).
 *
 * Pins the four properties the client's local-first sync depends on:
 *  - a session is required, and events are scoped to their owner
 *  - replaying a batch is idempotent (the client retries freely)
 *  - an event can arrive before its alert exists (app killed mid-countdown)
 *  - `delivered` is only stored when a provider reference backs it
 *
 * No SMS, call or push provider is configured here; nothing leaves the machine.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { createStore } from '../src/util/store.js';

const servers = [];

async function startServer(env = {}) {
  const store = createStore({ file: null });
  const app = buildApp({ store, env });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, store };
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

async function registerUser(base) {
  const email = `incidents-${Math.random().toString(36).slice(2)}@example.com`;
  const registered = await post(base, '/auth/register', {
    email,
    password: 'correct-horse-battery',
    name: 'Incident Owner',
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  return { token: registered.body.token, user: registered.body.user };
}

const ALERT_ID = '11111111-2222-4333-8444-555555555555';

function event(over = {}) {
  return {
    id: `evt-${Math.random().toString(36).slice(2)}`,
    alertId: ALERT_ID,
    type: 'incident.countdown_started',
    at: new Date().toISOString(),
    ...over,
  };
}

describe('incident event intake', () => {
  it('requires a session', async () => {
    const { base } = await startServer();
    const response = await post(base, '/incidents/events', { events: [event()] });
    assert.equal(response.status, 401);
  });

  it('accepts an event whose alert does not exist yet', async () => {
    const { base, store } = await startServer();
    const { token } = await registerUser(base);

    const created = event({ type: 'incident.created', meta: { trigger: 'manual' } });
    const response = await post(base, '/incidents/events', { events: [created] }, token);

    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body.accepted, [created.id]);
    assert.equal(store.data.incidentEvents.length, 1);
  });

  it('is idempotent on event id, so a retry cannot duplicate the timeline', async () => {
    const { base, store } = await startServer();
    const { token } = await registerUser(base);
    const batch = { events: [event(), event()] };

    const first = await post(base, '/incidents/events', batch, token);
    const second = await post(base, '/incidents/events', batch, token);

    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    // Both replays are acknowledged, but only two rows exist.
    assert.equal(second.body.accepted.length, 2);
    assert.equal(store.data.incidentEvents.length, 2);
  });

  it('refuses an unknown event type instead of storing it', async () => {
    const { base } = await startServer();
    const { token } = await registerUser(base);

    const response = await post(
      base,
      '/incidents/events',
      { events: [event({ type: 'incident.made-up' })] },
      token,
    );

    assert.equal(response.status, 400);
    assert.equal(response.body.accepted.length, 0);
    assert.match(response.body.rejected[0].error, /Unknown event type/);
  });

  it('downgrades a delivered claim that has no provider reference', async () => {
    const { base, store } = await startServer();
    const { token } = await registerUser(base);

    await post(
      base,
      '/incidents/events',
      {
        events: [
          event({ type: 'channel.result', channel: 'sms', status: 'delivered', contactId: 'c1' }),
        ],
      },
      token,
    );

    // A 200 from a provider is not proof a handset received anything.
    assert.equal(store.data.incidentEvents[0].status, 'provider_accepted');
  });

  it('keeps a delivered claim that does have a provider reference', async () => {
    const { base, store } = await startServer();
    const { token } = await registerUser(base);

    await post(
      base,
      '/incidents/events',
      {
        events: [
          event({
            type: 'channel.result',
            channel: 'sms',
            status: 'delivered',
            contactId: 'c1',
            providerRef: 'SM1234567890',
          }),
        ],
      },
      token,
    );

    assert.equal(store.data.incidentEvents[0].status, 'delivered');
    assert.equal(store.data.incidentEvents[0].providerRef, 'SM1234567890');
  });

  it('rejects a status without its channel', async () => {
    const { base } = await startServer();
    const { token } = await registerUser(base);

    const response = await post(
      base,
      '/incidents/events',
      { events: [event({ type: 'channel.result', status: 'delivered' })] },
      token,
    );

    assert.equal(response.status, 400);
    assert.match(response.body.rejected[0].error, /channel.*status|status.*channel/i);
  });

  it('scopes reads to the owner', async () => {
    const { base } = await startServer();
    const owner = await registerUser(base);
    const other = await registerUser(base);

    await post(base, '/incidents/events', { events: [event()] }, owner.token);

    const mine = await get(base, `/incidents/${ALERT_ID}/events`, owner.token);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.events.length, 1);

    const theirs = await get(base, `/incidents/${ALERT_ID}/events`, other.token);
    assert.equal(theirs.status, 200);
    // Not found rather than forbidden: another user's incident must not even be
    // confirmed to exist.
    assert.equal(theirs.body.events.length, 0);
  });

  it('refuses events aimed at another account’s alert', async () => {
    const { base, store } = await startServer();
    const owner = await registerUser(base);
    const attacker = await registerUser(base);

    // The owner has an accepted alert under this id.
    store.data.alerts.push({
      id: ALERT_ID,
      userId: owner.user.id,
      status: 'delivered',
      deliveryMode: 'mock',
      createdAt: new Date().toISOString(),
    });

    const response = await post(
      base,
      '/incidents/events',
      { events: [event({ type: 'incident.cancelled' })] },
      attacker.token,
    );

    assert.equal(response.status, 400);
    assert.match(response.body.rejected[0].error, /another account/);
    assert.equal(store.data.incidentEvents.length, 0);
  });

  it('refuses events on an incident whose timeline already belongs to someone else', async () => {
    // Regression: with no row in `alerts` (a timeline can legitimately arrive
    // before its alert does), the ownership check used to find no owner and
    // accept the write — which then mirrored into the other account's incident.
    const { base, store } = await startServer();
    const owner = await registerUser(base);
    const attacker = await registerUser(base);

    const original = event({ type: 'incident.created' });
    await post(base, '/incidents/events', { events: [original] }, owner.token);

    const response = await post(
      base,
      '/incidents/events',
      { events: [event({ type: 'incident.cancelled', id: 'evt-intruder' })] },
      attacker.token,
    );

    assert.equal(response.status, 400);
    assert.match(response.body.rejected[0].error, /another account/);
    assert.equal(store.data.incidentEvents.length, 1);
    assert.equal(store.data.incidentEvents[0].id, original.id);
  });

  it('still accepts a second event from the account that owns the timeline', async () => {
    const { base, store } = await startServer();
    const owner = await registerUser(base);

    await post(
      base,
      '/incidents/events',
      { events: [event({ type: 'incident.created' })] },
      owner.token,
    );
    const second = await post(
      base,
      '/incidents/events',
      { events: [event({ type: 'incident.countdown_started' })] },
      owner.token,
    );

    assert.equal(second.status, 200);
    assert.equal(store.data.incidentEvents.length, 2);
  });

  it('reports the Supabase mirror as not configured rather than pretending', async () => {
    const { base } = await startServer({ SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '' });
    const { token } = await registerUser(base);

    const response = await post(base, '/incidents/events', { events: [event()] }, token);
    assert.equal(response.body.mirror.configured, false);
  });
});
