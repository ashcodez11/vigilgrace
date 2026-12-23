/**
 * The real incident route + the real Supabase adapter, end to end.
 *
 * This is the file that answers "does the application path actually mirror an
 * incident?" — not "does the adapter work in isolation" (persistence.test.js)
 * and not "does a hand-built script work" (scripts/verify-supabase.mjs). It
 * drives buildApp over a loopback socket, with a stubbed fetch standing in for
 * Supabase, and inspects exactly what the app sent.
 *
 * The distinction matters: the standalone script once passed while the app path
 * wrote nothing, because the app's account ids are not uuids and the `uuid`
 * columns rejected every row.
 *
 * Nothing leaves the machine: no Supabase credential, no SMS provider, no
 * emergency call. All accounts and incidents here are synthetic.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { isUuid, supabaseIncidentId, supabaseUserId } from '../src/persistence/supabase.js';
import { createStore } from '../src/util/store.js';

const servers = [];

// Shape only — never a real credential.
const SECRET_KEY = 'sb_secret_TESTONLYnotarealkeyvalue';
const SUPABASE_ENV = {
  SUPABASE_URL: 'https://mirror.test.supabase.co',
  SUPABASE_SECRET_KEY: SECRET_KEY,
  // Rate limiting is orthogonal to this test and would turn a burst into 429s.
  VIGILGRACE_RATE_LIMIT_DISABLED: '1',
};

/**
 * A stand-in for the Supabase REST API.
 *
 * `mode` is mutable so one test can take the mirror down and bring it back
 * without restarting the app.
 */
function supabaseStub(mode = 'ok') {
  const behaviour = { mode, delayMs: 400 };
  const calls = [];
  /**
   * A tiny fake of the two mirrored tables.
   *
   * It models the properties the adapter now relies on: an ignored conflict
   * never modifies an existing row (so an owner cannot be re-keyed), a scoped
   * PATCH matches only rows that pass its filters, and an incident's owner is
   * fixed at creation.
   */
  const incidents = new Map();
  const events = new Map();

  const reply = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
    json: async () => payload ?? [],
  });

  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    const method = init.method ?? 'GET';
    calls.push({ url: href, init });

    if (behaviour.mode === 'timeout') {
      // No HTTP answer: the write may or may not have been applied.
      throw new SyntaxError('The operation was aborted due to timeout');
    }
    if (behaviour.mode === 'down') {
      return reply(503, { message: 'mirror unavailable' });
    }
    if (behaviour.mode === 'slow') {
      // Slower than the response budget: the API must answer "pending" and let
      // this finish in the background.
      await new Promise((resolve) => setTimeout(resolve, behaviour.delayMs));
    }

    const query = href.split('?')[1] ?? '';
    const params = new URLSearchParams(query);
    const eq = (name) => {
      const raw = params.get(name);
      return raw ? raw.replace(/^eq\./, '') : null;
    };
    const body = init.body ? JSON.parse(init.body) : undefined;

    if (href.includes('/incidents')) {
      const id = eq('id');
      const owner = eq('user_id');
      if (method === 'POST') {
        for (const row of body ?? []) {
          // ON CONFLICT DO NOTHING: the stored owner is never replaced.
          if (!incidents.has(row.id)) incidents.set(row.id, row.user_id);
        }
        return reply(201);
      }
      if (method === 'GET') {
        return reply(
          200,
          [...incidents.entries()]
            .filter(([rowId]) => !id || rowId === id)
            .map(([rowId, userId]) => ({ id: rowId, user_id: userId })),
        );
      }
      if (method === 'PATCH') {
        const stored = incidents.get(id);
        if (!stored) return reply(200, []);
        if (owner && owner !== stored) return reply(200, []);
        return reply(200, [{ id, user_id: stored }]);
      }
    }

    if (href.includes('/incident_events')) {
      if (method === 'POST') {
        for (const row of body ?? []) {
          if (events.has(row.id)) continue;
          const stored = incidents.get(row.incident_id);
          if (!stored) return reply(409, { message: 'parent missing' });
          if (stored !== row.user_id) return reply(403, { message: 'owner mismatch' });
          events.set(row.id, row);
        }
        return reply(201);
      }
      if (method === 'GET') {
        const incidentId = eq('incident_id');
        return reply(
          200,
          [...events.values()].filter((row) => !incidentId || row.incident_id === incidentId),
        );
      }
    }

    return reply(404, { message: 'not found' });
  };

  return { behaviour, calls, fetchImpl, incidents, events };
}

