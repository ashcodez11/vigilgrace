#!/usr/bin/env node
/**
 * Idempotent PocketBase setup for the VigilGrace mirror.
 *
 *   node backend/server/scripts/pb-setup.mjs
 *
 * Authenticates as the superuser and creates (or updates) the two base
 * collections the mirror writes to:
 *
 *   incidents         one row per emergency, keyed by a unique `incident_uuid`
 *                     (the application's canonical incident id) with a
 *                     deterministic `[a-z0-9]{15}` record id.
 *   incident_events   one row per timeline entry, keyed by a unique `event_id`
 *                     (the application's canonical event id), indexed by
 *                     `incident_id`.
 *
 * Collection rules are deliberately left NULL (superuser-only): clients must
 * never read or write the mirror directly. This mirrors the Supabase posture of
 * "no anon policies on the mirror tables" — the Node backend is the only writer,
 * using its superuser credential.
 *
 * Re-running is safe: an existing collection is PATCHed to the desired schema
 * instead of being created again, so this doubles as a schema deploy.
 *
 * Exit code 0 = ready, 1 = failed, 2 = not configured.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pocketbaseConfig } from '../src/persistence/pocketbase.js';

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

async function api(config, path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = token;
  const response = await fetch(`${config.url}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text().catch(() => '');
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { ok: response.ok, status: response.status, body: parsed, text };
}

async function authenticate(config) {
  if (config.format === 'token') return config.token;
  const result = await api(config, '/api/collections/_superusers/auth-with-password', {
    method: 'POST',
    body: { identity: config.email, password: config.password },
  });
  if (!result.ok || !result.body?.token) {
    throw new Error(`superuser authentication failed (HTTP ${result.status})`);
  }
  return result.body.token;
}

function incidentsDefinition() {
  return {
    name: 'incidents',
    type: 'base',
    // Only the server (superuser) may touch the mirror; clients get nothing.
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      { name: 'incident_uuid', type: 'text', required: true },
      { name: 'user_id', type: 'text', required: true },
      { name: 'trigger', type: 'text' },
      { name: 'status', type: 'text' },
      { name: 'delivery_mode', type: 'text' },
      { name: 'location_lat', type: 'number' },
      { name: 'location_lng', type: 'number' },
      { name: 'location_accuracy_m', type: 'number' },
      { name: 'location_captured_at', type: 'text' },
      { name: 'location_source', type: 'text' },
      { name: 'created_at', type: 'text' },
      { name: 'updated_at', type: 'text' },
    ],
    indexes: ['CREATE UNIQUE INDEX `idx_incidents_uuid` ON `incidents` (`incident_uuid`)'],
  };
}

function eventsDefinition() {
  return {
    name: 'incident_events',
    type: 'base',
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      { name: 'event_id', type: 'text', required: true },
      { name: 'incident_id', type: 'text', required: true },
      { name: 'user_id', type: 'text', required: true },
      { name: 'type', type: 'text' },
      { name: 'occurred_at', type: 'text' },
      { name: 'channel', type: 'text' },
      { name: 'status', type: 'text' },
      { name: 'contact_id', type: 'text' },
      { name: 'provider_ref', type: 'text' },
      { name: 'detail', type: 'text' },
      { name: 'meta', type: 'json' },
    ],
    indexes: [
      'CREATE UNIQUE INDEX `idx_incident_events_event_id` ON `incident_events` (`event_id`)',
      'CREATE INDEX `idx_incident_events_incident_id` ON `incident_events` (`incident_id`)',
    ],
  };
}

async function upsertCollection(config, token, definition) {
  const existing = await api(config, `/api/collections/${encodeURIComponent(definition.name)}`, { token });
  if (existing.ok && existing.body?.id) {
    const updated = await api(config, `/api/collections/${existing.body.id}`, {
      method: 'PATCH',
      token,
      body: definition,
    });
    if (!updated.ok) {
      throw new Error(`could not update "${definition.name}" (HTTP ${updated.status}): ${updated.text.slice(0, 200)}`);
    }
    return 'updated';
  }
  if (existing.status === 404) {
    const created = await api(config, '/api/collections', { method: 'POST', token, body: definition });
    if (!created.ok) {
      throw new Error(`could not create "${definition.name}" (HTTP ${created.status}): ${created.text.slice(0, 200)}`);
    }
    return 'created';
  }
  throw new Error(`could not read "${definition.name}" (HTTP ${existing.status}): ${existing.text.slice(0, 200)}`);
}

async function main() {
  loadEnvFile();
  const config = pocketbaseConfig(process.env);
  if (!config) {
    say('NOT CONFIGURED — nothing was created.');
    say('Set POCKETBASE_URL and POCKETBASE_TOKEN, or POCKETBASE_SUPERUSER_EMAIL +');
    say('POCKETBASE_SUPERUSER_PASSWORD, in backend/server/.env.');
    return 2;
  }

  say(`PocketBase: ${new URL(config.url).host} (auth: ${config.format})`);

  const token = await authenticate(config);
  say('PASS  superuser authenticated');

  for (const definition of [incidentsDefinition(), eventsDefinition()]) {
    const outcome = await upsertCollection(config, token, definition);
    say(`PASS  collection "${definition.name}" ${outcome}`);
  }

  say('');
  say('READY — the mirror collections exist with the expected schema.');
  say('Ensure PocketBase runs with the hooks from backend/server/pocketbase/pb_hooks:');
  say('  ./pocketbase serve --http 127.0.0.1:8090 --hooksDir <repo>/backend/server/pocketbase/pb_hooks');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`ERROR: ${String(err?.message ?? err).slice(0, 300)}\n`);
    process.exit(1);
  });
