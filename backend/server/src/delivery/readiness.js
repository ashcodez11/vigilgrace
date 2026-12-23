/**
 * Delivery readiness: "can this deployment actually send an emergency SMS?"
 *
 * WHY THIS IS SEPARATE FROM /health
 * `/health` answers "is the process up?". It answered `ok: true` for months
 * while `smsProvider` was `unknown`, i.e. while every SOS was accepted and then
 * delivered to nobody. A green health check must never be read as "emergency
 * messaging works", so readiness is its own verdict with its own status code.
 *
 * THE THREE LEVELS OF "READY", KEPT DISTINCT
 *  1. `configured`  — the required env vars are present and pass shape checks.
 *                     Always computed, no network. This is what `resolveMode()`
 *                     already gates sending on.
 *  2. `verified`    — the provider answered a *read-only* credential probe
 *                     (e.g. Twilio's account endpoint). Proves the credentials
 *                     are accepted right now. Never sends a message.
 *  3. `productionCapable` — the mode can reach a real handset. `mock` is
 *                     configured and verified but NEVER production capable: it
 *                     records a simulated send and no SMS exists.
 *
 * WHAT A PROBE IS NOT
 * It is not delivery confirmation. A verified account can still have an
 * unregistered sender, zero credit or a carrier outage; those only appear when a
 * message is attempted, which is why the per-job states in dispatcher.js remain
 * the only delivery truth.
 *
 * SECRETS: every string produced here is either a fixed sentence, a provider
 * name, or an HTTP status. Credentials are only ever read to build an
 * Authorization header, never copied into a result, a log or a response.
 */

import fs from 'node:fs';
import path from 'node:path';

import { describeMirrorConfig } from '../persistence/mirror.js';
import { supabaseConfig } from '../persistence/supabase.js';
import {
    providerConfigProblem,
    resolveMode,
    textbeeBaseUrl,
    unknownProviderName,
} from './providers.js';

/** Verdict vocabulary. Only `ready` means "a real emergency SMS can be attempted". */
export const READINESS_STATES = Object.freeze([
  'ready',
  'configured-unverified',
  'simulated-only',
  'unconfigured',
  'invalid',
  'unreachable',
]);

const PROBE_TIMEOUT_MS = 8_000;

/**
 * Working directory at module load.
 *
 * `node --env-file=.env` resolves a relative path against the cwd the process
 * was started in, and reads the file exactly once. Capturing the cwd here (not
 * at call time) keeps provenance pointing at the file that was actually read
 * even if the process changes directory later.
 */
const MODULE_CWD = process.cwd();

/** Env files declared on the command line, in the order Node applied them. */
export function envFilesFromExecArgv(execArgv = process.execArgv) {
  const files = [];
  for (let i = 0; i < execArgv.length; i += 1) {
    const arg = String(execArgv[i]);
    const inline = /^--env-file(?:-if-exists)?=(.+)$/.exec(arg);
    if (inline) {
      files.push(inline[1]);
      continue;
    }
    if (arg === '--env-file' || arg === '--env-file-if-exists') {
      const next = execArgv[i + 1];
      if (next && !String(next).startsWith('-')) {
        files.push(String(next));
        i += 1;
      }
    }
  }
  return files.filter((file) => file && file.length > 0);
}

/**
 * Which configuration this process is *actually* running with.
 *
 * WHY THIS EXISTS
 * `node --env-file=.env` reads the file once, at boot. Editing `.env` afterwards
 * changes nothing until the process restarts, and nothing in the process says
 * so: an operator who set `VIGILGRACE_SMS_PROVIDER=textbee` and still saw the
 * server report `mock` has no way to tell "the code ignores my setting" from
 * "this process is older than my edit". That ambiguity is exactly what makes a
 * misconfigured emergency path hard to find, so readiness reports the file, its
 * modification time and whether the process predates it.
 *
 * Deliberately non-fatal: a stale process is a warning, not a readiness
 * failure. The values it loaded may still be perfectly usable, and readiness
 * must keep describing the configuration the server is running with.
 *
 * Only the file name is exposed (never an absolute path): `/ready` is
 * unauthenticated, and a server's directory layout is not its business.
 */
