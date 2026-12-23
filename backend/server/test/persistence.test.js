/**
 * Supabase mirror adapter.
 *
 * The live project is exercised by scripts/verify-supabase.mjs (adapter),
 * scripts/verify-e2e-sync.mjs (the real route, end to end) and
 * scripts/verify-ownership.mjs (cross-account isolation). These tests pin
 * everything that can be verified offline: the header contract, the id mapping,
 * the ownership-scoped write shape, the retry policy, and the difference between
 * "failed" and "no answer at all".
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  authHeaders,
  createSupabaseMirror,
  isSupabaseConfigured,
  isUuid,
  keyFormat,
  supabaseConfig,
  supabaseIncidentId,
  supabaseUserId,
  uuidv5,
} from '../src/persistence/supabase.js';

const URL_OK = 'https://uwqnyxsitqxyjyszwitk.supabase.co';
// Shape only — not a real credential.
const SECRET_KEY = 'sb_secret_TESTONLYnotarealkeyvalue';
const LEGACY_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJl';

const ENV = { SUPABASE_URL: URL_OK, SUPABASE_SECRET_KEY: SECRET_KEY };

/** No backoff in tests: the schedule itself is asserted separately. */
const NO_DELAY = [0, 0];

describe('key format detection', () => {
  it('recognises the new secret key', () => {
    assert.equal(keyFormat(SECRET_KEY), 'secret');
  });

  it('recognises a legacy service_role JWT', () => {
    assert.equal(keyFormat(LEGACY_JWT), 'legacy-jwt');
  });

  it('recognises a publishable key so it can be refused', () => {
    assert.equal(keyFormat('sb_publishable_abc123'), 'publishable');
  });

  it('treats anything else as unknown rather than guessing', () => {
    assert.equal(keyFormat(''), 'unknown');
    assert.equal(keyFormat('not-a-key'), 'unknown');
  });
});

describe('authentication headers', () => {
  it('sends a secret key on apikey only, never as a bearer token', () => {
    const headers = authHeaders('secret', SECRET_KEY);
    assert.equal(headers.apikey, SECRET_KEY);
    // The documented failure mode: a non-JWT on Authorization is rejected.
    assert.equal(headers.Authorization, undefined);
  });

  it('sends a legacy JWT on both headers so PostgREST derives service_role', () => {
    const headers = authHeaders('legacy-jwt', LEGACY_JWT);
    assert.equal(headers.apikey, LEGACY_JWT);
    assert.equal(headers.Authorization, `Bearer ${LEGACY_JWT}`);
  });

  it('never puts the key in the URL', () => {
    const { url } = supabaseConfig(ENV);
    assert.ok(!url.includes(SECRET_KEY));
  });
});

describe('configuration', () => {
  it('is not configured when the environment is empty', () => {
    assert.equal(isSupabaseConfigured({}), false);
    assert.equal(supabaseConfig({}), null);
  });

  it('accepts the new secret key variable', () => {
    assert.equal(supabaseConfig(ENV).format, 'secret');
  });

  it('still accepts the legacy service_role variable', () => {
    const config = supabaseConfig({ SUPABASE_URL: URL_OK, SUPABASE_SERVICE_ROLE_KEY: LEGACY_JWT });
    assert.equal(config.format, 'legacy-jwt');
  });

  it('prefers the new variable when both are set', () => {
    const config = supabaseConfig({
      SUPABASE_URL: URL_OK,
      SUPABASE_SECRET_KEY: SECRET_KEY,
      SUPABASE_SERVICE_ROLE_KEY: LEGACY_JWT,
    });
    assert.equal(config.format, 'secret');
  });

  it('refuses a publishable key for server-side use', () => {
    assert.equal(
      isSupabaseConfigured({ SUPABASE_URL: URL_OK, SUPABASE_SECRET_KEY: 'sb_publishable_x' }),
      false,
    );
  });

  it('refuses a non-https URL so the key is never sent in clear', () => {
    assert.equal(
      isSupabaseConfigured({ SUPABASE_URL: 'http://x.supabase.co', SUPABASE_SECRET_KEY: SECRET_KEY }),
      false,
    );
  });
});

