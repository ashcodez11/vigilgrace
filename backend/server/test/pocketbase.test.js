/**
 * PocketBase mirror adapter.
 *
 * The live server is exercised by scripts/pb-setup.mjs (schema) and
 * scripts/verify-pocketbase-sync.mjs (the real route, end to end). These tests
 * pin everything that can be verified offline against a stubbed fetch: the
 * config shape, the deterministic record-id mapping, the ownership-scoped write
 * shape, the retry policy, and the difference between "failed" and "no answer
 * at all".
 *
 * Nothing here touches a network or a real PocketBase instance.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createPocketBaseMirror,
  isPocketBaseConfigured,
  pocketbaseConfig,
  pocketbaseRecordId,
} from '../src/persistence/pocketbase.js';

const URL_OK = 'http://127.0.0.1:8090';
// Shape only — not a real credential.
const PASSWORD = 'secretpass123';
const EMAIL = 'admin@test.local';

const ENV = {
  POCKETBASE_URL: URL_OK,
  POCKETBASE_SUPERUSER_EMAIL: EMAIL,
  POCKETBASE_SUPERUSER_PASSWORD: PASSWORD,
};

/** No backoff in tests: the schedule itself is asserted separately. */
const NO_DELAY = [0, 0];

describe('configuration', () => {
  it('is not configured when the environment is empty', () => {
    assert.equal(isPocketBaseConfigured({}), false);
    assert.equal(pocketbaseConfig({}), null);
    assert.equal(
      isPocketBaseConfigured({ POCKETBASE_URL: URL_OK }),
      false,
      'a URL alone is not a credential',
    );
  });

  it('accepts a superuser email + password', () => {
    assert.equal(pocketbaseConfig(ENV).format, 'password');
  });

  it('accepts a pre-issued token', () => {
    const config = pocketbaseConfig({ POCKETBASE_URL: URL_OK, POCKETBASE_TOKEN: 'tok_123' });
    assert.equal(config.format, 'token');
  });

  it('prefers an explicit token over email + password', () => {
    const config = pocketbaseConfig({ ...ENV, POCKETBASE_TOKEN: 'tok_123' });
    assert.equal(config.format, 'token');
  });

  it('accepts https for a remote host', () => {
    assert.equal(
      isPocketBaseConfigured({ POCKETBASE_URL: 'https://pb.example.com', POCKETBASE_TOKEN: 't' }),
      true,
    );
  });

  it('refuses plain http for a remote host, so the credential is never sent in clear', () => {
    assert.equal(
      isPocketBaseConfigured({ POCKETBASE_URL: 'http://pb.example.com', POCKETBASE_TOKEN: 't' }),
      false,
    );
  });

  it('allows plain http only for a loopback host', () => {
    for (const host of ['http://127.0.0.1:8090', 'http://localhost:8090', 'http://[::1]:8090']) {
      assert.equal(
        isPocketBaseConfigured({ POCKETBASE_URL: host, POCKETBASE_TOKEN: 't' }),
        true,
        host,
      );
    }
  });
});

describe('record id mapping', () => {
  it('produces a deterministic [a-z0-9]{15} id', () => {
    const id = pocketbaseRecordId('incident', '11111111-2222-4333-8444-555555555555');
    assert.match(id, /^[a-z0-9]{15}$/);
    assert.equal(pocketbaseRecordId('incident', '11111111-2222-4333-8444-555555555555'), id);
  });

  it('separates id spaces by kind, so two rows cannot collide', () => {
    const canonical = 'same-canonical-id';
    assert.notEqual(
      pocketbaseRecordId('incident', canonical),
      pocketbaseRecordId('event', canonical),
    );
  });

  it('maps different canonical ids to different records', () => {
    assert.notEqual(
      pocketbaseRecordId('incident', 'a'),
      pocketbaseRecordId('incident', 'b'),
    );
  });
});

/**
 * A tiny PocketBase stand-in.
 *
 * It models the properties the adapter depends on: a duplicate record id or
 * unique value is a 400 with `validation_not_unique` (never an overwrite), the
 * superuser exchanges credentials for a token, and a record's owner is fixed at
 * creation.
 */
