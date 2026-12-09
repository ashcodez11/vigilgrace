/**
 * PocketBase mirror for incident records.
 *
 * WHY THIS EXISTS
 * The Supabase mirror (`supabase.js`) points at a project whose host no longer
 * resolves. PocketBase — a single MIT-licensed Go binary with embedded SQLite —
 * is an ALTERNATIVE mirror provider that can run next to the backend. This file
 * is the PocketBase counterpart of the Supabase adapter and keeps the SAME
 * public shape and semantics, so `routes/incidents.js` does not care which one
 * it is talking to. Supabase is untouched and keeps working exactly as before.
 *
 * ARCHITECTURE: the Node backend remains the system of record. PocketBase is a
 * durable mirror. A mirror failure must never fail a request or block an SOS.
 *
 * ID SHAPES — why the ids are mapped, not copied
 * ----------------------------------------------
 * PocketBase record ids are `[a-z0-9]{15}` (see the `id` system field it
 * creates). The backend's own ids are NOT that shape: account ids are
 * `u_<opaque>` and alert/event ids are uuids or `evt-...` free text. A 36-char
 * uuid simply CANNOT be a PocketBase record id, so ids are mapped here, in one
 * place, so no caller can forget:
 *   - the record `id` is a deterministic 15-char base36 string derived from
 *     `sha256("<kind>:<canonicalId>")`, so the same canonical id always maps to
 *     the same record id across processes and restarts;
 *   - the canonical id itself is kept in a dedicated unique field
 *     (`incidents.incident_uuid`, `incident_events.event_id`) so the mirror can
 *     still be cross-referenced with the application's own ids.
 *
 * IDEMPOTENCY comes from create-with-deterministic-id: PocketBase rejects a
 * duplicate record id or unique value with HTTP 400 and
 * `data.<field>.code === "validation_not_unique"`. That is treated here as
 * "already exists" — an idempotent no-op, never an error — which is what lets
 * the client replay a batch after a timeout.
 *
 * OWNERSHIP — PocketBase has no conditional update or `ON CONFLICT`, so the
 * owner is read BEFORE any write and a different owner is refused outright
 * (`ownershipConflict: true`, HTTP 403). `user_id` and `id` are never in an
 * update body. `backend/server/pocketbase/pb_hooks/main.pb.js` adds the
 * database-level invariant (immutable owner, append-only events) that migration
 * 0002 gives Supabase.
 *
 * AUTHENTICATION — the header is the RAW token
 * --------------------------------------------
 * PocketBase expects `Authorization: <token>` (NOT `Authorization: Bearer
 * <token>`). Two credential forms are supported: a pre-issued
 * `POCKETBASE_TOKEN` used as-is, or `POCKETBASE_SUPERUSER_EMAIL` +
 * `POCKETBASE_SUPERUSER_PASSWORD`, authenticated lazily against
 * `/api/collections/_superusers/auth-with-password` and cached; a cached token
 * that expires is refreshed exactly once on a 401.
 *
 * SECURITY: the credential bypasses PocketBase's collection rules. It lives
 * only in the backend environment, is never logged, never returned in a
 * response, and never reaches the app.
 */

import { createHash } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 8_000;

/**
 * Retry schedule for writes, identical to the Supabase adapter's.
 *
 * Every write this adapter issues is idempotent — a create keyed by a
 * deterministic id, or an update that never touches `user_id` — so a retry can
 * never duplicate a row or re-own one. Two retries absorb a lost packet or a
 * cold server without turning one slow mirror write into a long queue.
 */
const RETRY_DELAYS_MS = [250, 700];

/** Statuses that mean "try again". Everything else is a definitive answer. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A plain-http base URL is only acceptable for a loopback dev server. */
const LOCAL_HOST_RE = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)(:\d+)?$/i;

/**
 * Read configuration without ever exposing the credential.
 *
 * Takes precedence order: an explicit token wins over email+password, because a
 * pre-issued token is the least surprising thing to honour when both are set.
 */
export function pocketbaseConfig(env = process.env) {
  const url = String(env.POCKETBASE_URL || '').trim().replace(/\/+$/, '');
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === 'https:') {
    // fine
  } else if (parsed.protocol === 'http:' && LOCAL_HOST_RE.test(parsed.host)) {
    // allowed only for local development
  } else {
    return null;
  }

  const token = String(env.POCKETBASE_TOKEN || '').trim();
  if (token) return { url, format: 'token', token };

  const email = String(env.POCKETBASE_SUPERUSER_EMAIL || '').trim();
  const password = String(env.POCKETBASE_SUPERUSER_PASSWORD || '');
  if (email && password) return { url, format: 'password', email, password };

  return null;
}

export function isPocketBaseConfigured(env = process.env) {
  return pocketbaseConfig(env) !== null;
}

