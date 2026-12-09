/**
 * SMS delivery adapters (verification codes + emergency alerts).
 *
 * The rule this module exists to enforce: nothing is ever reported as sent
 * unless a provider actually accepted it. If nothing is configured the caller
 * is told exactly that and NOTHING is sent.
 *
 * Modes (`VIGILGRACE_SMS_PROVIDER`):
 *   mock     — dev/demo only, and only with VIGILGRACE_ALLOW_MOCK=1. No SMS
 *              leaves the machine; results are labelled `simulated`.
 *   twilio   — needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or
 *              TWILIO_MESSAGING_SERVICE_SID).
 *   webhook  — needs VIGILGRACE_SMS_WEBHOOK_URL; POSTs JSON.
 *   textbee  — a self-hosted Android SMS gateway (https://textbee.dev). Needs
 *              TEXTBEE_API_KEY and TEXTBEE_DEVICE_ID. Contract (verified against
 *              docs 2026-10-22): POST {base}/api/v1/gateway/send-sms with the
 *              `x-api-key` header and `{recipients:[E.164], message, deviceId}`.
 *              See docs/TEXTBEE_GATEWAY.md.
 *
 * With no explicit mode, twilio/webhook are auto-detected from their env vars.
 * TextBee is NEVER auto-detected: a real gateway that starts sending because a
 * credential happened to exist in the environment is exactly the surprise this
 * module must prevent.
 *
 * An unrecognised provider name fails closed (`unknown`, nothing is ever sent)
 * and the process refuses to start — see `unknownProviderName()`.
 *
 * Provider credentials are read from the environment only; none are ever
 * logged, and provider "accepted" is never reported as handset delivery.
 */

export const DELIVERY_MODES = Object.freeze(['mock', 'twilio', 'webhook', 'textbee', 'unknown']);

/** Names an operator may put in VIGILGRACE_SMS_PROVIDER. */
export const KNOWN_PROVIDERS = Object.freeze(['mock', 'twilio', 'webhook', 'textbee']);

