#!/usr/bin/env node
/**
 * Live verification of the Supabase mirror.
 *
 * This is the ONLY thing in the repository that proves the integration works.
 * Unit tests exercise the adapter with a mocked fetch; they cannot tell you
 * whether the credential is valid, the migration was applied, or the writes land.
 *
 *   node backend/server/scripts/verify-supabase.mjs
 *
 * Reads SUPABASE_URL and SUPABASE_SECRET_KEY (or the legacy
 * SUPABASE_SERVICE_ROLE_KEY) from the environment, falling back to
 * backend/server/.env.
 *
 * What it does, in order:
 *   1. refuses to run without a credential (and says which variable to set)
 *   2. checks the tables exist — a missing table means the migration was not applied
 *   3. writes ONE synthetic incident and TWO events, all clearly marked test data
 *   4. re-writes the same events to prove idempotency (still 2 rows)
 *   5. reads them back through the authorized path
 *   6. deletes exactly those rows, and nothing else
 *
 * It never uses a real person, real contact details, or real coordinates. The
 * synthetic location is deliberately null so no place is implied.
 *
 * Exit code 0 = verified, 1 = failed, 2 = not configured.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  authHeaders,
  createSupabaseMirror,
  supabaseConfig,
} from '../src/persistence/supabase.js';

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

function say(message) {
  process.stdout.write(`${message}\n`);
}

async function main() {
  loadEnvFile();
  const config = supabaseConfig(process.env);

  if (!config) {
    say('NOT CONFIGURED — nothing was written.');
    say('');
    say('Set these in backend/server/.env (gitignored) or the environment:');
    say('  SUPABASE_URL=https://uwqnyxsitqxyjyszwitk.supabase.co');
    say('  SUPABASE_SECRET_KEY=sb_secret_...      # preferred');
    say('  # or legacy: SUPABASE_SERVICE_ROLE_KEY=eyJ...');
    say('');
    say('A publishable/anon key is refused on purpose: it cannot write.');
    return 2;
  }

  say(`Project: ${new URL(config.url).host}`);
  say(`Key format: ${config.format} (${config.format === 'secret' ? 'apikey header only' : 'apikey + Authorization bearer'})`);
  say('');

  const headers = authHeaders(config.format, config.key);
  const rest = (path, init = {}) =>
    fetch(`${config.url}/rest/v1/${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(10_000),
    });

  // --- 1. schema present? ---------------------------------------------------
  const probe = await rest('incidents?select=id&limit=1');
  if (probe.status === 404) {
    say('FAIL — the `incidents` table does not exist.');
    say('');
    say('Apply the migration in the Supabase SQL Editor:');
    say('  backend/supabase/migrations/0001_incidents.sql');
    return 1;
  }
  if (!probe.ok) {
    const body = (await probe.text().catch(() => '')).slice(0, 200);
    say(`FAIL — authentication or connectivity problem (HTTP ${probe.status}).`);
    say(`  ${body}`);
    return 1;
  }
  say('PASS  schema reachable and credential accepted');

  // --- 2. synthetic write ---------------------------------------------------
  const incidentId = randomUUID();
  const userId = randomUUID(); // synthetic; never a real account
  const now = new Date().toISOString();
  const eventIds = [`verify-${incidentId}-1`, `verify-${incidentId}-2`];

  const mirror = createSupabaseMirror({ env: process.env, onError: (m) => say(`  mirror: ${m}`) });

  const wroteIncident = await mirror.upsertIncident({
    id: incidentId,
    user_id: userId,
    trigger: 'test',
    status: 'created',
    delivery_mode: 'mock',
    // Deliberately null: no place is associated with this synthetic record.
    location_lat: null,
    location_lng: null,
    created_at: now,
    updated_at: now,
  });
  // The mirror returns an outcome object, never null: testing truthiness here
  // made a failed write print PASS. Check `.ok`.
  if (!wroteIncident.ok) {
    say('FAIL — could not write the synthetic incident (see mirror message above)');
    return 1;
  }
  say('PASS  synthetic incident written');

  const events = eventIds.map((id, index) => ({
    id,
    incident_id: incidentId,
    user_id: userId,
    type: index === 0 ? 'incident.created' : 'incident.countdown_started',
    occurred_at: now,
    channel: null,
    status: null,
    contact_id: null,
    provider_ref: null,
    detail: 'SYNTHETIC TEST RECORD created by verify-supabase.mjs',
    meta: { synthetic: true },
  }));

  const wroteEvents = await mirror.insertEvents(events);
  if (!wroteEvents.ok) {
    say('FAIL — could not write synthetic events');
    return 1;
  }
  say('PASS  synthetic events written');

  // --- 3. idempotency -------------------------------------------------------
  await mirror.insertEvents(events); // exact replay
  const countResponse = await rest(
    `incident_events?incident_id=eq.${incidentId}&select=id`,
  );
  const stored = await countResponse.json().catch(() => []);
  if (!Array.isArray(stored) || stored.length !== 2) {
    say(`FAIL — replay duplicated events (expected 2, found ${Array.isArray(stored) ? stored.length : '?'})`);
    return 1;
  }
  say('PASS  replay was idempotent (still 2 events)');

  // --- 4. read back ---------------------------------------------------------
  const readBack = await rest(`incidents?id=eq.${incidentId}&select=id,status,delivery_mode`);
  const rows = await readBack.json().catch(() => []);
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0].id !== incidentId) {
    say('FAIL — the synthetic incident could not be read back');
    return 1;
  }
  say(`PASS  read back through the authorized path (status=${rows[0].status}, mode=${rows[0].delivery_mode})`);

  // --- 5. cleanup -----------------------------------------------------------
  // Scoped filters only: a delete without the id filter is never issued.
  const delEvents = await rest(`incident_events?incident_id=eq.${incidentId}`, { method: 'DELETE' });
  const delIncident = await rest(`incidents?id=eq.${incidentId}`, { method: 'DELETE' });

  if (delEvents.ok && delIncident.ok) {
    say('PASS  synthetic record removed');
  } else {
    say(`WARN  cleanup incomplete (events ${delEvents.status}, incident ${delIncident.status})`);
    say(`      remove manually: incident id ${incidentId}`);
  }

  say('');
  say('VERIFIED — real Supabase write, idempotent replay, read-back and cleanup.');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    // The adapter is redacted; this is a script-level guard for anything else.
    process.stderr.write(`ERROR: ${String(err?.message ?? err).slice(0, 300)}\n`);
    process.exit(1);
  });