function pocketbaseStub(options = {}) {
  const calls = [];
  const incidents = new Map(options.incidents ?? []);
  const events = new Map(options.events ?? []);
  const overrides = options.overrides ?? {};
  const token = 'pb_test_token_value';

  const reply = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
  });

  const filterValue = (search, field) => {
    const filter = search.get('filter') ?? '';
    const match = new RegExp(`${field}\\s*=\\s*"([^"]*)"`).exec(filter);
    return match ? match[1] : null;
  };

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    const method = init.method ?? 'GET';
    calls.push({ url: String(url), init, path, method });
    const key = `${method} ${path}`;
    if (overrides[key]) return overrides[key]({ url: String(url), init, search: parsed.searchParams });

    const body = init.body ? JSON.parse(init.body) : undefined;

    if (path === '/api/health' && method === 'GET') return reply(200, { code: 200, message: 'OK' });

    if (path === '/api/collections/_superusers/auth-with-password' && method === 'POST') {
      if (body.identity === EMAIL && body.password === PASSWORD) return reply(200, { token });
      return reply(400, { message: 'invalid credentials' });
    }

    if (path === '/api/collections/incidents/records' && method === 'GET') {
      const uuid = filterValue(parsed.searchParams, 'incident_uuid');
      const items = [...incidents.values()]
        .filter((row) => !uuid || row.incident_uuid === uuid)
        .map((row) => ({ id: row.id, user_id: row.user_id }));
      return reply(200, { items, page: 1, perPage: 1, totalItems: items.length, totalPages: 1 });
    }

    if (path === '/api/collections/incidents/records' && method === 'POST') {
      if (incidents.has(body.id)) {
        return reply(400, { data: { id: { code: 'validation_not_unique', message: 'id exists' } } });
      }
      if ([...incidents.values()].some((row) => row.incident_uuid === body.incident_uuid)) {
        return reply(400, { data: { incident_uuid: { code: 'validation_not_unique', message: 'unique' } } });
      }
      incidents.set(body.id, { ...body });
      return reply(200, body);
    }

    if (/^\/api\/collections\/incidents\/records\/[^/]+$/.test(path) && method === 'PATCH') {
      const id = path.split('/').pop();
      const row = incidents.get(id);
      if (!row) return reply(404, { message: 'not found' });
      Object.assign(row, body);
      return reply(200, row);
    }

    if (path === '/api/collections/incident_events/records' && method === 'POST') {
      if (events.has(body.id)) {
        return reply(400, { data: { id: { code: 'validation_not_unique', message: 'id exists' } } });
      }
      events.set(body.id, { ...body });
      return reply(200, body);
    }

    if (path === '/api/collections/incident_events/records' && method === 'GET') {
      const incidentId = filterValue(parsed.searchParams, 'incident_id');
      const items = [...events.values()].filter((row) => !incidentId || row.incident_id === incidentId);
      return reply(200, { items, page: 1, perPage: 200, totalItems: items.length, totalPages: 1 });
    }

    return reply(404, { message: 'not found' });
  };

  return { calls, fetchImpl, incidents, events, token };
}

/** Outbound writes to the mirror records, excluding the superuser auth exchange. */
const recordWrites = (api) =>
  api.calls.filter((call) => call.method === 'POST' && call.path.includes('/records'));

const ACCOUNT = 'u_e5e3c893c40c1936';
const OTHER = 'u_someone_else';
/** The records the adapter's deterministic ids map to for a canonical id. */
const INCIDENT = '11111111-2222-4333-8444-555555555555';
const INCIDENT_RECORD = pocketbaseRecordId('incident', INCIDENT);

/** Seed a stored incident row owned by `owner`. */
function seedIncident(owner, canonical = INCIDENT) {
  return [
    pocketbaseRecordId('incident', canonical),
    { id: pocketbaseRecordId('incident', canonical), incident_uuid: canonical, user_id: owner },
  ];
}

describe('mirror when unconfigured', () => {
  it('never touches the network and reports failure honestly', async () => {
    let calls = 0;
    const mirror = createPocketBaseMirror({
      env: {},
      fetchImpl: async () => {
        calls += 1;
        throw new Error('should not be called');
      },
    });

    assert.equal(mirror.configured, false);
    assert.equal((await mirror.upsertIncident({ id: 'a', user_id: ACCOUNT })).ok, false);
    assert.equal((await mirror.insertEvents([{ id: 'e', incident_id: 'a', user_id: ACCOUNT }])).ok, false);
    assert.equal((await mirror.fetchEvents('a')).ok, false);
    assert.equal(await mirror.reachable(), false);
    assert.equal(calls, 0);
    assert.equal(mirror.describe().reason, 'no-credential');
  });
});