/**
 * Deterministic, PocketBase-safe record id.
 *
 * PocketBase record ids are `[a-z0-9]{15}`, so a canonical id (a uuid, an
 * `u_...` account id, an `evt-...` event id) cannot be used verbatim. The same
 * canonical id always produces the same 15-char base36 string, which is the
 * whole basis of idempotent creates.
 *
 * `kind` separates the id spaces ("incident" vs "event") so two different rows
 * that happen to share a canonical id cannot collide.
 */
export function pocketbaseRecordId(kind, canonicalId) {
  const digest = createHash('sha256').update(`${kind}:${String(canonicalId)}`).digest('hex');
  let value = BigInt(`0x${digest}`).toString(36);
  if (value.length > 15) value = value.slice(0, 15);
  return value.padStart(15, '0');
}

/** Escape a value for a PocketBase filter string literal. */
function quoteFilterValue(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** True when a PocketBase 400 body is a uniqueness rejection. */
function isDuplicate(text) {
  try {
    const data = JSON.parse(text)?.data;
    if (!data || typeof data !== 'object') return false;
    return Object.values(data).some((entry) => entry && entry.code === 'validation_not_unique');
  } catch {
    return false;
  }
}

/**
 * @param {object} deps
 * @param {Record<string,string>} [deps.env]
 * @param {typeof fetch} [deps.fetchImpl] test seam
 * @param {(message: string) => void} [deps.onError] receives a redacted message
 */
export function createPocketBaseMirror({
  env = process.env,
  fetchImpl = fetch,
  onError = () => {},
  retryDelaysMs = RETRY_DELAYS_MS,
} = {}) {
  const config = pocketbaseConfig(env);

  let lastError = null;
  let lastAttemptAt = null;
  let pending = 0;

  /** Token used for the `Authorization` header. A pre-issued token never changes. */
  let cachedToken = config && config.format === 'token' ? config.token : null;
  /** De-duplicates concurrent lazy authentications. */
  let authInFlight = null;

  /**
   * Remove the credential from any string. Upstream error bodies sometimes echo
   * it back, so redaction is unconditional, not best-effort.
   */
  function redact(message) {
    let text = String(message ?? '');
    if (config) {
      for (const secret of [config.token, config.password]) {
        if (typeof secret === 'string' && secret.length > 0) text = text.split(secret).join('[redacted]');
      }
    }
    // A superuser token is a JWT; scrub anything that looks like one too.
    text = text.replace(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g, '[redacted]');
    return text.slice(0, 300);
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
   * Exchange the configured credentials for a superuser token. Never throws:
   * the failure is returned as `{ error }` so a request can report it.
   */
  async function doAuthenticate() {
    let response;
    try {
      response = await fetchImpl(`${config.url}/api/collections/_superusers/auth-with-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ identity: config.email, password: config.password }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      return { error: { status: null, text: '', transportError: redact(err?.message ?? err) } };
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      return { error: { status: response.status, text, transportError: null } };
    }
    let token = null;
    try {
      token = JSON.parse(text)?.token ?? null;
    } catch {
      token = null;
    }
    if (!token) {
      return { error: { status: response.status, text: 'auth response had no token', transportError: null } };
    }
    cachedToken = token;
    return { token };
  }

  async function ensureToken() {
    if (!config) return { token: null };
    if (config.format === 'token') return { token: config.token };
    if (cachedToken) return { token: cachedToken };
    if (!authInFlight) {
      authInFlight = doAuthenticate().finally(() => {
        authInFlight = null;
      });
    }
    return authInFlight;
  }

  /**
   * One HTTP attempt. Never throws: a transport failure is a result.
   *
   * `status === null` means no HTTP answer arrived, so the write may or may not
   * have been applied. That is NOT the same as a failed write.
   */
  async function sendOnce(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const auth = await ensureToken();
    if (auth.error) {
      return {
        ok: false,
        status: auth.error.status,
        text: auth.error.text ?? '',
        transportError: auth.error.transportError ?? null,
      };
    }
    // PocketBase expects the RAW token, not `Bearer <token>`.
    if (auth.token) headers.Authorization = auth.token;

    try {
      const response = await fetchImpl(`${config.url}${path}`, {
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

  /** One attempt, plus a single re-authentication if a cached token expired. */
  async function send(path, options = {}) {
    let result = await sendOnce(path, options);
    if (result.status === 401 && config.format === 'password') {
      cachedToken = null;
      result = await sendOnce(path, options);
    }
    return result;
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

  /**
   * Run one write, never throwing: the mirror must not break its caller.
   *
   * The result distinguishes three things that must not be conflated:
   *   ok                 the row is in the database
   *   ownershipConflict  the server refused because the row belongs to another
   *                      account (retrying cannot help)
   *   unknown            no answer arrived, so the outcome is undetermined;
   *                      only an idempotent replay can settle it. Never "failed".
   *
   * `duplicateIsOk` turns a uniqueness rejection into a success: for a
   * create-with-deterministic-id that means the row already exists.
   */
  async function write(path, options = {}) {
    if (!config) {
      return { ok: false, error: 'PocketBase is not configured', unknown: false, ownershipConflict: false, status: null, body: '' };
    }
    pending += 1;
    try {
      const result = await attempt(path, options);
      if (result.ok) {
        recordSuccess();
        return { ok: true, error: null, unknown: false, ownershipConflict: false, status: result.status, body: result.text };
      }
      if (options.duplicateIsOk && result.status === 400 && isDuplicate(result.text)) {
        recordSuccess();
        return { ok: true, error: null, unknown: false, ownershipConflict: false, status: result.status, body: result.text };
      }
      const unknown = result.status === null;
      const ownershipConflict = result.status === 403;
      const detail = unknown
        ? `PocketBase ${options.method ?? 'GET'} ${path} got no answer: ${result.transportError}`
        : `PocketBase ${options.method ?? 'GET'} ${path} failed (HTTP ${result.status}): ${redact(result.text)}`;
      recordFailure(detail);
      return { ok: false, error: lastError, unknown, ownershipConflict, status: result.status, body: result.text };
    } finally {
      pending -= 1;
    }
  }

  /**
   * Who owns a mirrored incident? The cloud is the source of truth; the local
   * JSON store is not consulted. A missing row returns `owner: null` rather than
   * an error, so the caller can tell "not mirrored yet" from "someone else's".
   */
  async function readIncidentOwner(incidentId) {
    if (!config) return { ok: false, owner: null, status: null, unknown: false, error: 'PocketBase is not configured' };
    const result = await attempt(
      `/api/collections/incidents/records?filter=${encodeURIComponent(`incident_uuid=${quoteFilterValue(incidentId)}`)}&perPage=1&fields=id,user_id`,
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
    let items = [];
    try {
      items = JSON.parse(result.text)?.items ?? [];
    } catch {
      items = [];
    }
    const row = Array.isArray(items) ? items[0] : null;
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
     * Configuration state for /health. Reports the credential *format* and host
     * — never the credential, and never the full URL with credentials.
     */
    describe() {
      if (!config) return { configured: false, reason: 'no-credential' };
      let host = null;
      try {
        host = new URL(config.url).host;
      } catch {
        host = null;
      }
      const credential = config.format === 'token' ? config.token : `${config.email}:${config.password}`;
      const fingerprint = createHash('sha256').update(credential).digest('hex').slice(0, 8);
      return {
        configured: true,
        keyFormat: config.format,
        host,
        // A stable non-reversible tag, so an operator can tell which credential
        // is in use after a rotation without anyone reading it.
        keyFingerprint: fingerprint,
        pending,
        lastError,
        lastAttemptAt,
      };
    },

    /**
     * Mirror one incident row, without ever being able to change its owner.
     *
     * PocketBase has no conditional update and no `ON CONFLICT`, so the two
     * Supabase guarantees are reproduced with three steps:
     *   1. READ the cloud owner first. A different owner is refused outright —
     *      there is no read-then-write window to race because every writer here
     *      is single-process and the pb_hooks make `user_id` immutable at the
     *      database as well.
     *   2. CREATE with a deterministic id if the row is absent. `user_id` is sent
     *      only on this create path; a uniqueness rejection means "already
     *      exists" and is an idempotent no-op, never an owner change.
     *   3. UPDATE the mutable columns only. `user_id` and `id` are never in the
     *      update body, so a replay cannot re-key an emergency.
     */
    async upsertIncident(row) {
      if (!config) {
        return { ok: false, error: 'PocketBase is not configured', unknown: false, ownershipConflict: false, status: null };
      }
      const canonicalId = String(row.id);
      const recordId = pocketbaseRecordId('incident', canonicalId);
      const userId = String(row.user_id ?? '');
      const nowIso = new Date().toISOString();

      const existing = await readIncidentOwner(canonicalId);
      if (!existing.ok) {
        return {
          ok: false,
          error: existing.error,
          unknown: existing.unknown,
          ownershipConflict: false,
          status: existing.status,
        };
      }
      if (existing.owner !== null && existing.owner !== userId.toLowerCase()) {
        recordFailure('Refused to update an incident that belongs to another account.');
        return { ok: false, error: lastError, unknown: false, ownershipConflict: true, status: 403 };
      }

      // A number field cannot take null, so optional coordinates are only sent
      // when the caller actually has one.
      const record = {
        id: recordId,
        incident_uuid: canonicalId,
        user_id: userId,
        trigger: row.trigger ?? 'manual',
        status: row.status ?? '',
        delivery_mode: row.delivery_mode ?? '',
        location_captured_at: row.location_captured_at ?? '',
        location_source: row.location_source ?? '',
        created_at: row.created_at ?? nowIso,
        updated_at: row.updated_at ?? nowIso,
      };
      for (const key of ['location_lat', 'location_lng', 'location_accuracy_m']) {
        if (typeof row[key] === 'number' && Number.isFinite(row[key])) record[key] = row[key];
      }

      const created = await write('/api/collections/incidents/records', {
        method: 'POST',
        duplicateIsOk: true,
        body: record,
      });
      if (!created.ok) return created;

      const patch = { updated_at: row.updated_at ?? nowIso };
      if (row.status !== undefined) patch.status = row.status ?? '';
      if (row.delivery_mode !== undefined) patch.delivery_mode = row.delivery_mode ?? '';

      return write(`/api/collections/incidents/records/${recordId}`, {
        method: 'PATCH',
        body: patch,
      });
    },

    /**
     * Mirror a batch of events. The parent is checked first, in the cloud: an
     * event may only be attached to an incident owned by the same account.
     * Deterministic record ids make a replay an idempotent no-op.
     *
     * PocketBase's batch endpoint is disabled by default, so events are written
     * one at a time. Each write is idempotent, so a partial batch is repaired by
     * replaying the same ids rather than duplicated.
     */
    async insertEvents(rows) {
      if (!config) {
        return { ok: false, error: 'PocketBase is not configured', unknown: false, ownershipConflict: false, status: null };
      }
      if (rows.length === 0) {
        return { ok: true, error: null, unknown: false, ownershipConflict: false, status: null, skipped: true };
      }

      const mapped = rows.map((row) => ({
        ...row,
        incident_id: String(row.incident_id),
        user_id: String(row.user_id),
      }));

      const owners = new Map();
      for (const row of mapped) {
        if (!owners.has(row.incident_id)) owners.set(row.incident_id, row.user_id);
      }

      for (const [incidentId, userId] of owners) {
        const check = await readIncidentOwner(incidentId);
        if (!check.ok) {
          recordFailure(`Could not verify the owner of incident ${incidentId}: ${check.error}`);
          return { ok: false, error: lastError, unknown: check.unknown, ownershipConflict: false, status: check.status };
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

      let last = { ok: true, status: 200, body: '' };
      for (const row of mapped) {
        const result = await write('/api/collections/incident_events/records', {
          method: 'POST',
          duplicateIsOk: true,
          body: {
            id: pocketbaseRecordId('event', row.id),
            event_id: String(row.id),
            incident_id: row.incident_id,
            user_id: row.user_id,
            type: row.type ?? '',
            occurred_at: row.occurred_at ?? '',
            channel: row.channel ?? '',
            status: row.status ?? '',
            contact_id: row.contact_id ?? '',
            provider_ref: row.provider_ref ?? '',
            detail: row.detail ?? '',
            meta: row.meta ?? {},
          },
        });
        if (!result.ok) return result;
        last = result;
      }
      return { ok: true, error: null, unknown: false, ownershipConflict: false, status: last.status, body: last.body };
    },

    /**
     * Read one incident's mirrored events back. This is the read-back half of the
     * mirror: it proves what actually landed, rather than what the local store
     * believes. Never throws.
     */
    async fetchEvents(incidentId) {
      if (!config) return { ok: false, error: 'PocketBase is not configured', rows: [] };
      const filter = `incident_id=${quoteFilterValue(incidentId)}`;
      const result = await attempt(
        `/api/collections/incident_events/records?filter=${encodeURIComponent(filter)}&perPage=200&fields=id,event_id,incident_id,user_id,type,occurred_at,status,channel`,
        { method: 'GET' },
      );
      if (!result.ok) {
        recordFailure(
          result.status === null
            ? `PocketBase GET incident_events got no answer: ${result.transportError}`
            : `PocketBase GET incident_events failed (HTTP ${result.status}): ${redact(result.text)}`,
        );
        return { ok: false, error: lastError, unknown: result.status === null, rows: [] };
      }
      recordSuccess();
      let items = [];
      try {
        items = JSON.parse(result.text)?.items ?? [];
      } catch {
        items = [];
      }
      return { ok: true, error: null, unknown: false, rows: Array.isArray(items) ? items : [] };
    },

    /** Who owns a mirrored incident, straight from the cloud. Null = not mirrored. */
    readIncidentOwner,

    /** Cheap reachability check used by /health; never throws. */
    async reachable() {
      if (!config) return false;
      const result = await attempt('/api/health', { method: 'GET' });
      if (!result.ok) {
        recordFailure(
          result.status === null
            ? `PocketBase health probe got no answer: ${result.transportError}`
            : `PocketBase health probe failed (HTTP ${result.status}): ${redact(result.text)}`,
        );
        return false;
      }
      recordSuccess();
      return true;
    },
  };
}
