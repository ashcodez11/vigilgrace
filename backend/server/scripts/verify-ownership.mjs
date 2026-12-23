#!/usr/bin/env node
/**
 * Live cross-account ownership verification.
 *
 * Proves, against the real project, that an incident cannot be claimed by
 * another account — at three separate layers, because each one alone is not
 * enough:
 *
 *   1. the app route refuses a write aimed at another account's incident;
 *   2. the adapter refuses to append events to an incident the cloud says
 *      belongs to someone else (the cloud, not the local JSON store, is asked);
 *   3. the database refuses to re-key an existing incident at all (migration
 *      0002). This layer is what holds if a future writer forgets the rules.
 *
 *   node backend/server/scripts/verify-ownership.mjs
 *
 * Exit codes:
 *   0  every layer verified
 *   1  a check failed
 *   2  Supabase is not configured
 *   3  adapter/route isolation verified, but migration 0002 is NOT applied, so
 *      the database-level guarantee does not exist yet
 *
 * Safety: synthetic accounts (`example.invalid`), synthetic incidents, SMS in
 * mock mode, no alert dispatched to any contact or provider, and only the rows
 * this script created are deleted. The re-own probe runs against a throwaway
 * incident and restores its owner even when the guard is missing.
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
  supabaseUserId,
} from '../src/persistence/supabase.js';
import { createStore } from '../src/util/store.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const say = (message) => process.stdout.write(`${message}\n`);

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

function client(base) {
  return async (path, { method = 'GET', body, token } = {}) => {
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
}

async function main() {
  loadEnvFile();
  const config = supabaseConfig(process.env);
  if (!config) {
    say('NOT CONFIGURED — nothing was written.');
    say('Set SUPABASE_URL and SUPABASE_SECRET_KEY in backend/server/.env.');
    return 2;
  }

  const rest = async (path, init = {}) => {
    const response = await fetch(`${config.url}/rest/v1/${path}`, {
      ...init,
      headers: { ...authHeaders(config.format, config.key), ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(10_000),
    });
    return response;
  };
  const restJson = async (path) => {
    try {
      const response = await rest(path, { method: 'GET' });
      return { ok: response.ok, status: response.status, rows: await response.json() };
    } catch (err) {
      return { ok: false, status: 0, rows: [], error: String(err?.message ?? err) };
    }
  };

  say(`Project: ${new URL(config.url).host}`);
  say('');

  const dir = await mkdtemp(join(tmpdir(), 'vigilgrace-owner-'));
  const store = createStore({ file: join(dir, 'db.json') });
  const env = {
    ...process.env,
    VIGILGRACE_SMS_PROVIDER: 'mock',
    VIGILGRACE_ALLOW_MOCK: '1',
    VIGILGRACE_RATE_LIMIT_DISABLED: '1',
  };
  const server = createServer(buildApp({ store, env }));
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = client(base);
  const mirror = createSupabaseMirror({ env: process.env });

  const suffix = randomUUID().slice(0, 8);
  const password = `own-test-${randomUUID()}`;
  const alertId = randomUUID(); // already a uuid: the mirror keeps it verbatim
  const probeId = randomUUID();
  const now = new Date().toISOString();
  const created = [];

  let failed = false;
  const pass = (message) => say(`PASS  ${message}`);
  const fail = (message) => {
    failed = true;
    say(`FAIL  ${message}`);
  };

  const incidentId = supabaseIncidentId(alertId);
  const probeIncidentId = supabaseIncidentId(probeId);

  /** Delete exactly the synthetic rows this run created. */
  const cleanup = async (id) => {
    await rest(`incident_events?incident_id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });
    await rest(`incidents?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE' });
  };

  try {
    const owner = await call('/auth/register', {
      method: 'POST',
      body: { email: `own-a-${suffix}@example.invalid`, password, name: 'Owner A' },
    });
    const intruder = await call('/auth/register', {
      method: 'POST',
      body: { email: `own-b-${suffix}@example.invalid`, password, name: 'Other B' },
    });
    if (owner.status !== 201 || intruder.status !== 201) {
      fail(`could not register the synthetic accounts (${owner.status}/${intruder.status})`);
      return 1;
    }
    const ownerId = supabaseUserId(owner.body.user.id);
    const intruderId = supabaseUserId(intruder.body.user.id);
    pass('synthetic accounts A and B created');

    // --- A mirrors its own incident ---------------------------------------
    const events = [
      { id: `${alertId}-created`, alertId, type: 'incident.created', at: now, meta: { trigger: 'manual', synthetic: true } },
      { id: `${alertId}-cancelled`, alertId, type: 'incident.cancelled', at: now, meta: { synthetic: true } },
    ];
    const mirrored = await call('/incidents/events', {
      method: 'POST',
      body: { events },
      token: owner.body.token,
    });
    if (mirrored.status !== 200) {
      fail(`A could not mirror its incident (HTTP ${mirrored.status})`);
      return 1;
    }
    created.push(incidentId);

    // A "pending" answer is honest but needs waiting for; either is acceptable
    // here because ownership is read back from the cloud below.
    if (!['synced', 'pending'].includes(mirrored.body.mirror?.state)) {
      fail(`A's incident did not reach the mirror (state=${mirrored.body.mirror?.state})`);
      return 1;
    }

    let ownerRow = null;
    for (let attempt = 0; attempt < 40 && !ownerRow; attempt += 1) {
      const read = await restJson(`incidents?id=eq.${incidentId}&select=id,user_id`);
      ownerRow = Array.isArray(read.rows) && read.rows[0] ? read.rows[0] : null;
      if (!ownerRow) await new Promise((r) => setTimeout(r, 300));
    }
    if (!ownerRow) {
      fail('the mirrored incident could not be read back');
      return 1;
    }
    if (String(ownerRow.user_id).toLowerCase() !== ownerId) {
      fail('the mirrored incident is not owned by A');
      return 1;
    }
    pass('A owns the mirrored incident');

    // The events are written after the parent row, so a "pending" answer means
    // they may still be in flight. Wait for the copy rather than assume it.
    let storedEvents = [];
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const read = await restJson(
        `incident_events?incident_id=eq.${incidentId}&select=id,user_id`,
      );
      storedEvents = Array.isArray(read.rows) ? read.rows : [];
      if (storedEvents.length >= events.length) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (storedEvents.length !== events.length) {
      fail(`the timeline did not reach the mirror (${storedEvents.length}/${events.length} events)`);
      return 1;
    }
    pass(`A’s ${storedEvents.length} events are in the mirror`);

    // --- Layer 1: the route refuses B --------------------------------------
    const routeWrite = await call('/incidents/events', {
      method: 'POST',
      body: { events: [{ ...events[1], id: `${alertId}-intruder` }] },
      token: intruder.body.token,
    });
    if (routeWrite.status !== 400) {
      fail(`the route accepted B's write to A's incident (HTTP ${routeWrite.status})`);
      return 1;
    }
    pass('the app route refused B’s write (HTTP 400)');

    const routeRead = await call(`/incidents/${alertId}/events`, { token: intruder.body.token });
    const leaked = Array.isArray(routeRead.body?.events) && routeRead.body.events.length > 0;
    if (leaked) {
      fail('B could read A’s timeline through the API');
      return 1;
    }
    pass('B cannot read A’s timeline through the API');

    // --- Layer 2: the adapter asks the cloud, not the local store ----------
    const adapterWrite = await mirror.insertEvents([
      {
        id: `${alertId}-adapter-intruder`,
        incident_id: alertId,
        user_id: intruder.body.user.id,
        type: 'incident.cancelled',
        occurred_at: now,
        meta: { synthetic: true },
      },
    ]);
    if (adapterWrite.ok || !adapterWrite.ownershipConflict) {
      fail('the adapter did not refuse an event carrying another account’s id');
      return 1;
    }
    const afterAdapter = await restJson(
      `incident_events?incident_id=eq.${incidentId}&select=id,user_id`,
    );
    if (!Array.isArray(afterAdapter.rows) || afterAdapter.rows.length !== events.length) {
      fail(`the refused write still changed the timeline (${afterAdapter.rows?.length ?? '?'} rows)`);
      return 1;
    }
    if (afterAdapter.rows.some((row) => String(row.user_id).toLowerCase() !== ownerId)) {
      fail('an event in A’s timeline is not owned by A');
      return 1;
    }
    pass('the adapter refused B and A’s timeline is unchanged');

    // B's event id must not exist anywhere.
    const strayEvent = await restJson(`incident_events?id=eq.${alertId}-adapter-intruder&select=id`);
    if (Array.isArray(strayEvent.rows) && strayEvent.rows.length > 0) {
      fail('B’s refused event exists in the mirror');
      return 1;
    }
    pass('no refused event was stored');

    // --- Layer 3: can the database itself be re-keyed? ---------------------
    // A throwaway incident, so a missing guard cannot touch A's real record.
    const probeWrite = await mirror.upsertIncident({
      id: probeId,
      user_id: owner.body.user.id,
      status: 'created',
      delivery_mode: 'mock',
      created_at: now,
      updated_at: now,
    });
    if (!probeWrite.ok) {
      fail('could not create the probe incident');
      return 1;
    }
    created.push(probeIncidentId);

    let databaseGuard = 'unknown';
    const rekey = await rest(
      `incidents?id=eq.${encodeURIComponent(probeIncidentId)}&user_id=eq.${encodeURIComponent(ownerId)}`,
      {
        method: 'PATCH',
        // Deliberately the one thing the application never does.
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ user_id: intruderId }),
      },
    );
    const rekeyBody = await rekey.text().catch(() => '');
    if (rekey.status === 403 || rekey.status === 42501) {
      databaseGuard = 'installed';
      pass('the database rejected an attempt to re-own the incident (HTTP 403)');
    } else if (rekey.ok) {
      // The guard is absent. Restore the owner immediately; this row is
      // synthetic but leaving it re-keyed would make the report a lie.
      databaseGuard = 'missing';
      const restore = await rest(
        `incidents?id=eq.${encodeURIComponent(probeIncidentId)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ user_id: ownerId }),
        },
      );
      say(
        `      note: the re-own probe ${restore.ok ? 'succeeded and was restored' : 'succeeded and could NOT be restored'}` +
          ` (HTTP ${rekey.status}${rekeyBody ? `, ${rekeyBody.slice(0, 80)}` : ''})`,
      );
    } else {
      fail(`the re-own probe gave an unexpected answer (HTTP ${rekey.status})`);
      return 1;
    }

    // Whatever happened, the application's own path must still see A as owner.
    const afterProbe = await restJson(`incidents?id=eq.${incidentId}&select=id,user_id`);
    const stillOwner =
      Array.isArray(afterProbe.rows) &&
      afterProbe.rows.length === 1 &&
      String(afterProbe.rows[0].user_id).toLowerCase() === ownerId;
    if (!stillOwner) {
      fail('A is no longer the owner of its own incident');
      return 1;
    }
    pass('A remains the owner of its own incident');

    if (databaseGuard === 'missing') {
      databaseGuardConclusion = 3;
      say('');
      say('APPLY THIS TO CLOSE THE REMAINING GAP:');
      say('  backend/supabase/migrations/0002_incident_ownership.sql');
      say('  (Supabase SQL Editor, or: psql "$DATABASE_URL" -f <that file>)');
      say('');
      say('Until it is applied, ownership is enforced by the application only:');
      say('no write path here sets user_id on an existing row, but the database');
      say('would still allow a future writer to do so.');
    }
  } finally {
    for (const id of created) {
      try {
        await cleanup(id);
      } catch {
        // Reported below by the leftover check.
      }
    }
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(dir, { recursive: true, force: true });
  }

  // Confirm cleanup rather than trusting status codes.
  try {
    const leftovers = await restJson(
      `incidents?id=in.(${[incidentId, probeIncidentId].map(encodeURIComponent).join(',')})&select=id`,
    );
    if (Array.isArray(leftovers.rows) && leftovers.rows.length > 0) {
      say(`FAIL  ${leftovers.rows.length} synthetic incident rows survived cleanup`);
      return 1;
    }
    pass('synthetic records removed');
  } catch (err) {
    say(`WARN  could not confirm cleanup: ${String(err?.message ?? err).slice(0, 120)}`);
  }

  say('');
  if (failed) {
    say('FAILED — ownership is not isolated.');
    return 1;
  }
  if (databaseGuardConclusion === 3) {
    say('PARTIAL — the application refuses cross-account access, but the database');
    say('          would still allow it. Migration 0002 is not applied.');
    return 3;
  }
  say('VERIFIED — the route, the adapter and the database all refuse to move an');
  say('           incident to another account, and B can neither read A’s timeline');
  say('           nor append to it.');
  return 0;
}

/** 0 = verified; 3 = adapter verified but the database guard is absent. */
let databaseGuardConclusion = 0;

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`ERROR: ${String(err?.message ?? err).slice(0, 300)}\n`);
    process.exit(1);
  });