describe('mirror writes', () => {
  it('creates the incident with a deterministic id and only sends user_id on create', async () => {
    const api = pocketbaseStub();
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT, status: 'created' });

    assert.equal(result.ok, true, result.error ?? '');
    const create = recordWrites(api)[0];
    assert.ok(create, 'expected a create');
    const row = JSON.parse(create.init.body);
    assert.equal(row.id, INCIDENT_RECORD);
    assert.equal(row.incident_uuid, INCIDENT);
    assert.equal(row.user_id, ACCOUNT);

    // The update must never carry the owner or the record id.
    const patch = api.calls.find((call) => call.method === 'PATCH');
    assert.ok(patch, 'expected a scoped update');
    const patchBody = JSON.parse(patch.init.body);
    assert.equal(patchBody.user_id, undefined);
    assert.equal(patchBody.id, undefined);
    assert.ok(patch.url.endsWith(`/${INCIDENT_RECORD}`));
  });

  it('authenticates once and sends the RAW token, never Bearer', async () => {
    const api = pocketbaseStub();
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT, status: 'created' });

    const authCalls = api.calls.filter((call) => call.path === '/api/collections/_superusers/auth-with-password');
    assert.equal(authCalls.length, 1, 'the token is cached across writes');
    const create = recordWrites(api)[0];
    assert.equal(create.init.headers.Authorization, api.token);
    assert.ok(!String(create.init.headers.Authorization).startsWith('Bearer '));
  });

  it('treats a uniqueness rejection as an idempotent no-op', async () => {
    const api = pocketbaseStub();
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const first = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT, status: 'created' });
    const replay = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT, status: 'created' });

    assert.equal(first.ok, true);
    // The second create is rejected as a duplicate, which means "already exists".
    assert.equal(replay.ok, true, replay.error ?? '');
    assert.equal(api.incidents.size, 1);
  });

  it('refuses to re-own an incident that belongs to another account', async () => {
    const api = pocketbaseStub({ incidents: [seedIncident(OTHER)] });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT, status: 'delivered' });

    assert.equal(result.ok, false);
    assert.equal(result.ownershipConflict, true);
    assert.equal(result.status, 403);
    // The refusal happened before any write.
    assert.equal(recordWrites(api).length, 0);
    assert.equal(api.calls.some((call) => call.method === 'PATCH'), false);
  });

  it('inserts events and makes a replay a no-op', async () => {
    const api = pocketbaseStub({ incidents: [seedIncident(ACCOUNT)] });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const row = { id: 'evt-1', incident_id: INCIDENT, user_id: ACCOUNT, type: 'incident.created' };
    const first = await mirror.insertEvents([row]);
    const replay = await mirror.insertEvents([row]);

    assert.equal(first.ok, true, first.error ?? '');
    assert.equal(replay.ok, true, replay.error ?? '');
    assert.equal(api.events.size, 1);
  });

  it('refuses to append an event to an incident another account owns, writing nothing', async () => {
    const api = pocketbaseStub({ incidents: [seedIncident(OTHER)] });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.insertEvents([
      { id: 'e1', incident_id: INCIDENT, user_id: ACCOUNT, type: 'incident.created' },
    ]);

    assert.equal(result.ok, false);
    assert.equal(result.ownershipConflict, true);
    assert.equal(result.status, 403);
    assert.equal(api.events.size, 0);
    assert.equal(recordWrites(api).length, 0);
  });

  it('refuses events on an incident that is not mirrored yet', async () => {
    const api = pocketbaseStub();
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.insertEvents([
      { id: 'e1', incident_id: INCIDENT, user_id: ACCOUNT, type: 'incident.created' },
    ]);

    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(recordWrites(api).length, 0);
  });

  it('reads an owner back, and reports an unmirrored incident rather than inventing one', async () => {
    const api = pocketbaseStub({ incidents: [seedIncident(ACCOUNT)] });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const owned = await mirror.readIncidentOwner(INCIDENT);
    assert.equal(owned.ok, true);
    assert.equal(owned.owner, ACCOUNT);
    assert.equal(owned.status, 200);
    assert.equal(owned.unknown, false);
    assert.equal(owned.error, null);

    const missing = await mirror.readIncidentOwner('33333333-4444-4555-8666-777777777777');
    assert.equal(missing.ok, true);
    assert.equal(missing.owner, null);
  });

  it('fetches an incident’s events as a typed envelope', async () => {
    const api = pocketbaseStub({ incidents: [seedIncident(ACCOUNT)] });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });
    await mirror.insertEvents([
      { id: 'e1', incident_id: INCIDENT, user_id: ACCOUNT, type: 'incident.created' },
      { id: 'e2', incident_id: INCIDENT, user_id: ACCOUNT, type: 'incident.cancelled' },
    ]);

    const result = await mirror.fetchEvents(INCIDENT);

    assert.deepEqual(Object.keys(result).sort(), ['error', 'ok', 'rows', 'unknown']);
    assert.equal(result.ok, true);
    assert.equal(result.error, null);
    assert.equal(result.unknown, false);
    assert.equal(result.rows.length, 2);
  });

  it('reports reachability from the health endpoint', async () => {
    const api = pocketbaseStub();
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });
    assert.equal(await mirror.reachable(), true);
  });

  it('describes configuration without revealing the credential', () => {
    const mirror = createPocketBaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: pocketbaseStub().fetchImpl,
    });
    const described = mirror.describe();

    assert.equal(described.configured, true);
    assert.equal(described.keyFormat, 'password');
    assert.equal(described.host, '127.0.0.1:8090');
    assert.equal(described.keyFingerprint.length, 8);
    assert.ok(!JSON.stringify(described).includes(PASSWORD));
    assert.ok(!JSON.stringify(described).includes(EMAIL));
  });

  it('never puts the credential in an error message', async () => {
    const errors = [];
    const api = pocketbaseStub({
      overrides: {
        'POST /api/collections/incidents/records': () => ({
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ message: `bad request for ${PASSWORD}` }),
        }),
      },
    });
    const mirror = createPocketBaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: api.fetchImpl,
      onError: (message) => errors.push(message),
    });

    await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT });

    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes(PASSWORD));
    assert.match(errors[0], /\[redacted\]/);
  });
});