export function configProvenance({
  execArgv = process.execArgv,
  cwd = MODULE_CWD,
  startedAt = Date.now() - Math.round(process.uptime() * 1000),
  now = () => Date.now(),
  statFile = (file) => fs.statSync(file),
} = {}) {
  const declared = envFilesFromExecArgv(execArgv);
  if (declared.length === 0) {
    return {
      loaded: false,
      file: null,
      readable: false,
      stale: false,
      nextAction: null,
      processStartedAt: new Date(startedAt).toISOString(),
      detail:
        'No --env-file was passed, so configuration comes from the process environment. Readiness ' +
        'describes the values loaded at startup.',
    };
  }

  const file = declared[declared.length - 1];
  const resolved = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  let stat = null;
  try {
    stat = statFile(resolved);
  } catch {
    stat = null;
  }

  // A one-second tolerance: filesystem mtimes and the start timestamp are not
  // taken from the same clock.
  const changedAfterStart = Boolean(stat && stat.mtimeMs > startedAt + 1000);

  return {
    loaded: true,
    file: path.basename(file),
    readable: Boolean(stat),
    modifiedAt: stat ? new Date(stat.mtimeMs).toISOString() : null,
    processStartedAt: new Date(startedAt).toISOString(),
    checkedAt: new Date(now()).toISOString(),
    stale: changedAfterStart,
    detail: !stat
      ? `The env file ${path.basename(file)} was passed at startup but cannot be read now.`
      : changedAfterStart
        ? `The env file ${path.basename(file)} was modified after this process started, so the running ` +
          'server still uses the values it loaded at boot.'
        : `The env file ${path.basename(file)} has not changed since this process started.`,
    nextAction: changedAfterStart
      ? 'Restart the backend to apply the edited env file — `node --env-file` reads it once at boot. ' +
        'This report describes the values the server loaded at startup, not the file on disk.'
      : null,
  };
}

/**
 * Configuration-only verdict for the SMS channel. No network, no secrets.
 */
export function smsReadiness(env = process.env) {
  const mode = resolveMode(env);
  const problem = providerConfigProblem(env);
  const unknown = unknownProviderName(env);

  if (unknown) {
    return {
      configured: false,
      mode: 'unknown',
      state: 'invalid',
      productionCapable: false,
      problems: [problem ?? `Unknown SMS provider "${unknown}".`],
      nextAction: `Set VIGILGRACE_SMS_PROVIDER to one of: mock, twilio, webhook, textbee — or unset it.`,
    };
  }

  if (mode === 'unknown') {
    return {
      configured: false,
      mode: 'unknown',
      state: 'unconfigured',
      productionCapable: false,
      problems: [problem ?? 'No SMS provider is configured.'],
      nextAction:
        'Configure a provider (twilio | webhook | textbee) and restart the backend. Until then every ' +
        'emergency SMS is recorded as failed with this reason — nothing is faked.',
    };
  }

  if (mode === 'mock') {
    return {
      configured: true,
      mode: 'mock',
      state: 'simulated-only',
      productionCapable: false,
      problems: [],
      note:
        'Mock mode is active: alerts are recorded as `simulated` and no SMS, call or push leaves the ' +
        'server. This is a development configuration and must not be used for real emergencies.',
      nextAction: 'Set VIGILGRACE_SMS_PROVIDER=twilio|webhook|textbee with real credentials for production.',
    };
  }

  return {
    configured: true,
    mode,
    state: 'configured-unverified',
    productionCapable: true,
    problems: [],
    nextAction:
      mode === 'webhook'
        ? 'The webhook cannot be verified without sending. Point /ready at a receiver you control and check its logs.'
        : 'Run the readiness probe (GET /ready?live=1) to confirm the provider accepts these credentials.',
  };
}

/**
 * Read-only credential probe. Returns `{ attempted, state, detail }` where state
 * is `verified | invalid | unverified | unreachable | skipped`.
 *
 * `invalid` is the only verdict that means "these credentials are wrong"; it is
 * what makes startup refuse to run. `unverified`/`unreachable` are transient
 * (DNS, provider outage) and must not take an alert path offline by themselves.
 */