export class ProviderError extends Error {
  constructor(message, status = 502, { retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    /** True only when a second attempt is safe (nothing was queued). */
    this.retryable = retryable;
  }
}

const PROVIDER_TIMEOUT_MS = 10_000;
const TEXTBEE_DEFAULT_BASE_URL = 'https://api.textbee.dev';
const TEXTBEE_SEND_PATH = '/api/v1/gateway/send-sms';
const TEXTBEE_TIMEOUT_MS = 15_000;

/** E.164 as TextBee documents it: +, country code, number, no punctuation. */
const E164_RE = /^\+[1-9]\d{6,14}$/;

export const UNCONFIGURED_MESSAGE =
  'No SMS provider is configured on the server, so no verification code was sent. ' +
  'Configure one of: VIGILGRACE_SMS_PROVIDER=mock with VIGILGRACE_ALLOW_MOCK=1 (dev only), ' +
  'twilio with TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM, ' +
  'webhook with VIGILGRACE_SMS_WEBHOOK_URL, or ' +
  'textbee with TEXTBEE_API_KEY and TEXTBEE_DEVICE_ID.';

export const ALERT_UNCONFIGURED_MESSAGE =
  'No SMS provider is configured on the server, so no emergency message was sent to any contact. ' +
  'Configure VIGILGRACE_SMS_PROVIDER (mock | twilio | webhook | textbee) on the backend.';

/**
 * Remove anything that looks like a phone number from a provider string before
 * it can reach a log, a stored job or the app. Provider bodies can echo the
 * recipient back; the number is the one thing that must never be copied.
 *
 * Kept deliberately blunt: a run of digits long enough to be a phone number is
 * masked down to its last two digits. HTTP status codes (three digits) and most
 * provider ids survive untouched.
 */
export function redactNumbers(text) {
  return String(text ?? '').replace(/\d[\d\s().-]{5,}\d/g, (run) => {
    const digits = run.replace(/\D/g, '');
    if (digits.length < 7) return run;
    return `••••${digits.slice(-2)}`;
  });
}

function twilioReady(env) {
  return Boolean(
    env.TWILIO_ACCOUNT_SID &&
      env.TWILIO_AUTH_TOKEN &&
      (env.TWILIO_FROM || env.TWILIO_MESSAGING_SERVICE_SID),
  );
}

function textbeeKey(env) {
  return String(env.TEXTBEE_API_KEY || '').trim();
}

function textbeeDevice(env) {
  return String(env.TEXTBEE_DEVICE_ID || '').trim();
}

/** A TextBee send needs both halves of the gateway configuration. */
export function textbeeReady(env) {
  return Boolean(textbeeKey(env) && textbeeDevice(env));
}

/** Self-hosted gateways work too; the hosted API is the default. */
export function textbeeBaseUrl(env) {
  const raw = String(env.TEXTBEE_BASE_URL || '').trim();
  return (raw || TEXTBEE_DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function explicitProvider(env) {
  return String(env.VIGILGRACE_SMS_PROVIDER || '').trim().toLowerCase();
}

/**
 * The provider name an operator typed, when it is not one we implement.
 * Callers treat a non-null result as a fatal configuration error: a typo must
 * never degrade into "mock" (silence) or into whichever provider happens to
 * have credentials.
 */
export function unknownProviderName(env = process.env) {
  const explicit = explicitProvider(env);
  if (!explicit || KNOWN_PROVIDERS.includes(explicit)) return null;
  return explicit;
}

/**
 * Human-readable explanation of what is wrong with the SMS configuration, or
 * null when it is usable (or deliberately unset). Safe to log and to return to
 * the app: names only, never values.
 */
export function providerConfigProblem(env = process.env) {
  const unknown = unknownProviderName(env);
  if (unknown) {
    return (
      `VIGILGRACE_SMS_PROVIDER="${unknown}" is not a provider this server implements. ` +
      `Use one of: ${KNOWN_PROVIDERS.join(', ')} — or unset it to disable SMS delivery.`
    );
  }
  const explicit = explicitProvider(env);
  if (explicit === 'mock' && String(env.VIGILGRACE_ALLOW_MOCK || '') !== '1') {
    return 'VIGILGRACE_SMS_PROVIDER=mock also needs VIGILGRACE_ALLOW_MOCK=1 (development only).';
  }
  if (explicit === 'twilio' && !twilioReady(env)) {
    return 'VIGILGRACE_SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (or TWILIO_MESSAGING_SERVICE_SID).';
  }
  if (explicit === 'webhook' && !env.VIGILGRACE_SMS_WEBHOOK_URL) {
    return 'VIGILGRACE_SMS_PROVIDER=webhook needs VIGILGRACE_SMS_WEBHOOK_URL.';
  }
  if (explicit === 'textbee' && !textbeeReady(env)) {
    return 'VIGILGRACE_SMS_PROVIDER=textbee needs TEXTBEE_API_KEY and TEXTBEE_DEVICE_ID (from the TextBee dashboard / Android app).';
  }
  return null;
}

/** Resolve the active mode without contacting anything. */
export function resolveMode(env = process.env) {
  const explicit = explicitProvider(env);
  // Fail closed on a name we do not implement — including when other provider
  // credentials are present in the environment.
  if (unknownProviderName(env)) return 'unknown';
  if (explicit === 'mock') {
    return String(env.VIGILGRACE_ALLOW_MOCK || '') === '1' ? 'mock' : 'unknown';
  }
  if (explicit === 'twilio') return twilioReady(env) ? 'twilio' : 'unknown';
  if (explicit === 'textbee') return textbeeReady(env) ? 'textbee' : 'unknown';
  if (explicit === 'webhook') {
    return env.VIGILGRACE_SMS_WEBHOOK_URL ? 'webhook' : 'unknown';
  }
  if (twilioReady(env)) return 'twilio';
  if (env.VIGILGRACE_SMS_WEBHOOK_URL) return 'webhook';
  return 'unknown';
}

export function verificationMessage(code) {
  return `VigilGrace verification code: ${code}. Share it with the contact who requested verification. It expires in 10 minutes.`;
}

/**
 * How old a fix is, in words a person reading an SMS can act on.
 * Coarse on purpose: "last known 7 min ago" is the fact that matters, and a
 * second-precision age would imply an accuracy the OS cache does not have.
 */
function describeAge(ageMs) {
  const minutes = Math.round(ageMs / 60_000);
  if (minutes < 1) return 'under a minute ago';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/**
 * Emergency SMS body. Only what a responder needs — no digests, no internals.
 *
 * The location line carries three facts that used to be missing: the coordinates
 * as text (so they survive a link being stripped by a gateway), the accuracy, and
 * whether the fix is current. A cached OS fix can be minutes or hours old, and
 * presenting it as "Location:" would send a responder to where the user was, not
 * where they are — so it is labelled `last known` with its age.
 */
export function alertMessage({ userName, trigger, location, now = Date.now() }) {
  const who = userName ? userName : 'A VigilGrace user';
  const parts = [`VigilGrace SOS: ${who} triggered an emergency alert (${trigger}).`];
  if (location) {
    const lat = Number(location.latitude).toFixed(6);
    const lon = Number(location.longitude).toFixed(6);
    const accuracyMeters = location.accuracyMeters === null ? null : Number(location.accuracyMeters);
    const accuracy =
      accuracyMeters !== null && Number.isFinite(accuracyMeters)
        ? ` (±${Math.round(accuracyMeters)} m)`
        : '';
    const ageMs = Number.isFinite(Number(location.timestamp))
      ? Math.max(0, now - Number(location.timestamp))
      : 0;
    const stale = location.source === 'last-known' || ageMs > 120_000;
    const when = stale ? `last known ${describeAge(ageMs)}` : 'current';
    parts.push(`Location (${when}): ${lat}, ${lon}${accuracy}. Map: https://maps.google.com/?q=${lat},${lon}`);
  } else {
    parts.push('Location: not available.');
  }
  parts.push('Please try to reach them. If you cannot, contact local emergency services.');
  return parts.join(' ');
}

/** Shared Twilio POST. Returns provider acceptance, never handset delivery. */
async function postTwilioMessage(env, { to, body }) {
  const sid = env.TWILIO_ACCOUNT_SID;
  const params = new URLSearchParams({ To: to, Body: body });
  if (env.TWILIO_MESSAGING_SERVICE_SID) {
    params.set('MessagingServiceSid', env.TWILIO_MESSAGING_SERVICE_SID);
  } else {
    params.set('From', env.TWILIO_FROM);
  }
  const auth = Buffer.from(`${sid}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');

  let response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ProviderError(`Twilio could not be reached (${err.name}).`);
  }
  if (!response.ok) {
    // Provider text is useful for the operator; it never contains the code.
    const detail = redactNumbers((await response.text().catch(() => '')).slice(0, 200));
    throw new ProviderError(`Twilio rejected the message (HTTP ${response.status}): ${detail}`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!payload || (!payload.sid && payload.status !== 'queued')) {
    throw new ProviderError('Twilio accepted the connection but returned no message id.');
  }
  return { sid: payload.sid ?? null };
}

async function postWebhook(env, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (env.VIGILGRACE_SMS_WEBHOOK_TOKEN) {
    headers.Authorization = `Bearer ${env.VIGILGRACE_SMS_WEBHOOK_TOKEN}`;
  }
  let response;
  try {
    response = await fetch(env.VIGILGRACE_SMS_WEBHOOK_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ProviderError(`The SMS webhook could not be reached (${err.name}).`);
  }
  if (!response.ok) {
    const detail = redactNumbers((await response.text().catch(() => '')).slice(0, 200));
    throw new ProviderError(`The SMS webhook rejected the message (HTTP ${response.status}): ${detail}`);
  }
}

/**
 * Serialise TextBee sends in this process.
 *
 * TextBee queues messages on the Android phone and spaces them out with its own
 * configured delay (5 s on the linked device). Firing every contact at once
 * would defeat that pacing and is a documented way to collect HTTP 429s, so
 * only one request is ever in flight: the queue drains in order.
 */
let textbeeTail = Promise.resolve();
function serialTextbeeSend(env, payload) {
  const run = textbeeTail.then(
    () => sendWithTextbee(env, payload),
    () => sendWithTextbee(env, payload),
  );
  textbeeTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * One TextBee send.
 *
 * Returns a verdict instead of throwing, because the three outcomes are handled
 * very differently by the queue:
 *   accepted  — TextBee queued it (acceptance, NOT handset delivery)
 *   failed    — nothing was queued; `permanent` says whether retrying can help
 *   unknown   — the request may or may not have been queued (timeout / opaque
 *               200). MUST NOT be retried automatically: TextBee publishes no
 *               send-side idempotency key, so a retry could text the contact a
 *               second time.
 */
async function sendWithTextbee(env, { to, text }) {
  if (!E164_RE.test(String(to || ''))) {
    return {
      state: 'failed',
      permanent: true,
      detail:
        'The recipient number is not in E.164 format (+countrycode…), so TextBee was not asked to send anything.',
    };
  }

  const configuredTimeout = Number.parseInt(String(env.TEXTBEE_TIMEOUT_MS ?? ''), 10);
  const budgetMs =
    Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : TEXTBEE_TIMEOUT_MS;
  const url = `${textbeeBaseUrl(env)}${TEXTBEE_SEND_PATH}`;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // The documented authentication header. Never logged, never echoed.
        'x-api-key': textbeeKey(env),
      },
      body: JSON.stringify({
        recipients: [to],
        message: text,
        deviceId: textbeeDevice(env),
      }),
      signal: AbortSignal.timeout(budgetMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      return {
        state: 'unknown',
        detail:
          `TextBee did not answer within ${Math.round(budgetMs / 1000)} s. The gateway may still queue ` +
          'this message, so it is NOT retried automatically — check the sending phone before retrying.',
      };
    }
    // Connection refused / DNS failure: the request never reached the gateway.
    return {
      state: 'failed',
      permanent: false,
      detail: `TextBee could not be reached (${err?.name || 'network error'}); nothing was queued.`,
    };
  }

  if (response.ok) {
    const parsed = await response.json().catch(() => null);
    const data = parsed?.data ?? parsed ?? null;
    const accepted =
      data &&
      (data.success === true ||
        typeof data.smsBatchId === 'string' ||
        Number.isFinite(data.successCount));
    if (accepted) {
      const ref = typeof data.smsBatchId === 'string' ? data.smsBatchId : null;
      return {
        state: 'accepted',
        ref,
        detail: `TextBee queued the message on the gateway${ref ? ` (batch ${ref.slice(0, 12)}…)` : ''}; handset delivery is not confirmed.`,
      };
    }
    if (data && data.success === false) {
      return {
        state: 'failed',
        permanent: true,
        detail: `TextBee refused the message: ${redactNumbers(String(data.message || 'no reason given')).slice(0, 200)}`,
      };
    }
    // A 2xx we cannot read is not proof of anything.
    return {
      state: 'unknown',
      detail:
        'TextBee answered HTTP 200 but its body did not confirm acceptance. It is NOT retried automatically.',
    };
  }

  const detail = redactNumbers((await response.text().catch(() => '')).slice(0, 200));
  switch (response.status) {
    case 400:
      return {
        state: 'failed',
        permanent: true,
        detail:
          `TextBee refused the message (HTTP 400)${detail ? `: ${detail}` : ''}. ` +
          'Check the sending phone is enabled and online and its account email is verified.',
      };
    case 401:
      return {
        state: 'failed',
        permanent: true,
        detail: 'TextBee rejected the API key (HTTP 401). Check TEXTBEE_API_KEY on the backend.',
      };
    case 404:
      return {
        state: 'failed',
        permanent: true,
        detail:
          'TextBee does not recognise TEXTBEE_DEVICE_ID on this account (HTTP 404). Copy the device id from the TextBee app again.',
      };
    case 429:
      return {
        state: 'failed',
        permanent: false,
        detail: 'TextBee refused the message because a plan limit was reached (HTTP 429). Nothing was queued.',
      };
    default:
      if (response.status >= 500) {
        return {
          state: 'failed',
          permanent: false,
          detail: `TextBee reported a server error (HTTP ${response.status}); nothing was confirmed as queued.`,
        };
      }
      return {
        state: 'failed',
        permanent: true,
        detail: `TextBee refused the message (HTTP ${response.status})${detail ? `: ${detail}` : ''}`,
      };
  }
}

/**
 * Dispatch a verification code. `code` is only ever handed to the provider (or
 * returned to the caller in mock mode); it is never logged.
 */
export async function dispatchVerificationCode(env, { to, code, contact }) {
  const mode = resolveMode(env);
  if (mode === 'unknown') {
    throw new ProviderError(providerConfigProblem(env) ?? UNCONFIGURED_MESSAGE, 503);
  }
  if (mode === 'mock') return { delivery: 'mock', devCode: code };
  if (mode === 'twilio') {
    await postTwilioMessage(env, { to, body: verificationMessage(code) });
    return { delivery: 'twilio' };
  }
  if (mode === 'webhook') {
    await postWebhook(env, {
      to,
      code,
      message: verificationMessage(code),
      purpose: 'emergency-contact-verification',
      contactId: contact.id,
    });
    return { delivery: 'webhook' };
  }
  if (mode === 'textbee') {
    const verdict = await serialTextbeeSend(env, { to, text: verificationMessage(code) });
    if (verdict.state === 'accepted') return { delivery: 'textbee' };
    if (verdict.state === 'unknown') {
      // The code record is discarded by the caller, so the honest instruction is
      // to request a fresh one rather than to wait for a code that may never come.
      throw new ProviderError(`${verdict.detail} Request a new code before verifying.`, 504);
    }
    throw new ProviderError(
      verdict.detail,
      verdict.permanent ? 502 : 503,
      { retryable: !verdict.permanent },
    );
  }
  throw new ProviderError(UNCONFIGURED_MESSAGE, 503);
}

/**
 * Dispatch one emergency alert message.
 *
 * Returns a delivery verdict the app can display honestly:
 *   state 'sent'            — the provider accepted the message (NOT handset delivery)
 *   state 'simulated'       — mock mode; nothing left the machine
 *   state 'failed'          — nothing was sent, with the reason (`permanent`
 *                             says whether a later attempt could work)
 *   state 'outcome_unknown' — the provider may or may not have queued it; never
 *                             re-sent automatically
 * Throws only for unexpected errors; provider failures come back as a verdict.
 */
export async function dispatchAlertMessage(env, { to, text, meta = {} }) {
  const mode = resolveMode(env);
  if (mode === 'unknown') {
    return { delivery: 'unknown', state: 'failed', detail: ALERT_UNCONFIGURED_MESSAGE };
  }
  if (mode === 'mock') {
    return {
      delivery: 'mock',
      state: 'simulated',
      detail:
        'Mock mode (VIGILGRACE_ALLOW_MOCK=1): recorded and simulated — no SMS, call or push was sent.',
    };
  }
  try {
    if (mode === 'twilio') {
      const { sid } = await postTwilioMessage(env, { to, body: text });
      return {
        delivery: 'twilio',
        state: 'sent',
        detail: `Twilio accepted the message${sid ? ` (${String(sid).slice(0, 12)}…)` : ''}; handset delivery is not confirmed.`,
      };
    }
    if (mode === 'textbee') {
      const verdict = await serialTextbeeSend(env, { to, text });
      if (verdict.state === 'accepted') {
        return { delivery: 'textbee', state: 'sent', detail: verdict.detail };
      }
      if (verdict.state === 'unknown') {
        return { delivery: 'textbee', state: 'outcome_unknown', detail: verdict.detail };
      }
      return {
        delivery: 'textbee',
        state: 'failed',
        permanent: Boolean(verdict.permanent),
        detail: verdict.detail,
      };
    }
    await postWebhook(env, { to, message: text, purpose: 'emergency-alert', ...meta });
    return {
      delivery: 'webhook',
      state: 'sent',
      detail: 'The messaging gateway accepted the alert; handset delivery is not confirmed.',
    };
  } catch (err) {
    return { delivery: mode, state: 'failed', detail: redactNumbers(err.message) };
  }
}