describe('retries and unknown outcomes', () => {
  it('retries a 5xx and succeeds on the next attempt', async () => {
    let attempts = 0;
    const api = pocketbaseStub({
      overrides: {
        'POST /api/collections/incidents/records': ({ init }) => {
          attempts += 1;
          if (attempts < 3) return { ok: false, status: 503, text: async () => 'warming up' };
          const row = JSON.parse(init.body);
          api.incidents.set(row.id, row);
          return { ok: true, status: 200, text: async () => JSON.stringify(row) };
        },
      },
    });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT, status: 'created' });

    assert.equal(result.ok, true, result.error ?? '');
    assert.equal(attempts, 3);
  });

  it('does not retry a definitive 4xx', async () => {
    let attempts = 0;
    const api = pocketbaseStub({
      overrides: {
        'POST /api/collections/incidents/records': () => {
          attempts += 1;
          return { ok: false, status: 400, text: async () => JSON.stringify({ message: 'bad request' }) };
        },
      },
    });
    const mirror = createPocketBaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT });

    assert.equal(result.ok, false);
    assert.equal(result.ownershipConflict, false);
    // One create + no retry: a 400 is an answer, not a transient fault.
    assert.equal(attempts, 1);
  });

  it('reports a timeout as an unknown outcome, never as a failure', async () => {
    let calls = 0;
    const mirror = createPocketBaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: async () => {
        calls += 1;
        throw new SyntaxError('The operation was aborted due to timeout');
      },
    });

    const result = await mirror.upsertIncident({ id: INCIDENT, user_id: ACCOUNT });

    assert.equal(result.ok, false);
    assert.equal(result.unknown, true);
    assert.equal(result.status, null);
    // Bounded: one ownership read plus the two configured retries, then give up.
    assert.equal(calls, 3);
  });
});
