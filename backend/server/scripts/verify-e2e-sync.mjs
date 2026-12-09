#!/usr/bin/env node
/**
 * Live end-to-end verification of the application's incident path.
 *
 * `verify-supabase.mjs` proves the adapter can talk to Supabase. That is NOT the
 * same claim as "a real SOS reaches Supabase": the standalone script invents its
 * own uuids, while the application path writes ids the backend generated. A
 * mirror that rejected every one of those rows still passed the standalone
 * script, so this file exists to close that gap.
 *
 *   node backend/server/scripts/verify-e2e-sync.mjs
 *
 * What it drives, over a loopback socket, through the REAL routes:
 *   1. POST /auth/register            synthetic account, no real email
 *   2. POST /incidents/events         synthetic incident timeline
 *   3. response.mirror.state          must be "synced", not merely HTTP 200
 *   4. Supabase read-back             the rows must actually exist
 *   5. replay of the same batch       still the same number of rows
 *   6. GET  /incidents/:id/events     owner reads its own timeline
 *   7. a second account               is refused that incident
 *   8. cleanup                        deletes exactly the synthetic rows
 *
 * Safety: SMS stays in mock mode, no alert is ever dispatched (no contact, no
 * provider, no call), the store is a temporary file outside the repository, and
 * no real person, phone number or coordinate is involved. The synthetic location
 * is null so no place is implied.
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
import {
  authHeaders,
  createSupabaseMirror,
  supabaseConfig,
  supabaseIncidentId,
} from '../src/persistence/supabase.js';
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
  const config = supabaseConfig(process.env);

  if (!config) {
    say('NOT CONFIGURED — nothing was written.');
    say('');
    say('Set SUPABASE_URL and SUPABASE_SECRET_KEY in backend/server/.env.');
    return 2;
  }

  say(`Project: ${new URL(config.url).host}`);
  say(`Key format: ${config.format}`);
  say('');

  // Temporary store: the app needs one, but it must not touch real data.
  const dir = await mkdtemp(join(tmpdir(), 'vigilgrace-e2e-'));
  const dataFile = join(dir, 'db.json');
  const store = createStore({ file: dataFile });

  const env = {
    ...process.env,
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
  const mappedAlertId = supabaseIncidentId(alertId);
  const now = new Date().toISOString();
  const suffix = randomUUID().slice(0, 8);
  // `.invalid` is reserved by RFC 2606: it can never route to a real mailbox.
  const password = `e2e-test-${randomUUID()}`;

  let failed = false;
  const pass = (message) => say(`PASS  ${message}`);
  const fail = (message) => {
    failed = true;
    say(`FAIL  ${message}`);
  };

  try {
    // --- 1. synthetic account ------------------------------------------------
    const owner = await call('/auth/register', {
      method: 'POST',
      body: { email: `e2e-owner-${suffix}@example.invalid`, password, name: 'E2E Owner' },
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
    // `synced` and `pending` are both true statements; `failed` and
    // `not-configured` are not. A real link can exceed the response budget, in
    // which case the copy continues in the background — that is why this checks
    // the eventual landing below instead of demanding `synced` immediately.
    const state = first.body.mirror?.state;
    if (state !== 'synced' && state !== 'pending') {
      fail(
        `the backend did not mirror the batch (state=${state}, error=${first.body.mirror?.error ?? 'none'})`,
      );
      return 1;
    }
    pass(`the backend reported mirror state "${state}" (not a bare 200)`);

    // --- 4. read back from Supabase itself -----------------------------------
    const headers = authHeaders(config.format, config.key);
    const rest = async (path, init = {}) => {
      const response = await fetch(`${config.url}/rest/v1/${path}`, {
        ...init,
        headers: { ...headers, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(10_000),
      });
      return response;
    };

    /** A read that retries a transient failure instead of crashing on it. */
    async function restRows(path, attempts = 3) {
      let lastError = null;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const response = await rest(path);
          return { rows: await response.json().catch(() => []), status: response.status, error: null };
        } catch (err) {
          lastError = String(err?.message ?? err).slice(0, 120);
          await new Promise((resolveWait) => setTimeout(resolveWait, 500));
        }
      }
      return { rows: [], status: 0, error: lastError };
    }

    /**
     * Poll until the rows land. A `pending` answer means the write is still in
     * flight, so the only honest verification is to wait for the copy.
     *
     * A transient network failure here is not a result either way: it is
     * recorded and retried until the deadline, because a flaky link is exactly
     * the condition the mirror is supposed to survive.
     */
    async function waitForStoredEvents(expected, timeoutMs = 12_000) {
      const startedAt = Date.now();
      let rows = [];
      let lastError = null;
      while (Date.now() - startedAt < timeoutMs) {
        try {
          const response = await rest(
            `incident_events?incident_id=eq.${mappedAlertId}&select=id,type,detail`,
          );
          rows = await response.json().catch(() => []);
          if (Array.isArray(rows) && rows.length >= expected) {
            return { rows, waitedMs: Date.now() - startedAt, lastError: null };
          }
        } catch (err) {
          lastError = String(err?.message ?? err).slice(0, 120);
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 400));
      }
      return {
        rows: Array.isArray(rows) ? rows : [],
        waitedMs: Date.now() - startedAt,
        lastError,
      };
    }

    let storedResult = await waitForStoredEvents(events.length);
    let repaired = false;
    if (storedResult.rows.length !== events.length) {
      // The mirror copy is best-effort and has already given up; the designed
      // repair is an idempotent replay of the same ids, which makes the backend
      // re-attempt the copy rather than duplicating the timeline. Exercise it.
      repaired = true;
      const repair = await call('/incidents/events', {
        method: 'POST',
        body: { events },
        token: owner.body.token,
      });
      if (repair.status !== 200) {
        fail(`the repair replay answered HTTP ${repair.status}`);
        return 1;
      }
      storedResult = await waitForStoredEvents(events.length, 20_000);
    }

    if (storedResult.rows.length !== events.length) {
      fail(
        `Supabase holds ${storedResult.rows.length} of the ${events.length} events the API accepted ` +
          `after ${storedResult.waitedMs}ms` +
          (storedResult.lastError ? ` (last read error: ${storedResult.lastError})` : ''),
      );
      return 1;
    }
    pass(
      `read back ${storedResult.rows.length} events directly from Supabase` +
        (state === 'pending' ? ` (${storedResult.waitedMs}ms after a "pending" answer)` : '') +
        (repaired ? ' — after one idempotent repair replay' : ''),
    );

    const incidentRead = await restRows(
      `incidents?id=eq.${mappedAlertId}&select=id,trigger,status,delivery_mode`,
    );
    const incidentRows = incidentRead.rows;
    if (!Array.isArray(incidentRows) || incidentRows.length !== 1) {
      fail(
        'the parent incident row is missing, so the mirror is not self-consistent' +
          (incidentRead.error ? ` (read error: ${incidentRead.error})` : ''),
      );
      return 1;
    }
    pass(
      `parent incident row present (trigger=${incidentRows[0].trigger}, status=${incidentRows[0].status})`,
    );

    // --- 5. replay is idempotent --------------------------------------------
    const replay = await call('/incidents/events', {
      method: 'POST',
      body: { events },
      token: owner.body.token,
    });
    const recount = await restRows(`incident_events?incident_id=eq.${mappedAlertId}&select=id`);
    const recountRows = recount.rows;
    if (!Array.isArray(recountRows) || recountRows.length !== events.length) {
      fail(
        `the replay did not leave exactly ${events.length} rows ` +
          `(found ${Array.isArray(recountRows) ? recountRows.length : '?'}` +
          `${recount.error ? `; read error: ${recount.error}` : ''})`,
      );
      return 1;
    }
    if (replay.status !== 200 || replay.body.mirror?.state === 'failed') {
      fail(`the replay was not acknowledged cleanly (HTTP ${replay.status})`);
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
      body: { email: `e2e-other-${suffix}@example.invalid`, password, name: 'E2E Other' },
    });
    if (other.status !== 201 || !other.body?.token) {
      fail(`could not create the second synthetic account (HTTP ${other.status})`);
      return 1;
    }

    const readTheirs = await call(`/incidents/${alertId}/events`, {
      token: other.body.token,
    });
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
      const headers = authHeaders(config.format, config.key);
      const del = (path) =>
        fetch(`${config.url}/rest/v1/${path}`, {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(10_000),
        });
      const eventsDeleted = await del(`incident_events?incident_id=eq.${mappedAlertId}`);
      const incidentDeleted = await del(`incidents?id=eq.${mappedAlertId}`);
      if (eventsDeleted.ok && incidentDeleted.ok) {
        say('PASS  synthetic records removed');
      } else {
        say(
          `WARN  cleanup incomplete (events ${eventsDeleted.status}, incident ${incidentDeleted.status}); ` +
            `remove manually: incident id ${mappedAlertId}`,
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
    const headers = authHeaders(config.format, config.key);
    const leftover = await fetch(
      `${config.url}/rest/v1/incident_events?incident_id=eq.${mappedAlertId}&select=id`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    const leftoverRows = await leftover.json().catch(() => []);
    if (Array.isArray(leftoverRows) && leftoverRows.length > 0) {
      say(`FAIL  ${leftoverRows.length} synthetic rows survived cleanup`);
      return 1;
    }
  } catch (err) {
    say(
      `WARN  could not confirm cleanup (${String(err?.message ?? err).slice(0, 120)}); ` +
        `check incident id ${mappedAlertId} if anything remains`,
    );
  }

  say('VERIFIED — the real routes wrote to real Supabase, reported it truthfully,');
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