describe('mirror when unconfigured', () => {
  it('never touches the network and reports failure honestly', async () => {
    let calls = 0;
    const mirror = createSupabaseMirror({
      env: {},
      fetchImpl: async () => {
        calls += 1;
        throw new Error('should not be called');
      },
    });

    assert.equal(mirror.configured, false);
    assert.equal((await mirror.upsertIncident({ id: 'a' })).ok, false);
    assert.equal((await mirror.insertEvents([{ id: 'e' }])).ok, false);
    assert.equal(await mirror.reachable(), false);
    assert.equal(calls, 0);
    assert.equal(mirror.describe().reason, 'no-credential');
  });
});

describe('id mapping', () => {
  const UUID = '11111111-2222-4333-8444-555555555555';

  it('keeps an id that is already a uuid', () => {
    assert.equal(supabaseIncidentId(UUID), UUID);
    assert.equal(supabaseUserId(UUID), UUID);
  });

  it('maps a backend account id to a stable uuid', () => {
    const mapped = supabaseUserId('u_e5e3c893c40c1936');
    assert.equal(isUuid(mapped), true);
    assert.equal(supabaseUserId('u_e5e3c893c40c1936'), mapped);
    assert.notEqual(supabaseUserId('u_someone_else'), mapped);
  });

  it('maps a non-uuid alert id to a stable uuid', () => {
    const mapped = supabaseIncidentId('alert-1');
    assert.equal(isUuid(mapped), true);
    assert.equal(supabaseIncidentId('alert-1'), mapped);
    assert.notEqual(supabaseIncidentId('alert-2'), mapped);
  });

  it('passes a missing id through instead of inventing one', () => {
    assert.equal(supabaseUserId(undefined), undefined);
    assert.equal(supabaseIncidentId(''), '');
  });

  it('produces a real version 5 uuid', () => {
    assert.match(uuidv5('name'), /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  });
});

/**
 * A tiny PostgREST stand-in.
 *
 * It models the three properties the adapter depends on: an insert that ignores
 * conflicts never modifies an existing row, a PATCH matches only rows that pass
 * its filters, and an incident's owner is fixed at creation.
 */
function postgrest(options = {}) {
  const calls = [];
  const incidents = new Map(options.incidents ?? []);
  const events = new Map();
  const overrides = options.overrides ?? {};

  const reply = (status, payload) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
  });

  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, init });
    const method = init.method ?? 'GET';
    const key = `${method} ${href.includes('incident_events') ? 'events' : 'incidents'}`;
    if (overrides[key]) return overrides[key]({ url: href, init });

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

  return { calls, fetchImpl, incidents, events };
}

const ACCOUNT = 'u_e5e3c893c40c1936';
const ACCOUNT_UUID = supabaseUserId(ACCOUNT);

