/**
 * Provider-level tests for the SMS adapters (node --test).
 *
 * No network: `globalThis.fetch` is replaced for every test, so a real TextBee
 * request can never leave the machine. What is pinned here is the contract that
 * matters for an emergency message:
 *
 *  - mock stays the default and sends nothing
 *  - an unknown provider name resolves to `unknown` (fail closed) and is fatal
 *    at startup
 *  - TextBee is called exactly as documented (URL, x-api-key, E.164 recipients,
 *    deviceId), one send in flight at a time
 *  - a refusal says whether retrying can help, and a timeout says "unknown"
 *  - secrets and full phone numbers never appear in any detail string
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  alertMessage,
  dispatchAlertMessage,
  dispatchVerificationCode,
  ProviderError,
  providerConfigProblem,
  redactNumbers,
  resolveMode,
  textbeeReady,
  unknownProviderName,
} from '../src/delivery/providers.js';

const realFetch = globalThis.fetch;
let calls = [];
let inFlight = 0;
let maxInFlight = 0;

afterEach(() => {
  globalThis.fetch = realFetch;
  calls = [];
  inFlight = 0;
  maxInFlight = 0;
});

/**
 * Replace fetch with a stub. Returning a plain object is fine: the adapter only
 * reads `ok`, `status`, `json()` and `text()`.
 */
function stubFetch(handler) {
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await handler({ url: String(url), init });
    } finally {
      inFlight -= 1;
    }
  };
  return calls;
}

