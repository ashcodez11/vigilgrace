#!/usr/bin/env node
/**
 * Live end-to-end verification of the PocketBase mirror.
 *
 * `verify-e2e-sync.mjs` does this for Supabase. This is the PocketBase
 * counterpart, and it exists for the same reason: proving the adapter can talk
 * to PocketBase is NOT the same claim as "a real SOS reaches PocketBase". The
 * adapter alone can be exercised offline (test/pocketbase.test.js) with a
 * stubbed fetch; only the real route writes the ids the backend actually
 * generated, and only a read-back from the running server proves what landed.
 *
 *   node backend/server/scripts/verify-pocketbase-sync.mjs
 *
 * Prerequisites:
 *   - PocketBase is running (default http://127.0.0.1:8090);
 *   - `node backend/server/scripts/pb-setup.mjs` has created the collections;
 *   - PocketBase was started with `--hooksDir backend/server/pocketbase/pb_hooks`
 *     so the ownership/append-only invariants are installed.
 *
 * What it drives, over a loopback socket, through the REAL routes:
 *   1. POST /auth/register            synthetic account, no real email
 *   2. POST /incidents/events         synthetic incident timeline
 *   3. response.mirror.state          must be "synced", not merely HTTP 200
 *   4. PocketBase read-back           the rows must actually exist
 *   5. replay of the same batch       still the same number of rows
 *   6. GET  /incidents/:id/events     owner reads its own timeline
 *   7. a second account               is refused that incident
 *   8. cleanup                        deletes exactly the synthetic rows
 *
 * Safety: SMS stays in mock mode, no alert is ever dispatched (no contact, no
 * provider, no call), the local store is a temporary file outside the
 * repository, and no real person, phone number or coordinate is involved. The
 * synthetic location is null so no place is implied.
 *
 * Exit code 0 = verified, 1 = failed, 2 = not configured.
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from '../src/app.js';
import { pocketbaseConfig, pocketbaseRecordId } from '../src/persistence/pocketbase.js';
import { createStore } from '../src/util/store.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function loadEnvFile() {
  try {
    const text = readFileSync(resolve(HERE, '..', '.env'), 'utf8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    // No .env file: rely on the ambient environment.
  }
}

const say = (message) => process.stdout.write(`${message}\n`);

/** POST/GET helper against the in-process app. */
function client(base) {
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: response.status, body: parsed };
  };
  return call;
}

