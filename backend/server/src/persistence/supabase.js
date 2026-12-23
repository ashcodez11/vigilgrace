/**
 * Supabase mirror for incident records.
 *
 * STATUS: the adapter is exercised against the live project by
 * `scripts/verify-supabase.mjs` (standalone proof),
 * `scripts/verify-e2e-sync.mjs` (the real route, end to end) and
 * `scripts/verify-ownership.mjs` (cross-account isolation, including whether
 * the database-side ownership triggers are installed). The standalone script is
 * NOT sufficient evidence: it writes its own synthetic rows, while the
 * application path writes rows shaped by the backend's own ids — see
 * "ID SHAPES" below, which is where the first live failure came from.
 *
 * OWNERSHIP — enforced by construction here, and by the database once
 * `backend/supabase/migrations/0002_incident_ownership.sql` is applied. See
 * `upsertIncident` for why an update may never carry `user_id`.
 *
 * AUTHENTICATION — two key formats, not interchangeable
 * -----------------------------------------------------
 * Supabase currently issues four key types; this adapter cares about the two
 * server-side ones.
 *
 *   sb_secret_...        New secret key. A short opaque string, NOT a JWT.
 *   eyJ...               Legacy `service_role` JWT.
 *
 * Per Supabase's API-keys guide: "Send publishable and secret keys on the
 * `apikey` header, not on `Authorization: Bearer`. Because the keys aren't JWTs,
 * anything that tries to verify one as a JWT" fails. So:
 *
 *   secret key   -> `apikey` only.
 *   legacy JWT   -> `apikey` AND `Authorization: Bearer <jwt>`, which is what
 *                   PostgREST uses to derive the `service_role` claim.
 *
 * An earlier version of this file always sent both headers. With a `sb_secret_`
 * key that is a guaranteed 401, which is exactly the kind of silent breakage
 * this module now has tests for.
 *
 * A `sb_publishable_` key is REFUSED here: it maps to `anon`, RLS denies the
 * write, and it is a public key that has no business in a server config. Failing
 * loudly at startup beats a mysterious 401 later.
 *
 * ID SHAPES — why the ids are mapped, not copied
 * ----------------------------------------------
 * The mirror tables declare `id`, `user_id` and `incident_id` as `uuid`:
 *
 *   incidents.id            uuid primary key
 *   incidents.user_id       uuid not null
 *   incident_events.id      text primary key      (client event id — free text)
 *   incident_events.user_id uuid not null
 *   incident_events.incident_id uuid not null references incidents(id)
 *
 * The backend's own account ids are NOT uuids — they are `u_<opaque>` strings
 * (see routes/auth.js). Writing one straight into a `uuid` column fails with
 *
 *   22P02 invalid input syntax for type uuid: "u_e5e3c893c40c1936"
 *
 * and the mirror silently mirrored NOTHING while the API still answered 200.
 * The standalone verification script never saw it, because it invents its own
 * `randomUUID()` account id.
 *
 * So ids are mapped here, in one place, so no caller can forget:
 *   - an id that is already a uuid is used verbatim (the app's alert ids are
 *     `Crypto.randomUUID()`, so a real incident keeps the id the device gave it);
 *   - anything else is mapped to a stable RFC 4122 v5 uuid derived from a
 *     fixed VigilGrace namespace. The mapping is deterministic: the same
 *     account always produces the same uuid, so per-account queries and the
 *     incident/event foreign key stay consistent.
 *
 * ARCHITECTURE: the Node backend remains the system of record. Supabase is a
 * durable mirror. A mirror failure must never fail a request or block an SOS.
 *
 * SECURITY: the key bypasses RLS. It lives only in the backend environment, is
 * never logged, never returned in a response, and never reaches the app.
 */

import { createHash } from 'node:crypto';

/**
 * Fixed namespaces for the id mapping. Changing one of these re-keys every
 * mirrored row, so they are constants and must never be edited casually.
 */