/** A fetch that must never be called. */
function forbidFetch() {
  return stubFetch(() => {
    throw new Error('a network request was attempted during a test that forbids it');
  });
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const TEXTBEE_ENV = {
  VIGILGRACE_SMS_PROVIDER: 'textbee',
  TEXTBEE_API_KEY: 'tb-key-very-secret',
  TEXTBEE_DEVICE_ID: 'device-abc123',
  TEXTBEE_BASE_URL: 'https://api.textbee.dev',
};

const TO = '+919000000000';

describe('provider selection', () => {
  it('defaults to no provider at all, and never auto-detects TextBee', () => {
    assert.equal(resolveMode({}), 'unknown');
    assert.equal(
      resolveMode({ TEXTBEE_API_KEY: 'k', TEXTBEE_DEVICE_ID: 'd' }),
      'unknown',
      'credentials alone must not start a real gateway',
    );
  });

  it('keeps mock opt-in and dev-only', () => {
    assert.equal(resolveMode({ VIGILGRACE_SMS_PROVIDER: 'mock' }), 'unknown');
    assert.equal(
      resolveMode({ VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' }),
      'mock',
    );
  });

  it('resolves textbee only with both halves of the configuration', () => {
    assert.equal(resolveMode(TEXTBEE_ENV), 'textbee');
    assert.equal(
      resolveMode({ VIGILGRACE_SMS_PROVIDER: 'textbee', TEXTBEE_API_KEY: 'k' }),
      'unknown',
    );
    assert.equal(textbeeReady({ TEXTBEE_API_KEY: 'k', TEXTBEE_DEVICE_ID: 'd' }), true);
    const problem = providerConfigProblem({ VIGILGRACE_SMS_PROVIDER: 'textbee' });
    assert.match(problem, /TEXTBEE_API_KEY/);
    assert.match(problem, /TEXTBEE_DEVICE_ID/);
  });

  it('fails closed on an unknown provider name instead of falling back', () => {
    // A typo plus perfectly good Twilio credentials must not become Twilio.
    const env = {
      VIGILGRACE_SMS_PROVIDER: 'textbe',
      TWILIO_ACCOUNT_SID: 'AC123',
      TWILIO_AUTH_TOKEN: 'token',
      TWILIO_FROM: '+15550000000',
    };
    assert.equal(unknownProviderName(env), 'textbe');
    assert.equal(resolveMode(env), 'unknown');
    assert.match(providerConfigProblem(env), /not a provider/);
    // Unset is not a typo: it is a supported "no SMS" configuration.
    assert.equal(unknownProviderName({}), null);
    assert.equal(providerConfigProblem({}), null);
  });

  it('refuses to dispatch anything in an unknown mode, without touching the network', () => {
    forbidFetch();
    return dispatchAlertMessage({ VIGILGRACE_SMS_PROVIDER: 'nope' }, { to: TO, text: 'x' }).then(
      (verdict) => {
        assert.equal(verdict.delivery, 'unknown');
        assert.equal(verdict.state, 'failed');
        assert.equal(calls.length, 0);
      },
    );
  });
});

describe('mock provider', () => {
  it('sends nothing and says so', async () => {
    forbidFetch();
    const env = { VIGILGRACE_SMS_PROVIDER: 'mock', VIGILGRACE_ALLOW_MOCK: '1' };
    const alert = await dispatchAlertMessage(env, { to: TO, text: 'hello' });
    assert.equal(alert.state, 'simulated');
    assert.match(alert.detail, /no SMS/i);
    const code = await dispatchVerificationCode(env, { to: TO, code: '123456', contact: { id: 'c1' } });
    assert.deepEqual(code, { delivery: 'mock', devCode: '123456' });
    assert.equal(calls.length, 0);
  });
});

describe('textbee: documented send contract', () => {
  it('posts to the documented endpoint with the documented header and body', async () => {
    stubFetch(() => jsonResponse(200, { data: { success: true, smsBatchId: 'batch_1', recipientCount: 1 } }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, {
      to: TO,
      text: alertMessage({ userName: 'Asha', trigger: 'manual', location: null }),
    });

    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.url, 'https://api.textbee.dev/api/v1/gateway/send-sms');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers['x-api-key'], 'tb-key-very-secret');
    assert.equal(call.init.headers['Content-Type'], 'application/json');
    const body = JSON.parse(call.init.body);
    assert.deepEqual(body.recipients, [TO], 'recipients is the documented array field');
    assert.equal(body.deviceId, 'device-abc123');
    assert.equal('recipient' in body, false);
    assert.match(body.message, /^VigilGrace SOS: Asha triggered an emergency alert \(manual\)\./);
    assert.match(body.message, /Location: not available\./);

    assert.equal(verdict.delivery, 'textbee');
    assert.equal(verdict.state, 'sent');
    assert.match(verdict.detail, /not confirmed/i, 'acceptance is not delivery');
    assert.match(verdict.detail, /batch_1/);
    assert.ok(!verdict.detail.includes(TO), 'the number never appears in a stored detail');
  });

  it('honours a self-hosted base URL and its own timeout budget', async () => {
    stubFetch(() => jsonResponse(200, { data: { success: true, smsBatchId: 'b' } }));
    await dispatchAlertMessage(
      { ...TEXTBEE_ENV, TEXTBEE_BASE_URL: 'https://sms.example.test/', TEXTBEE_TIMEOUT_MS: '2500' },
      { to: TO, text: 'x' },
    );
    assert.equal(calls[0].url, 'https://sms.example.test/api/v1/gateway/send-sms');
  });

  it('serialises sends so the gateway is never hit in parallel', async () => {
    stubFetch(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return jsonResponse(200, { data: { success: true, smsBatchId: 'b' } });
    });
    const verdicts = await Promise.all([
      dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'one' }),
      dispatchAlertMessage(TEXTBEE_ENV, { to: '+919000000001', text: 'two' }),
      dispatchAlertMessage(TEXTBEE_ENV, { to: '+919000000002', text: 'three' }),
    ]);
    assert.equal(verdicts.every((v) => v.state === 'sent'), true);
    assert.equal(calls.length, 3);
    assert.equal(maxInFlight, 1, 'one TextBee request at a time respects the device pacing');
  });
});