async function startServer(env = {}, stub = supabaseStub()) {
  const store = createStore({ file: null });
  // No backoff in tests: the schedule is asserted in persistence.test.js.
  const app = buildApp({ store, env, fetchImpl: stub.fetchImpl, mirrorRetryDelaysMs: [0, 0] });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}`, store, stub };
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
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
}

const post = (base, path, body, token) => request(base, 'POST', path, body, token);
const get = (base, path, token) => request(base, 'GET', path, undefined, token);

async function registerUser(base, label = 'mirror') {
  const email = `${label}-${Math.random().toString(36).slice(2)}@example.com`;
  const registered = await post(base, '/auth/register', {
    email,
    password: 'correct-horse-battery',
    name: 'Mirror Owner',
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  return { token: registered.body.token, user: registered.body.user };
}

let counter = 0;
function event(over = {}) {
  counter += 1;
  return {
    id: `evt-${Date.now()}-${counter}`,
    alertId: '11111111-2222-4333-8444-555555555555',
    type: 'incident.countdown_started',
    at: new Date().toISOString(),
    ...over,
  };
}

/** The outbound Supabase writes, grouped by table. */
function mirrorWrites(calls) {
  const incident = calls.find(
    (c) => c.init.method === 'POST' && /\/rest\/v1\/incidents\?/.test(c.url),
  );
  const events = calls.find(
    (c) => c.init.method === 'POST' && /\/rest\/v1\/incident_events\?/.test(c.url),
  );
  return {
    incident,
    events,
    incidentBody: incident ? JSON.parse(incident.init.body) : [],
    eventBody: events ? JSON.parse(events.init.body) : [],
  };
}

describe('incident events → Supabase mirror (real routes)', () => {
  it('mirrors the authenticated user’s events with ids the uuid columns accept', async () => {
    const { base, stub } = await startServer(SUPABASE_ENV);
    const { token, user } = await registerUser(base);
    const created = event({ type: 'incident.created', meta: { trigger: 'manual' } });
    const countdown = event();

    const response = await post(
      base,
      '/incidents/events',
      { events: [created, countdown] },
      token,
    );

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.accepted, [created.id, countdown.id]);
    // The copy landed, and the response says so instead of assuming it.
    assert.equal(response.body.mirror.state, 'synced');
    assert.equal(response.body.mirror.configured, true);
    assert.equal(response.body.mirror.error, null);

    const { incidentBody, eventBody, incident } = mirrorWrites(stub.calls);
    assert.equal(incidentBody.length, 1);
    assert.equal(eventBody.length, 2);

    // The account id is `u_<opaque>`, which a uuid column rejects. The row must
    // carry the mapped id, and the events must agree with it.
    assert.equal(isUuid(incidentBody[0].user_id), true);
    assert.equal(incidentBody[0].user_id, supabaseUserId(user.id));
    assert.equal(isUuid(eventBody[0].user_id), true);
    assert.equal(eventBody[0].user_id, incidentBody[0].user_id);

    // Foreign key: every event points at the parent row that was just written.
    const parentId = supabaseIncidentId(created.alertId);
    assert.equal(incidentBody[0].id, parentId);
    assert.ok(eventBody.every((row) => row.incident_id === parentId));

    // Auth contract: a secret key travels on `apikey` only.
    assert.equal(incident.init.headers.apikey, SECRET_KEY);
    assert.equal(incident.init.headers.Authorization, undefined);

    // The credential must never reach the client.
    assert.ok(!response.text.includes(SECRET_KEY));
    assert.ok(!response.text.includes('TESTONLY'));
  });

  it('mirrors nothing for an unauthenticated request', async () => {
    const { base, stub } = await startServer(SUPABASE_ENV);

    const response = await post(base, '/incidents/events', { events: [event()] });

    assert.equal(response.status, 401);
    assert.equal(stub.calls.length, 0);
  });

  it('refuses another account’s incident and mirrors nothing', async () => {
    const { base, store, stub } = await startServer(SUPABASE_ENV);
    const owner = await registerUser(base, 'owner');
    const other = await registerUser(base, 'other');
    store.data.alerts.push({
      id: event().alertId,
      userId: owner.user.id,
      status: 'delivered',
      deliveryMode: 'mock',
      createdAt: new Date().toISOString(),
    });

    const response = await post(base, '/incidents/events', { events: [event()] }, other.token);

    assert.equal(response.status, 400);
    assert.match(response.body.rejected[0].error, /another account/);
    assert.equal(store.data.incidentEvents.length, 0);
    assert.equal(stub.calls.length, 0);
  });

  it('re-mirrors a replay without duplicating the timeline', async () => {
    const { base, stub } = await startServer(SUPABASE_ENV);
    const { token } = await registerUser(base);
    const batch = { events: [event(), event()] };

    await post(base, '/incidents/events', batch, token);
    const replay = await post(base, '/incidents/events', batch, token);

    assert.equal(replay.status, 200);
    assert.equal(replay.body.accepted.length, 2);
    // The replay is exactly the two events, not four: the second request is a
    // repair attempt for the same ids, which both stores treat as a no-op.
    const replays = stub.calls.filter((c) => /incident_events\?/.test(c.url));
    assert.equal(JSON.parse(replays.at(-1).init.body).length, 2);
  });

  it('keeps the incident locally when the mirror is down, and says the copy failed', async () => {
    const stub = supabaseStub('down');
    const { base, store } = await startServer(SUPABASE_ENV, stub);
    const { token } = await registerUser(base);
    const created = event({ type: 'incident.created' });

    const response = await post(base, '/incidents/events', { events: [created] }, token);

    // Accepted: the backend is the system of record and an outage must never
    // look like a failed SOS.
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.accepted, [created.id]);
    assert.equal(store.data.incidentEvents.length, 1);
    // But the copy did not land, and the response must not pretend it did.
    assert.equal(response.body.mirror.state, 'failed');
    assert.match(response.body.mirror.error, /503/);
    assert.ok(!response.text.includes(SECRET_KEY));
    assert.ok(!response.text.includes('sb_secret_'));
  });

  it('reports recovery once the mirror is reachable again', async () => {
    const stub = supabaseStub('down');
    const { base } = await startServer(SUPABASE_ENV, stub);
    const { token } = await registerUser(base);
    const batch = { events: [event()] };

    const failed = await post(base, '/incidents/events', batch, token);
    assert.equal(failed.body.mirror.state, 'failed');

    stub.behaviour.mode = 'ok';
    const recovered = await post(base, '/incidents/events', batch, token);

    assert.equal(recovered.body.mirror.state, 'synced');
    assert.equal(recovered.body.mirror.error, null);

    // /health now reports a working mirror, not merely a configured one.
    const health = await get(base, '/health');
    assert.equal(health.body.mirrorHealth.state, 'ok');
    assert.equal(health.body.persistence.supabaseMirror.keyFormat, 'secret');
    assert.ok(!health.text.includes(SECRET_KEY));
  });

  it('answers “pending” for a slow mirror and finishes the copy in the background', async () => {
    const stub = supabaseStub('slow');
    const { base, store } = await startServer(
      { ...SUPABASE_ENV, VIGILGRACE_MIRROR_BUDGET_MS: '50' },
      stub,
    );
    const { token } = await registerUser(base);

    const startedAt = Date.now();
    const response = await post(base, '/incidents/events', { events: [event()] }, token);
    const elapsed = Date.now() - startedAt;

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.mirror.state, 'pending');
    assert.equal(store.data.incidentEvents.length, 1);
    // It answered on the budget, not on the mirror.
    assert.ok(elapsed < 1000, `answered after ${elapsed}ms`);

    // The write was not abandoned: once it settles, health reports it. Two
    // sequential writes happen in the background (parent row, then events), so
    // poll rather than guess a single delay.
    let state = 'pending';
    for (let attempt = 0; attempt < 40 && state === 'pending'; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      state = (await get(base, '/health')).body.mirrorHealth.state;
    }
    assert.equal(state, 'ok');
  });

  it('reports a timeout as an unknown outcome, not as a failed copy', async () => {
    const stub = supabaseStub('timeout');
    const { base, store } = await startServer(SUPABASE_ENV, stub);
    const { token } = await registerUser(base);
    const created = event({ type: 'incident.created' });

    const response = await post(base, '/incidents/events', { events: [created] }, token);

    assert.equal(response.status, 200, response.text);
    // The record is durable on the device; the cloud result is undetermined.
    assert.equal(store.data.incidentEvents.length, 1);
    assert.equal(response.body.mirror.state, 'outcome-unknown');
    assert.equal(response.body.mirror.error, null);
    assert.equal(response.body.mirror.retriable, true);
    // Bounded: the adapter retried, then stopped rather than looping.
    assert.equal(stub.calls.length, 6, `expected 2 writes × 3 attempts, saw ${stub.calls.length}`);
  });

  it('refuses to mirror into a cloud incident owned by another account', async () => {
    const alertId = '22222222-3333-4444-8555-666666666666';
    const stub = supabaseStub();
    // The cloud says this incident already belongs to someone else.
    stub.incidents.set(alertId, supabaseUserId('u_someone_else'));
    const { base, store } = await startServer(SUPABASE_ENV, stub);
    const { token } = await registerUser(base);

    const response = await post(base, '/incidents/events', { events: [event({ alertId })] }, token);

    // The backend accepted it: the device history is the system of record...
    assert.equal(response.status, 200, response.text);
    assert.equal(store.data.incidentEvents.length, 1);
    // ...but the cloud refused to re-own the emergency, and the response says so.
    assert.equal(response.body.mirror.state, 'rejected');
    assert.match(response.body.mirror.error, /another account/);
    // Nothing was appended to the other account's timeline.
    assert.equal(stub.events.size, 0);
  });

  it('reports a mirror that is not configured as such, without calling out', async () => {
    const { base, stub } = await startServer({});
    const { token } = await registerUser(base);

    const response = await post(base, '/incidents/events', { events: [event()] }, token);

    assert.equal(response.status, 200);
    assert.equal(response.body.mirror.configured, false);
    assert.equal(response.body.mirror.state, 'not-configured');
    assert.equal(stub.calls.length, 0);

    const health = await get(base, '/health');
    assert.equal(health.body.mirrorHealth.state, 'not-configured');
  });
});