export async function probeSmsProvider({
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  const staticVerdict = smsReadiness(env);
  if (!staticVerdict.configured || !staticVerdict.productionCapable) {
    return {
      attempted: false,
      state: 'skipped',
      detail:
        staticVerdict.state === 'simulated-only'
          ? 'Mock mode: there are no credentials to verify and no message to send.'
          : 'No production SMS provider is configured, so there is nothing to verify.',
    };
  }

  const signal = () => AbortSignal.timeout(timeoutMs);

  if (staticVerdict.mode === 'twilio') {
    const sid = String(env.TWILIO_ACCOUNT_SID);
    const auth = Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
    let response;
    try {
      response = await fetchImpl(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}.json`,
        { headers: { Authorization: `Basic ${auth}` }, signal: signal() },
      );
    } catch (err) {
      return {
        attempted: true,
        state: 'unreachable',
        detail: `Twilio could not be reached (${err?.name || 'network error'}). Credentials were not checked.`,
      };
    }
    if (response.status === 200) {
      const body = await response.json().catch(() => null);
      const status = body?.status;
      if (typeof status === 'string' && status !== 'active') {
        return {
          attempted: true,
          state: 'invalid',
          detail: `Twilio accepted the credentials but the account status is "${status}", so messages may be refused.`,
        };
      }
      return {
        attempted: true,
        state: 'verified',
        detail: 'Twilio accepted the account credentials (read-only check; no message was sent).',
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        attempted: true,
        state: 'invalid',
        detail:
          `Twilio rejected the credentials (HTTP ${response.status}). Check TWILIO_ACCOUNT_SID and ` +
          'TWILIO_AUTH_TOKEN on the server.',
      };
    }
    if (response.status === 429) {
      return {
        attempted: true,
        state: 'unverified',
        detail: 'Twilio rate-limited the readiness probe; credentials were not checked.',
      };
    }
    return {
      attempted: true,
      state: 'unverified',
      detail: `Twilio answered HTTP ${response.status}; credentials were not checked.`,
    };
  }

  if (staticVerdict.mode === 'textbee') {
    // `GET /api/v1/gateway/messages` is the documented read endpoint (see
    // docs/TEXTBEE_GATEWAY.md). A 200 proves the key is accepted; a 404 means the
    // endpoint or base URL is wrong, which is a configuration problem, not proof
    // of bad credentials — so it is reported as unverified, not invalid.
    const url = `${textbeeBaseUrl(env)}/api/v1/gateway/messages?limit=1`;
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { 'x-api-key': String(env.TEXTBEE_API_KEY) },
        signal: signal(),
      });
    } catch (err) {
      return {
        attempted: true,
        state: 'unreachable',
        detail: `The TextBee gateway could not be reached (${err?.name || 'network error'}). Credentials were not checked.`,
      };
    }
    if (response.status === 200) {
      return {
        attempted: true,
        state: 'verified',
        detail: 'The TextBee gateway accepted the API key (read-only check; no message was sent).',
      };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        attempted: true,
        state: 'invalid',
        detail: 'The TextBee gateway rejected TEXTBEE_API_KEY. Copy it from the TextBee dashboard again.',
      };
    }
    return {
      attempted: true,
      state: 'unverified',
      detail:
        `The TextBee gateway answered HTTP ${response.status} for a read-only probe. Check TEXTBEE_BASE_URL ` +
        'and that TEXTBEE_DEVICE_ID belongs to this account before relying on it.',
    };
  }

  // webhook: verification would require POSTing, which is the thing we must not
  // do casually. Report it as configured but unproven.
  return {
    attempted: false,
    state: 'unverified',
    detail:
      'A webhook receiver cannot be verified without sending it a message. Point the backend at a receiver ' +
      'you control and watch its logs for the first real alert.',
  };
}

/**
 * Full readiness verdict.
 *
 * @param {object} opts
 * @param {Record<string,string>} [opts.env]
 * @param {boolean} [opts.live] run the network credential probe
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.now]
 * @param {object} [opts.services] extra service verdicts (geo, persistence) so
 *   /ready can describe the whole deployment without this module importing them.
 */
export async function assessReadiness({
  env = process.env,
  live = false,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  services = {},
  config = configProvenance({ now }),
} = {}) {
  const sms = smsReadiness(env);
  const probe = live
    ? await probeSmsProvider({ env, fetchImpl })
    : { attempted: false, state: 'skipped', detail: 'Run GET /ready?live=1 to verify the provider credentials.' };

  // A credential probe that was not run is NOT a failure: static configuration
  // is still enough to accept alerts. A probe that ran and proved the
  // credentials wrong is a failure.
  const credentialsInvalid = probe.state === 'invalid';
  const ready = sms.productionCapable && sms.configured && !credentialsInvalid;

  const warnings = [];
  if (sms.state === 'simulated-only') {
    warnings.push('SMS provider is mock: no emergency message will reach a real handset.');
  }
  if (sms.state === 'unconfigured' || sms.state === 'invalid') {
    warnings.push('SMS is not configured: emergency alerts will be recorded as failed, not delivered.');
  }
  if (probe.state === 'unreachable' || probe.state === 'unverified') {
    warnings.push(`Provider credentials were not verified: ${probe.detail}`);
  }
  if (config.stale) {
    warnings.push(
      'The env file changed after this process started: the running server is still using the values ' +
        'it loaded at boot. Restart it before trusting this report.',
    );
  }

  return {
    ready,
    checkedAt: new Date(now()).toISOString(),
    version: '1.0.0',
    environment: sms.state === 'simulated-only' ? 'development' : 'production',
    sms: { ...sms, live: probe },
    // Which configuration is running, as opposed to what the file says now.
    config,
    services,
    warnings,
  };
}

/** Mirror configuration only; the mirror is not required for SOS. */
export function persistenceReadiness(env = process.env) {
  const mirror = describeMirrorConfig(env);
  const config = supabaseConfig(env);
  return {
    local: 'json-file',
    // Which mirror provider this process selected (supabase | pocketbase | null).
    provider: mirror.provider ?? null,
    // Kept verbatim for backward compatibility with existing dashboards.
    supabaseMirror: config ? { configured: true, keyFormat: config.format } : { configured: false },
    // Provider-aware description of the active mirror.
    mirror,
  };
}