describe('textbee: failures are classified, never guessed', () => {
  it('refuses to call the gateway for a non-E.164 recipient', async () => {
    forbidFetch();
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: '9876543210', text: 'x' });
    assert.equal(verdict.state, 'failed');
    assert.match(verdict.detail, /E\.164/);
    assert.equal(calls.length, 0);
  });

  it('reports a rejected API key as a permanent failure, without leaking it', async () => {
    stubFetch(() => jsonResponse(401, { message: 'invalid api key tb-key-very-secret' }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'failed');
    assert.equal(verdict.permanent, true);
    assert.match(verdict.detail, /API key/);
    assert.ok(!verdict.detail.includes('tb-key-very-secret'));
  });

  it('maps a missing/disabled device (400) to an actionable permanent failure', async () => {
    stubFetch(() => jsonResponse(400, { message: 'no enabled device found' }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.permanent, true);
    assert.match(verdict.detail, /HTTP 400/);
    assert.match(verdict.detail, /enabled and online/);
  });

  it('maps an unknown device id (404) to a permanent failure', async () => {
    stubFetch(() => jsonResponse(404, { message: 'device not found' }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.permanent, true);
    assert.match(verdict.detail, /TEXTBEE_DEVICE_ID/);
  });

  it('treats a plan-limit refusal (429) as retryable and says nothing was queued', async () => {
    stubFetch(() => jsonResponse(429, { message: 'daily limit reached' }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'failed');
    assert.notEqual(verdict.permanent, true);
    assert.match(verdict.detail, /plan limit/);
    assert.match(verdict.detail, /Nothing was queued/);
  });

  it('treats a server error (500) as retryable, not as success', async () => {
    stubFetch(() => jsonResponse(500, { message: 'boom' }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'failed');
    assert.notEqual(verdict.permanent, true);
    assert.match(verdict.detail, /HTTP 500/);
  });

  it('reports a timeout as outcome_unknown and never as failed', async () => {
    stubFetch(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'outcome_unknown');
    assert.match(verdict.detail, /NOT retried automatically/);
    assert.ok(!/failed/i.test(verdict.detail));
  });

  it('treats an unreachable gateway as a retryable failure (nothing reached it)', async () => {
    stubFetch(() => {
      throw new TypeError('fetch failed');
    });
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'failed');
    assert.notEqual(verdict.permanent, true);
    assert.match(verdict.detail, /could not be reached/);
  });

  it('does not read an opaque 200 as acceptance', async () => {
    stubFetch(() => jsonResponse(200, '<html>gateway</html>'));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'outcome_unknown');
    assert.match(verdict.detail, /did not confirm/);
  });

  it('reads an explicit success:false as a permanent refusal', async () => {
    stubFetch(() => jsonResponse(200, { data: { success: false, message: 'sim not ready' } }));
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.equal(verdict.state, 'failed');
    assert.equal(verdict.permanent, true);
    assert.match(verdict.detail, /sim not ready/);
  });
});

describe('textbee: redaction', () => {
  it('masks a phone number echoed back by the provider', async () => {
    stubFetch(() =>
      jsonResponse(400, { message: `cannot deliver to ${TO} right now` }),
    );
    const verdict = await dispatchAlertMessage(TEXTBEE_ENV, { to: TO, text: 'x' });
    assert.ok(!verdict.detail.includes('9000000000'), 'the full number is not stored');
    assert.match(verdict.detail, /••••/);
  });

  it('redacts long digit runs but leaves short numbers alone', () => {
    assert.equal(redactNumbers('HTTP 429 from +919876543210'), 'HTTP 429 from +••••10');
    assert.equal(redactNumbers('attempt 3 of 4'), 'attempt 3 of 4');
  });
});

describe('textbee: verification codes', () => {
  it('sends the code through the gateway and reports acceptance only', async () => {
    stubFetch(() => jsonResponse(200, { data: { success: true, smsBatchId: 'b' } }));
    const result = await dispatchVerificationCode(TEXTBEE_ENV, {
      to: TO,
      code: '246810',
      contact: { id: 'c1' },
    });
    assert.deepEqual(result, { delivery: 'textbee' });
    assert.match(JSON.parse(calls[0].init.body).message, /246810/);
    assert.equal(JSON.parse(calls[0].init.body).message.includes('SOS'), false);
  });

  it('turns an ambiguous timeout into an actionable error with no dev code', async () => {
    stubFetch(() => {
      throw new DOMException('timeout', 'TimeoutError');
    });
    await assert.rejects(
      () => dispatchVerificationCode(TEXTBEE_ENV, { to: TO, code: '246810', contact: { id: 'c1' } }),
      (err) => {
        assert.ok(err instanceof ProviderError);
        assert.equal(err.status, 504);
        assert.match(err.message, /Request a new code/);
        assert.ok(!err.message.includes('246810'), 'the code is never echoed in an error');
        return true;
      },
    );
  });

  it('marks a 429 as retryable so the caller can offer a resend', async () => {
    stubFetch(() => jsonResponse(429, { message: 'monthly limit reached' }));
    await assert.rejects(
      () => dispatchVerificationCode(TEXTBEE_ENV, { to: TO, code: '246810', contact: { id: 'c1' } }),
      (err) => {
        assert.equal(err.retryable, true);
        assert.equal(err.status, 503);
        return true;
      },
    );
  });
});