describe('mirror writes', () => {
  it('creates the incident with ignore-duplicates, so a replay cannot change its owner', async () => {
    const api = postgrest();
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT, status: 'created' });

    assert.equal(result.ok, true);
    const create = api.calls.find((call) => call.init.method === 'POST');
    assert.match(create.url, /\/rest\/v1\/incidents\?on_conflict=id$/);
    // `merge-duplicates` UPDATEs the conflicting row — that is how an owner was
    // stolen. The create path must never overwrite.
    assert.match(String(create.init.headers.Prefer), /ignore-duplicates/);
    assert.ok(!String(create.init.headers.Prefer).includes('merge-duplicates'));
    assert.equal(create.init.headers.apikey, SECRET_KEY);
    assert.equal(create.init.headers.Authorization, undefined);
  });

  it('sends the mapped account on create, so a uuid column accepts it', async () => {
    const api = postgrest();
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT, status: 'created' });

    const create = api.calls.find((call) => call.init.method === 'POST');
    const row = JSON.parse(create.init.body)[0];
    assert.equal(row.user_id, ACCOUNT_UUID);
    assert.equal(isUuid(row.id), true);
  });

  it('updates only mutable fields, scoped by id AND owner, never re-sending user_id', async () => {
    const api = postgrest();
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });
    const incidentId = '11111111-2222-4333-8444-555555555555';

    await mirror.upsertIncident({ id: incidentId, user_id: ACCOUNT, status: 'delivered', delivery_mode: 'mock' });

    const patch = api.calls.find((call) => call.init.method === 'PATCH');
    assert.ok(patch, 'expected a scoped update');
    const body = JSON.parse(patch.init.body);
    // The ownership assertion is the WHERE clause; a body that could set
    // user_id would bypass it.
    assert.equal(body.user_id, undefined);
    assert.equal(body.id, undefined);
    assert.equal(body.status, 'delivered');
    assert.equal(body.delivery_mode, 'mock');
    assert.match(patch.url, new RegExp(`id=eq\\.${incidentId}`));
    assert.match(patch.url, new RegExp(`user_id=eq\\.${ACCOUNT_UUID}`));
  });

  it('reports an ownership conflict when the scoped update matches nothing', async () => {
    // The row belongs to someone else: the filtered PATCH matches zero rows.
    const api = postgrest({ incidents: [['22222222-3333-4444-8555-666666666666', supabaseUserId('u_other')]] });
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({
      id: '22222222-3333-4444-8555-666666666666',
      user_id: ACCOUNT,
      status: 'delivered',
    });

    assert.equal(result.ok, false);
    assert.equal(result.ownershipConflict, true);
    assert.match(result.error, /another account/);
  });

  it('refuses to append an event to an incident another account owns', async () => {
    const incidentId = '22222222-3333-4444-8555-666666666666';
    const api = postgrest({ incidents: [[incidentId, supabaseUserId('u_other')]] });
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.insertEvents([
      { id: 'e1', incident_id: incidentId, user_id: ACCOUNT, type: 'incident.created' },
    ]);

    assert.equal(result.ok, false);
    assert.equal(result.ownershipConflict, true);
    // Nothing may be written to the other account's timeline.
    assert.equal(api.events.size, 0);
    assert.equal(api.calls.some((call) => call.init.method === 'POST'), false);
  });

  it('inserts events with ignore-duplicates so a replay is a no-op', async () => {
    const incidentId = '11111111-2222-4333-8444-555555555555';
    const api = postgrest({ incidents: [[incidentId, ACCOUNT_UUID]] });
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const first = await mirror.insertEvents([{ id: 'e1', incident_id: incidentId, user_id: ACCOUNT }]);
    const replay = await mirror.insertEvents([{ id: 'e1', incident_id: incidentId, user_id: ACCOUNT }]);

    assert.equal(first.ok, true);
    assert.equal(replay.ok, true);
    assert.equal(api.events.size, 1);
    const insert = api.calls.find((call) => call.init.method === 'POST');
    assert.match(String(insert.init.headers.Prefer), /ignore-duplicates/);
  });

  it('checks the cloud owner, not a locally supplied one', async () => {
    const incidentId = '11111111-2222-4333-8444-555555555555';
    const api = postgrest({ incidents: [[incidentId, ACCOUNT_UUID]] });
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const owner = await mirror.readIncidentOwner(incidentId);

    assert.equal(owner.ok, true);
    assert.equal(owner.owner, ACCOUNT_UUID);
    assert.ok(api.calls[0].url.includes('select=id,user_id'));
  });

  it('reports an unmirrored incident rather than inventing an owner', async () => {
    const incidentId = '33333333-4444-4555-8666-777777777777';
    const mirror = createSupabaseMirror({
      env: ENV,
      fetchImpl: postgrest().fetchImpl,
      retryDelaysMs: NO_DELAY,
    });

    const owner = await mirror.readIncidentOwner(incidentId);
    assert.equal(owner.owner, null);
  });

  it('never puts the secret key in an error message', async () => {
    const errors = [];
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: async () => ({ ok: false, status: 401, text: async () => `bad key ${SECRET_KEY}` }),
      onError: (message) => errors.push(message),
    });

    await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT });

    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes(SECRET_KEY));
    assert.match(errors[0], /\[redacted\]/);
  });

  it('redacts any sb_secret_-shaped token, not only the configured one', async () => {
    const errors = [];
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => 'leaked other token sb_secret_OTHERSECRETVALUE',
      }),
      onError: (message) => errors.push(message),
    });

    await mirror.insertEvents([{ id: 'e1' }]);
    assert.ok(!errors[0].includes('OTHERSECRETVALUE'));
  });

  it('describes configuration without revealing the key', () => {
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: postgrest().fetchImpl,
    });
    const described = mirror.describe();

    assert.equal(described.configured, true);
    assert.equal(described.keyFormat, 'secret');
    assert.equal(described.host, 'uwqnyxsitqxyjyszwitk.supabase.co');
    assert.equal(described.keyFingerprint.length, 8);
    assert.ok(!JSON.parse(JSON.stringify(described)).keyFingerprint.startsWith('TEST'));
    assert.ok(!JSON.stringify(described).includes(SECRET_KEY));
  });
});