async function main() {
  loadEnvFile();
  const config = pocketbaseConfig(process.env);

  if (!config) {
    say('NOT CONFIGURED — nothing was written.');
    say('');
    say('Set POCKETBASE_URL and POCKETBASE_TOKEN, or POCKETBASE_SUPERUSER_EMAIL +');
    say('POCKETBASE_SUPERUSER_PASSWORD, in backend/server/.env.');
    return 2;
  }

  say(`PocketBase: ${new URL(config.url).host}`);
  say(`Auth format: ${config.format}`);
  say('');

  // --- PocketBase REST helper (raw token, never `Bearer`) --------------------
  const auth = await (async () => {
    if (config.format === 'token') return config.token;
    const response = await fetch(`${config.url}/api/collections/_superusers/auth-with-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ identity: config.email, password: config.password }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body?.token) {
      throw new Error(`superuser authentication failed (HTTP ${response.status})`);
    }
    return body.token;
  })();

  const pb = async (path, init = {}) => {
    const response = await fetch(`${config.url}${path}`, {
      ...init,
      headers: { Accept: 'application/json', Authorization: auth, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: response.status, ok: response.ok, body: parsed };
  };

  // Temporary store: the app needs one, but it must not touch real data.
  const dir = await mkdtemp(join(tmpdir(), 'vigilgrace-pb-e2e-'));
  const dataFile = join(dir, 'db.json');
  const store = createStore({ file: dataFile });

  const env = {
    ...process.env,
    // Force the PocketBase provider regardless of auto-selection.
    VIGILGRACE_MIRROR: 'pocketbase',
    // Mock delivery only. This script must never send anything real.
    VIGILGRACE_SMS_PROVIDER: 'mock',
    VIGILGRACE_ALLOW_MOCK: '1',
    // A tight burst of requests is not the thing under test here.
    VIGILGRACE_RATE_LIMIT_DISABLED: '1',
  };

  const app = buildApp({ store, env });
  const server = createServer(app);
  await new Promise((resolveList, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveList);
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const call = client(base);

  const alertId = randomUUID();
  const incidentRecordId = pocketbaseRecordId('incident', alertId);
  const now = new Date().toISOString();
  const suffix = randomUUID().slice(0, 8);
  // `.invalid` is reserved by RFC 2606: it can never route to a real mailbox.
  const password = `pb-e2e-test-${randomUUID()}`;

  let failed = false;
  const pass = (message) => say(`PASS  ${message}`);
  const fail = (message) => {
    failed = true;
    say(`FAIL  ${message}`);
  };

  // Read-back helpers, straight from PocketBase.
  async function readEvents() {
    const filter = encodeURIComponent(`incident_id="${alertId}"`);
    const result = await pb(
      `/api/collections/incident_events/records?filter=${filter}&perPage=200&fields=id,event_id,incident_id,user_id,type,status,channel`,
    );
    const items = result.body?.items;
    return Array.isArray(items) ? items : [];
  }

  async function readIncident() {
    const filter = encodeURIComponent(`incident_uuid="${alertId}"`);
    const result = await pb(`/api/collections/incidents/records?filter=${filter}&perPage=1&fields=id,incident_uuid,user_id,trigger,status`);
    const items = result.body?.items;
    return Array.isArray(items) ? items : [];
  }

  async function deleteWhere(collection, field, value) {
    const filter = encodeURIComponent(`${field}="${value}"`);
    const listed = await pb(`/api/collections/${collection}/records?filter=${filter}&perPage=200&fields=id`);
    const items = Array.isArray(listed.body?.items) ? listed.body.items : [];
    let removed = 0;
    for (const item of items) {
      const deleted = await pb(`/api/collections/${collection}/records/${item.id}`, { method: 'DELETE' });
      if (deleted.ok) removed += 1;
    }
    return { found: items.length, removed };
  }

  try {
    // --- 1. synthetic account ------------------------------------------------
    const owner = await call('/auth/register', {
      method: 'POST',
      body: { email: `pb-owner-${suffix}@example.invalid`, password, name: 'PB E2E Owner' },
    });
    if (owner.status !== 201 || !owner.body?.token) {
      fail(`could not create the synthetic account (HTTP ${owner.status})`);
      return 1;
    }
    pass('synthetic account created through POST /auth/register');

    const events = [
      { id: `${alertId}-1`, alertId, type: 'incident.created', at: now, meta: { trigger: 'manual', synthetic: true } },
      { id: `${alertId}-2`, alertId, type: 'incident.countdown_started', at: now, meta: { synthetic: true } },
      { id: `${alertId}-3`, alertId, type: 'incident.cancelled', at: now, detail: 'SYNTHETIC TEST RECORD', meta: { synthetic: true } },
    ];

    // --- 2. the real sync route ---------------------------------------------
    const first = await call('/incidents/events', {
      method: 'POST',
      body: { events },
      token: owner.body.token,
    });
    if (first.status !== 200) {
      fail(`POST /incidents/events answered HTTP ${first.status}`);
      return 1;
    }
    if (first.body.accepted.length !== events.length) {
      fail(`expected ${events.length} accepted events, got ${first.body.accepted.length}`);
      return 1;
    }
    pass(`POST /incidents/events accepted ${first.body.accepted.length} events`);

    // --- 3. the response must describe the copy truthfully ------------------
    const state = first.body.mirror?.state;
    if (state !== 'synced') {
      fail(
        `the backend did not mirror the batch (state=${state}, error=${first.body.mirror?.error ?? 'none'})`,
      );
      return 1;
    }
    pass('the backend reported mirror state "synced" (not a bare 200)');

    // --- 4. read back from PocketBase itself ---------------------------------
    const stored = await readEvents();
    if (stored.length !== events.length) {
      fail(`PocketBase holds ${stored.length} of the ${events.length} events the API accepted`);
      return 1;
    }
    pass(`read back ${stored.length} events directly from PocketBase`);

    const incidentRows = await readIncident();
    if (incidentRows.length !== 1) {
      fail('the parent incident row is missing, so the mirror is not self-consistent');
      return 1;
    }
    if (incidentRows[0].id !== incidentRecordId) {
      fail(`the parent record id is not the deterministic id (${incidentRows[0].id} != ${incidentRecordId})`);
      return 1;
    }
    pass(`parent incident row present (trigger=${incidentRows[0].trigger}, record id=${incidentRows[0].id})`);

    // --- 5. replay is idempotent --------------------------------------------
    const replay = await call('/incidents/events', {
      method: 'POST',
      body: { events },
      token: owner.body.token,
    });
    const recount = await readEvents();
    if (recount.length !== events.length) {
      fail(`the replay did not leave exactly ${events.length} rows (found ${recount.length})`);
      return 1;
    }
    if (replay.status !== 200 || replay.body.mirror?.state === 'failed') {
      fail(`the replay was not acknowledged cleanly (HTTP ${replay.status}, state=${replay.body.mirror?.state})`);
      return 1;
    }
    pass('a duplicate replay was acknowledged without duplicating rows');

    // --- 6. the owner can read its own timeline ------------------------------
    const readOwn = await call(`/incidents/${alertId}/events`, { token: owner.body.token });
    if (readOwn.status !== 200 || readOwn.body.events.length !== events.length) {
      fail(`the owner could not read its own timeline (HTTP ${readOwn.status})`);
      return 1;
    }
    pass('GET /incidents/:id/events returned the owner’s timeline');

    // --- 7. a second account is refused -------------------------------------
    const other = await call('/auth/register', {
      method: 'POST',
      body: { email: `pb-other-${suffix}@example.invalid`, password, name: 'PB E2E Other' },
    });
    if (other.status !== 201 || !other.body?.token) {
      fail(`could not create the second synthetic account (HTTP ${other.status})`);
      return 1;
    }

    const readTheirs = await call(`/incidents/${alertId}/events`, { token: other.body.token });
    const leaked = Array.isArray(readTheirs.body?.events) && readTheirs.body.events.length > 0;
    if (leaked) {
      fail('another account could read this incident timeline');
      return 1;
    }
    pass(`another account sees none of the timeline (HTTP ${readTheirs.status})`);

    const crossWrite = await call('/incidents/events', {
      method: 'POST',
      body: { events: [{ ...events[0], id: `${alertId}-intruder` }] },
      token: other.body.token,
    });
    if (crossWrite.status !== 400) {
      fail(`a write aimed at another account's incident was not refused (HTTP ${crossWrite.status})`);
      return 1;
    }
    pass('a write aimed at another account’s incident was refused');
  } finally {
    // --- 8. cleanup: scoped filters only, never a bare delete ---------------
    try {
      const eventsDeleted = await deleteWhere('incident_events', 'incident_id', alertId);
      const incidentDeleted = await deleteWhere('incidents', 'incident_uuid', alertId);
      if (eventsDeleted.removed === eventsDeleted.found && incidentDeleted.removed === incidentDeleted.found) {
        say(`PASS  synthetic records removed (${eventsDeleted.removed} events, ${incidentDeleted.removed} incident)`);
      } else {
        say(
          `WARN  cleanup incomplete (events ${eventsDeleted.removed}/${eventsDeleted.found}, ` +
            `incident ${incidentDeleted.removed}/${incidentDeleted.found}); remove manually: incident uuid ${alertId}`,
        );
      }
    } catch (err) {
      say(`WARN  cleanup could not run: ${String(err?.message ?? err).slice(0, 200)}`);
    }

    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(dir, { recursive: true, force: true });
  }

  say('');
  if (failed) {
    say('FAILED — the application path did not behave as required.');
    return 1;
  }

  // Prove the cleanup really landed rather than trusting the HTTP status.
  try {
    const leftoverEvents = await readEvents();
    const leftoverIncident = await readIncident();
    if (leftoverEvents.length > 0 || leftoverIncident.length > 0) {
      say(`FAIL  ${leftoverEvents.length} event rows and ${leftoverIncident.length} incident rows survived cleanup`);
      return 1;
    }
  } catch (err) {
    say(
      `WARN  could not confirm cleanup (${String(err?.message ?? err).slice(0, 120)}); ` +
        `check incident uuid ${alertId} if anything remains`,
    );
  }

  say('VERIFIED — the real routes wrote to real PocketBase, reported it truthfully,');
  say('           reopened the same rows idempotently, scoped reads and writes to');
  say('           the owning account, and left no test data behind.');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`ERROR: ${String(err?.message ?? err).slice(0, 300)}\n`);
    process.exit(1);
  });