const NAMESPACE_USER = 'b3a6f1c2-7d54-4e29-9c81-0f2a5b8d6e10';
const NAMESPACE_INCIDENT = '5c1e9d74-2f86-4a03-b5d9-7e41c3a8f260';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Read configuration without ever exposing the key. */
export function supabaseConfig(env = process.env) {
  const url = String(env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  // New name first; the legacy name is still honoured for existing deployments.
  const key = String(env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) return null;
  if (!/^https:\/\/[^/\s]+$/i.test(url)) return null;

  const format = keyFormat(key);
  // A publishable key cannot write and must never be used server-side.
  if (format === 'publishable') return null;

  return { url, key, format };
}

export function isSupabaseConfigured(env = process.env) {
  return supabaseConfig(env) !== null;
}

/**
 * Classify a key by shape.
 *
 * Detection is by prefix, not by length or entropy: both key types are opaque
 * strings and guessing would be indistinguishable from the real thing.
 */
export function keyFormat(key) {
  const value = String(key || '').trim();
  if (value.startsWith('sb_secret_')) return 'secret';
  if (value.startsWith('sb_publishable_')) return 'publishable';
  // A JWT is three base64url segments separated by dots.
  if (/^eyJ[\w-]*\.[\w-]+\.[\w-]+$/.test(value)) return 'legacy-jwt';
  return 'unknown';
}

/**
 * Headers for one request.
 *
 * Exported so the header contract is testable without a network call.
 */
export function authHeaders(format, key) {
  const headers = { apikey: key, 'Content-Type': 'application/json', Accept: 'application/json' };
  if (format === 'legacy-jwt') {
    // PostgREST derives the role from this claim.
    headers.Authorization = `Bearer ${key}`;
  }
  return headers;
}

function uuidToBytes(uuid) {
  const hex = String(uuid).replace(/-/g, '');
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function bytesToUuid(bytes) {
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * RFC 4122 name-based (version 5) uuid. Deterministic: the same name and
 * namespace always produce the same uuid, which is what makes the mapping safe
 * for ids that must be stable across processes and restarts.
 */
export function uuidv5(name, namespace = NAMESPACE_USER) {
  const digest = createHash('sha1')
    .update(uuidToBytes(namespace))
    .update(Buffer.from(String(name), 'utf8'))
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  return bytesToUuid(bytes);
}

/** True when the value is already a uuid and needs no mapping. */
export function isUuid(value) {
  return UUID_RE.test(String(value || '').trim());
}

/**
 * Map a backend account id to the uuid the mirror stores.
 *
 * A value that is missing or not a string is passed through unchanged so the
 * database's own NOT NULL constraint reports it — a silent null would be
 * worse than a loud failure.
 */
export function supabaseUserId(accountId) {
  if (typeof accountId !== 'string' || accountId.length === 0) return accountId;
  const trimmed = accountId.trim();
  if (isUuid(trimmed)) return trimmed.toLowerCase();
  return uuidv5(trimmed, NAMESPACE_USER);
}

/**
 * Map an alert id to the uuid the mirror stores.
 *
 * The app's alert ids are `Crypto.randomUUID()`, so a real incident keeps the
 * exact id the device generated. A non-uuid id (a test fixture, a future id
 * format) is mapped deterministically instead of failing the whole write.
 */
export function supabaseIncidentId(alertId) {
  if (typeof alertId !== 'string' || alertId.length === 0) return alertId;
  const trimmed = alertId.trim();
  if (isUuid(trimmed)) return trimmed.toLowerCase();
  return uuidv5(trimmed, NAMESPACE_INCIDENT);
}

const REQUEST_TIMEOUT_MS = 8_000;

/**
 * Retry schedule for writes.
 *
 * Every write this adapter issues is idempotent — an insert keyed by `id` with
 * `ignore-duplicates`, or an update scoped by `id` and owner — so a retry can
 * never duplicate a row or re-own one. Two retries absorb a lost packet or a
 * cold project without turning one slow mirror write into a long queue.
 *
 * The delays run in the background: the incident request itself is bounded by
 * its own response budget and answers "pending" when that expires. Nothing here
 * is on the SOS path.
 */
const RETRY_DELAYS_MS = [250, 700];

/** Statuses that mean "try again". Everything else is a definitive answer. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {object} deps
 * @param {Record<string,string>} [deps.env]
 * @param {typeof fetch} [deps.fetchImpl] test seam
 * @param {(message: string) => void} [deps.onError] receives a redacted message
 */
export function createSupabaseMirror({
  env = process.env,
  fetchImpl = fetch,
  onError = () => {},
  /** Overridable so a failure test does not wait out the real backoff. */
  retryDelaysMs = RETRY_DELAYS_MS,
} = {}) {
  const config = supabaseConfig(env);

  /** Last failure, already redacted. Exposed for /health diagnostics. */
  let lastError = null;
  let lastAttemptAt = null;
  /** Writes currently in flight. */
  let pending = 0;

  /**
   * Remove the key from any string. Upstream error bodies sometimes echo the
   * credential back, so redaction has to be unconditional, not best-effort.
   */
  function redact(message) {
    let text = String(message ?? '');
    const key = config?.key;
    if (key) text = text.split(key).join('[redacted]');
    // Also scrub anything that merely looks like one of our key types.
    text = text.replace(/sb_secret_[A-Za-z0-9_-]+/g, '[redacted]');
    text = text.replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, '[redacted]');
    return text.slice(0, 300);
  }

  /**
   * One HTTP attempt. Never throws: a transport failure is a result.
   *
   * `status === null` means no HTTP answer arrived, so the write may or may not
   * have been applied. That is NOT the same as a failed write, and the caller
   * must not report it as one.
   */
  async function send(path, { method = 'GET', body, prefer } = {}) {
    const headers = authHeaders(config.format, config.key);
    if (prefer) headers.Prefer = prefer;
    try {
      const response = await fetchImpl(`${config.url}/rest/v1/${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await response.text().catch(() => '');
      return { ok: response.ok, status: response.status, text, transportError: null };
    } catch (err) {
      return { ok: false, status: null, text: '', transportError: redact(err?.message ?? err) };
    }
  }

  /**
   * Repeat an idempotent request on a retryable failure.
   *
   * A definitive answer (a 4xx that is not 408/425/429) is returned immediately:
   * retrying a permission rejection would only multiply it.
   */
  async function attempt(path, options) {
    let result = await send(path, options);
    for (let index = 0; index < retryDelaysMs.length && !result.ok; index += 1) {
      if (result.status !== null && !RETRYABLE_STATUS.has(result.status)) return result;
      // Jitter keeps two devices' retries from landing in lockstep.
      await sleep(retryDelaysMs[index] + Math.floor(Math.random() * 120));
      result = await send(path, options);
    }
    return result;
  }

  function recordFailure(err) {
    lastAttemptAt = new Date().toISOString();
    lastError = redact(err?.message ?? err);
    onError(lastError);
  }

  function recordSuccess() {
    lastAttemptAt = new Date().toISOString();
    lastError = null;
  }

  /**
   * Run one write, never throwing: the mirror must not break its caller.
   *
   * The result distinguishes three different things that used to be one:
   *   ok                 the row is in the database
   *   ownershipConflict  the database refused because the row belongs to
   *                      another account (retrying cannot help)
   *   unknown            no answer arrived, so the outcome is undetermined;
   *                      the write may still land, and only an idempotent
   *                      replay can settle it. Never reported as "failed".
   */
  async function write(path, options = {}) {
    if (!config) {
      return { ok: false, error: 'Supabase is not configured', unknown: false, ownershipConflict: false, status: null, body: '' };
    }
    pending += 1;
    try {
      const result = await attempt(path, options);
      if (result.ok) {
        recordSuccess();
        return { ok: true, error: null, unknown: false, ownershipConflict: false, status: result.status, body: result.text };
      }
      const unknown = result.status === null;
      const ownershipConflict = result.status === 403;
      const detail = unknown
        ? `Supabase ${options.method ?? 'GET'} ${path} got no answer: ${result.transportError}`
        : `Supabase ${options.method ?? 'GET'} ${path} failed (HTTP ${result.status}): ${redact(result.text)}`;
      recordFailure(detail);
      return {
        ok: false,
        error: lastError,
        unknown,
        ownershipConflict,
        status: result.status,
        body: result.text,
      };
    } finally {
      pending -= 1;
    }
  }

  /**
   * Who owns a mirrored incident?
   *
   * This is the ownership source of truth for the cloud copy: the local JSON
   * store is not consulted. A missing row returns `owner: null` rather than an
   * error, so the caller can tell "not mirrored yet" from "someone else's".
   */
  async function readIncidentOwner(incidentId) {
    const result = await attempt(
      `incidents?id=eq.${encodeURIComponent(incidentId)}&select=id,user_id`,
      { method: 'GET' },
    );
    if (!result.ok) {
      return {
        ok: false,
        owner: null,
        status: result.status,
        unknown: result.status === null,
        error: result.status === null
          ? 'ownership check got no answer'
          : `ownership check failed (HTTP ${result.status})`,
      };
    }
    let rows = [];
    try {
      rows = JSON.parse(result.text);
    } catch {
      rows = [];
    }
    const row = Array.isArray(rows) ? rows[0] : null;
    return {
      ok: true,
      owner: row && row.user_id ? String(row.user_id).toLowerCase() : null,
      status: result.status,
      unknown: false,
      error: null,
    };
  }

  return {
    configured: Boolean(config),

    /**
     * Configuration state for /health. Reports the key *format* and project
     * host — never the key, and never the full URL with credentials.
     */
    describe() {
      if (!config) return { configured: false, reason: 'no-credential' };
      let host = null;
      try {
        host = new URL(config.url).host;
      } catch {
        host = null;
      }
      const fingerprint = createHash('sha256').update(config.key).digest('hex').slice(0, 8);
      return {
        configured: true,
        keyFormat: config.format,
        host,
        // A stable non-reversible tag, so an operator can tell which key is in
        // use after a rotation without anyone reading the key.
        keyFingerprint: fingerprint,
        /** Writes in flight right now. */
        pending,
        /** Outcome of the most recent attempt, or null if there has been none. */
        lastError,
        lastAttemptAt,
      };
    },

    /**
     * Mirror one incident row, without ever being able to change its owner.
     *
     * Two steps, because an upsert that overwrites is exactly how an owner was
     * once stolen:
     *
     *   1. INSERT ... ON CONFLICT (id) DO NOTHING. `user_id` is sent only on this
     *      create path, and a conflicting row is left completely untouched, so a
     *      replay cannot re-key an existing emergency.
     *   2. PATCH the mutable columns, scoped by BOTH `id` AND `user_id`. The
     *      ownership assertion lives in the WHERE clause, so there is no
     *      read-then-write window to race: if another account owns the row, the
     *      filter matches nothing and the caller is told rather than allowed to
     *      overwrite it.
     *
     * `user_id` and `id` are never in the PATCH body — an update that could
     * re-own a row is the failure this shape exists to prevent.
     */
    async upsertIncident(row) {
      if (!config) {
        return {
          ok: false,
          error: 'Supabase is not configured',
          unknown: false,
          ownershipConflict: false,
          status: null,
        };
      }
      const id = supabaseIncidentId(row.id);
      const userId = supabaseUserId(row.user_id);

      const created = await write('incidents?on_conflict=id', {
        method: 'POST',
        body: [{ ...row, id, user_id: userId }],
        prefer: 'resolution=ignore-duplicates,return=minimal',
      });
      if (!created.ok) return created;

      const patch = { updated_at: row.updated_at ?? new Date().toISOString() };
      if (row.status !== undefined) patch.status = row.status;
      if (row.delivery_mode !== undefined) patch.delivery_mode = row.delivery_mode;

      const patched = await write(
        `incidents?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}`,
        { method: 'PATCH', body: patch, prefer: 'return=representation' },
      );
      if (!patched.ok) return patched;

      let matched = [];
      try {
        matched = JSON.parse(patched.body || '[]');
      } catch {
        matched = [];
      }
      if (!Array.isArray(matched) || matched.length === 0) {
        // The row exists (step 1 succeeded or the insert was ignored) but this
        // account does not own it. Refusing is the whole point.
        recordFailure('Refused to update an incident that belongs to another account.');
        return {
          ok: false,
          error: lastError,
          unknown: false,
          ownershipConflict: true,
          status: 403,
        };
      }
      return patched;
    },

    /**
     * Mirror a batch of events. `ignore-duplicates` on `id` makes replaying the
     * same batch a no-op, which is what lets the client retry after a timeout.
     *
     * The parent is checked first, in the cloud: an event may only be attached to
     * an incident owned by the same account. The check cannot be raced into an
     * owner change, because no write path in this adapter updates `user_id` and
     * migration 0002 forbids it at the database.
     */
    async insertEvents(rows) {
      if (!config) {
        return {
          ok: false,
          error: 'Supabase is not configured',
          unknown: false,
          ownershipConflict: false,
          status: null,
        };
      }
      if (rows.length === 0) {
        return { ok: true, error: null, unknown: false, ownershipConflict: false, status: null, skipped: true };
      }

      const mapped = rows.map((row) => ({
        ...row,
        incident_id: supabaseIncidentId(row.incident_id),
        user_id: supabaseUserId(row.user_id),
      }));

      const owners = new Map();
      for (const row of mapped) {
        if (!owners.has(row.incident_id)) owners.set(row.incident_id, row.user_id);
      }

      for (const [incidentId, userId] of owners) {
        const check = await readIncidentOwner(incidentId);
        if (!check.ok) {
          recordFailure(`Could not verify the owner of incident ${incidentId}: ${check.error}`);
          return {
            ok: false,
            error: lastError,
            unknown: check.unknown,
            ownershipConflict: false,
            status: check.status,
          };
        }
        if (check.owner === null) {
          recordFailure(`Incident ${incidentId} is not in the mirror, so its events cannot be attached.`);
          return { ok: false, error: lastError, unknown: false, ownershipConflict: false, status: 409 };
        }
        if (check.owner !== String(userId).toLowerCase()) {
          recordFailure(`Refused to append an event to incident ${incidentId}: another account owns it.`);
          return { ok: false, error: lastError, unknown: false, ownershipConflict: true, status: 403 };
        }
      }

      return write('incident_events?on_conflict=id', {
        method: 'POST',
        body: mapped,
        prefer: 'resolution=ignore-duplicates,return=minimal',
      });
    },

    /**
     * Read one incident's mirrored events back.
     *
     * This is the read-back half of the mirror: it proves what actually landed
     * in Supabase, rather than what the local store believes. Never throws.
     */
    async fetchEvents(incidentId) {
      if (!config) return { ok: false, error: 'Supabase is not configured', rows: [] };
      const id = supabaseIncidentId(incidentId);
      const result = await attempt(
        `incident_events?incident_id=eq.${encodeURIComponent(id)}&select=id,incident_id,user_id,type,occurred_at,status,channel`,
        { method: 'GET' },
      );
      if (!result.ok) {
        recordFailure(
          result.status === null
            ? `Supabase GET incident_events got no answer: ${result.transportError}`
            : `Supabase GET incident_events failed (HTTP ${result.status}): ${redact(result.text)}`,
        );
        return { ok: false, error: lastError, unknown: result.status === null, rows: [] };
      }
      recordSuccess();
      let rows = [];
      try {
        rows = JSON.parse(result.text);
      } catch {
        rows = [];
      }
      return { ok: true, error: null, unknown: false, rows: Array.isArray(rows) ? rows : [] };
    },

    /** Who owns a mirrored incident, straight from the cloud. Null = not mirrored. */
    readIncidentOwner,

    /** Cheap reachability check used by /health; never throws. */
    async reachable() {
      if (!config) return false;
      const result = await attempt('incidents?select=id&limit=1', { method: 'GET' });
      if (!result.ok) {
        recordFailure(
          result.status === null
            ? `Supabase health probe got no answer: ${result.transportError}`
            : `Supabase health probe failed (HTTP ${result.status}): ${redact(result.text)}`,
        );
        return false;
      }
      recordSuccess();
      return true;
    },
  };
}
