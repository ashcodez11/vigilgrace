/**
 * VigilGrace backend entry point.
 *
 *   npm run backend:install   (no dependencies; creates the lockfile)
 *   npm run backend:start     (defaults to http://0.0.0.0:4001)
 *   npm run backend:test
 *
 * Config (env only — no secrets in source):
 *   PORT, VIGILGRACE_HOST, VIGILGRACE_DATA_FILE
 *   VIGILGRACE_SMS_PROVIDER=mock|twilio|webhook|textbee, VIGILGRACE_ALLOW_MOCK=1,
 *   TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM (or ..._MESSAGING_SERVICE_SID),
 *   VIGILGRACE_SMS_WEBHOOK_URL / VIGILGRACE_SMS_WEBHOOK_TOKEN,
 *   TEXTBEE_API_KEY / TEXTBEE_DEVICE_ID (see docs/TEXTBEE_GATEWAY.md)
 */

import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildApp } from './app.js';
import { providerConfigProblem, resolveMode, unknownProviderName } from './delivery/providers.js';
import { assessReadiness, configProvenance } from './delivery/readiness.js';
import { createStore } from './util/store.js';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataFile =
  process.env.VIGILGRACE_DATA_FILE || path.join(packageRoot, 'data', 'db.json');
/**
 * Resolve the listening port.
 *
 * `PORT=0` (or a non-numeric value) makes the OS pick an ephemeral port. That
 * is useful for tests but hostile for a dev server the phone is supposed to
 * find: the app has a fixed URL and the server binds somewhere else. Treat
 * anything outside 1..65535 as "unset" and say so, instead of quietly binding
 * a port nobody can reach.
 */
function resolvePort(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { port: 4001, ignored: null };
  const parsed = Number(text);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return { port: parsed, ignored: null };
  }
  return { port: 4001, ignored: text };
}

/*
 * A provider name the server does not implement is a configuration error, not a
 * reason to pick a different provider: silently falling back to mock would
 * answer "sent" with silence, and auto-detecting whatever credentials happen to
 * exist could route an emergency through a gateway nobody chose. Refusing to
 * start is the loud, unambiguous failure — fix the typo and restart.
 *
 * An *unset* provider is different and still supported: the server runs, SOS
 * intake and the incident mirror work, and every SMS attempt is refused with
 * HTTP 503 and an explanation.
 */
const badProvider = unknownProviderName(process.env);
if (badProvider) {
  console.error(
    `FATAL: VIGILGRACE_SMS_PROVIDER="${badProvider}" is not a provider this server implements ` +
      '(mock | twilio | webhook | textbee). Refusing to start so no emergency message is routed ' +
      'anywhere unintended.',
  );
  process.exit(1);
}
const configProblem = providerConfigProblem(process.env);

const { port, ignored } = resolvePort(process.env.PORT);
const host = process.env.VIGILGRACE_HOST || '0.0.0.0';

function lanAddresses() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
}

const store = createStore({ file: dataFile });
const app = buildApp({ store });

const server = createServer(app);

server.listen(port, host, () => {
  const mode = resolveMode(process.env);
  const bound = server.address();
  const boundPort = typeof bound === 'object' && bound ? bound.port : port;
  console.log(`VigilGrace backend listening on http://${host}:${boundPort}`);
  console.log(`Local health check: http://127.0.0.1:${boundPort}/health`);
  for (const address of lanAddresses()) {
    console.log(`LAN (phone) base URL: http://${address}:${boundPort}`);
  }
  if (ignored !== null) {
    console.log(
      `Ignoring PORT=${JSON.stringify(ignored)} (must be 1-65535); using ${boundPort} ` +
        'because the app expects a fixed port.',
    );
  }
  console.log(`Data file: ${dataFile}`);
  // Say which env file this process actually read. `node --env-file` is read
  // once at boot, so an edit made afterwards has no effect until a restart;
  // without this line the only symptom is a server that seems to ignore its
  // own configuration.
  const provenance = configProvenance();
  if (provenance.loaded) {
    console.log(
      `Config: env file ${provenance.file}` +
        `${provenance.modifiedAt ? ` (modified ${provenance.modifiedAt})` : ' (not readable)'}` +
        ' — read once at startup; restart the backend after editing it.',
    );
    if (provenance.stale) {
      console.warn(
        `[config] ${provenance.file} was modified after this process started. The values below are ` +
          'the ones loaded at boot — restart to apply the edit.',
      );
    }
  }
  if (configProblem) console.warn(`[config] ${configProblem} No SMS will be sent until this is fixed.`);
  if (mode === 'unknown') {
    console.log(
      'SMS provider: NOT CONFIGURED — verification requests are refused with HTTP 503 ' +
        'instead of pretending a code was sent.',
    );
  } else if (mode === 'mock') {
    console.log(
      'SMS provider: mock (DEV ONLY, VIGILGRACE_ALLOW_MOCK=1) — codes are returned to ' +
        'the requesting app and no SMS is sent.',
    );
  } else {
    console.log(`SMS provider: ${mode}`);
  }

  // Credential validation happens after the listener is up so a slow provider
  // cannot delay the port the phone is waiting for. A production provider is
  // checked by default; mock/unset configurations have nothing to verify.
  const verifyOnStart =
    String(process.env.VIGILGRACE_VERIFY_PROVIDER_ON_START ?? (mode === 'mock' || mode === 'unknown' ? '0' : '1')) === '1';
  if (verifyOnStart) {
    void assessReadiness({ env: process.env, live: true })
      .then((verdict) => {
        const live = verdict.sms.live;
        if (live.state === 'verified') {
          console.log(`[ready] SMS provider verified: ${live.detail}`);
        } else if (live.state === 'invalid') {
          // Wrong credentials are not transient: refuse to stay up pretending
          // the emergency path works.
          console.error(`FATAL: ${live.detail}`);
          server.close(() => process.exit(1));
          setTimeout(() => process.exit(1), 2_000).unref?.();
        } else {
          console.warn(`[ready] SMS provider not verified: ${live.detail}`);
          console.warn('[ready] The server keeps running; GET /ready reports the same verdict.');
        }
        if (provenance.stale) {
          console.warn(`[config] ${provenance.detail} Restart the backend to apply the edit.`);
        }
      })
      .catch((err) => console.warn(`[ready] readiness probe failed: ${err?.message || err}`));
  }
});