describe('retries and unknown outcomes', () => {
  it('retries a 5xx and succeeds on the next attempt', async () => {
    const api = postgrest({
      overrides: {
        'POST incidents': (() => {
          let attempts = 0;
          return ({ init }) => {
            attempts += 1;
            if (attempts < 3) {
              return { ok: false, status: 503, text: async () => 'warming up' };
            }
            // Third attempt lands: record it so the scoped update can match.
            const row = JSON.parse(init.body)[0];
            api.incidents.set(row.id, row.user_id);
            return { ok: true, status: 201, text: async () => '' };
          };
        })(),
      },
    });
    const mirror = createSupabaseMirror({ env: ENV, fetchImpl: api.fetchImpl, retryDelaysMs: NO_DELAY });

    const result = await mirror.upsertIncident({
      id: '44444444-5555-4666-8777-888888888888',
      user_id: ACCOUNT,
      status: 'created',
    });

    assert.equal(result.ok, true);
    assert.equal(api.calls.filter((call) => call.init.method === 'POST').length, 3);
  });

  it('does not retry a definitive 4xx', async () => {
    const calls = [];
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: async (url, init = {}) => {
        calls.push({ url, init });
        return { ok: false, status: 400, text: async () => 'bad request' };
      },
    });

    const result = await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT });

    assert.equal(result.ok, false);
    assert.equal(result.ownershipConflict, false);
    // One create + no retry: a 400 is an answer, not a transient fault.
    assert.equal(calls.length, 1);
  });

  it('reports a timeout as an unknown outcome, never as a failure', async () => {
    let calls = 0;
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: async () => {
        calls += 1;
        throw new SyntaxError('The operation was aborted due to timeout');
      },
    });

    const result = await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT });

    assert.equal(result.ok, false);
    // The write may or may not have landed. Calling that "failed" would invite a
    // caller to discard a record that exists.
    assert.equal(result.unknown, true);
    assert.equal(result.status, null);
    // Bounded: one create plus the two configured retries, then give up.
    assert.equal(calls, 3);
  });

  it('uses the configured retry schedule in order', async () => {
    const delays = [];
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: [10, 20],
      onError: () => {},
      fetchImpl: async () => {
        delays.push(Date.now());
        return { ok: false, status: 503, text: async () => 'unavailable' };
      },
    });

    await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT });

    assert.equal(delays.length, 3);
    const firstGap = delays[1] - delays[0];
    const secondGap = delays[2] - delays[1];
    // Jitter is added, so assert the floor rather than an exact value.
    assert.ok(firstGap >= 10, `first retry after ${firstGap}ms`);
    // Jitter is added on top of the schedule, so only the floor is asserted.
    assert.ok(secondGap >= 20, `second retry after ${secondGap}ms`);
  });

  it('forgets the last error after a later success', async () => {
    let healthy = false;
    const mirror = createSupabaseMirror({
      env: ENV,
      retryDelaysMs: NO_DELAY,
      fetchImpl: async (_url, init = {}) => ({
        ok: healthy,
        // The scoped update answers with the matched row, as PostgREST does.
        status: healthy ? (init.method === 'PATCH' ? 200 : 201) : 403,
        text: async () =>
          healthy ? (init.method === 'PATCH' ? JSON.stringify([{ id: 'x' }]) : '') : 'denied',
      }),
    });

    await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT });
    assert.match(mirror.describe().lastError, /403/);

    healthy = true;
    await mirror.upsertIncident({ id: 'a1', user_id: ACCOUNT });
    assert.equal(mirror.describe().lastError, null);
  });
});
