#!/usr/bin/env node
/**
 * Live TextBee check — sends exactly ONE SMS to ONE number you name.
 *
 * This is the only way to prove the gateway works: unit tests use a fake
 * gateway, and a configured Android app is evidence of configuration, not of
 * delivery. It is never part of the test suite and never runs automatically.
 *
 *   cd backend/server
 *   TEXTBEE_LIVE_TEST=1 TEXTBEE_LIVE_TEST_NUMBER=+91XXXXXXXXXX \
 *     node scripts/textbee-live-test.mjs
 *
 * Requires:
 *   TEXTBEE_LIVE_TEST=1            explicit opt-in, no default
 *   TEXTBEE_LIVE_TEST_NUMBER=+E.164 the one number that consents to receive it
 *   TEXTBEE_API_KEY / TEXTBEE_DEVICE_ID in backend/server/.env (or the env)
 *
 * It sends a message that says TEST and never contains SOS wording, coordinates
 * or a person's name. The API key and the recipient are never printed.
 *
 * Exit codes: 0 accepted by the gateway, 1 failed, 2 not opted in/not configured.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  dispatchAlertMessage,
  providerConfigProblem,
  textbeeReady,
} from '../src/delivery/providers.js';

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

function say(line = '') {
  process.stdout.write(`${line}\n`);
}

function mask(number) {
  return `${number.slice(0, 3)}••••${number.slice(-2)}`;
}

const TEST_MESSAGE =
  'VigilGrace TEST MESSAGE — the operator is checking the TextBee gateway. ' +
  'This is NOT an emergency and needs no action. (One message, not a real alert.)';

async function main() {
  loadEnvFile();

  if (String(process.env.TEXTBEE_LIVE_TEST || '') !== '1') {
    say('NOT RUN — sending a real SMS requires an explicit opt-in.');
    say('');
    say('  TEXTBEE_LIVE_TEST=1 TEXTBEE_LIVE_TEST_NUMBER=+<your number> \\');
    say('    node scripts/textbee-live-test.mjs');
    say('');
    say('Nothing was sent.');
    return 2;
  }

  const to = String(process.env.TEXTBEE_LIVE_TEST_NUMBER || '').trim();
  if (!/^\+[1-9]\d{6,14}$/.test(to)) {
    say('NOT RUN — TEXTBEE_LIVE_TEST_NUMBER must be an E.164 number you control (+countrycode...).');
    return 2;
  }

  // The live script tests the gateway, so it names the provider explicitly
  // instead of depending on whatever .env currently selects.
  const env = { ...process.env, VIGILGRACE_SMS_PROVIDER: 'textbee' };
  if (!textbeeReady(env)) {
    say(`NOT RUN — ${providerConfigProblem(env) ?? 'TextBee is not configured.'}`);
    say('');
    say('Set TEXTBEE_API_KEY and TEXTBEE_DEVICE_ID in backend/server/.env (never paste them here).');
    return 2;
  }

  say(`Sending ONE test SMS to ${mask(to)} via TextBee…`);
  const verdict = await dispatchAlertMessage(env, { to, text: TEST_MESSAGE });
  say(`State: ${verdict.state}`);
  say(`Detail: ${verdict.detail}`);

  if (verdict.state === 'sent') {
    say('');
    say('The gateway ACCEPTED the message. That is not proof it reached the handset:');
    say('check the sending phone\u2019s message list for the SMS.');
    return 0;
  }
  if (verdict.state === 'outcome_unknown') {
    say('');
    say('Outcome unknown — the request may or may not have been queued. Check the phone');
    say('before retrying; TextBee has no send-side idempotency key, so a retry can duplicate.');
    return 1;
  }
  say('');
  say('FAILED — nothing was sent. Fix the detail above and run again.');
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    // Never print the key or the number, even on an unexpected crash.
    process.stderr.write(`ERROR: ${String(err?.message ?? err).slice(0, 200)}\n`);
    process.exit(1);
  });
