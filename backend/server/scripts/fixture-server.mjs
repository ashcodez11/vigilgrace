/**
 * Deterministic backend for UI verification of the Safe Routes screen.
 *
 * It runs the REAL app (routes, auth, ranking, safety scoring) with only the
 * Geoapify + Overpass HTTP calls stubbed, so the app talks to the same API
 * contract it will see in production — no fixtures are written into any
 * production data path and no real places are invented in the app.
 *
 *   node scripts/fixture-server.mjs [port]            # three ranked routes
 *   node scripts/fixture-server.mjs [port] --overpass-down
 *                                                    # provider timeout / honest degradation
 *   node scripts/fixture-server.mjs [port] --empty-places
 *                                                    # mapped area with zero places
 *   node scripts/fixture-server.mjs [port] --delay-ms 2500
 *                                                    # slow provider, for in-flight UI checks
 *
 * The returned routes are FIXTURE GEOMETRIES near Bengaluru. They prove the
 * rendering and ranking path only; they say nothing about any real street.
 */

import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { buildApp } from '../src/app.js';
import { createStore } from '../src/util/store.js';
import { createRankingFetchStub } from '../test/helpers/route-ranking-fixture.js';

const args = process.argv.slice(2);
const portArg = args.find((arg) => /^\d+$/.test(arg));
const port = Number(portArg ?? 4101);
const overpassDown = args.includes('--overpass-down');
const emptyPlaces = args.includes('--empty-places');
const delayIndex = args.indexOf('--delay-ms');
const delayMs = delayIndex >= 0 ? Number(args[delayIndex + 1]) || 0 : 0;

const env = {
  GEOAPIFY_API_KEY: 'fixture-key',
  VIGILGRACE_SMS_PROVIDER: 'mock',
  VIGILGRACE_ALLOW_MOCK: '1',
  VIGILGRACE_RATE_LIMIT_DISABLED: '1',
  GEO_CLOSING_SOON_MINUTES: '30',
};

const stub = createRankingFetchStub({ ...(overpassDown ? { overpassError: 'timeout' } : {}), emptyPlaces });
// A deliberately slow provider: only a UI check needs this, and it must never be
// the default (the honest timeout path is `--overpass-down`).
const fetchImpl = delayMs
  ? async (url, init) => {
      await delay(delayMs);
      return stub.fetchImpl(url, init);
    }
  : stub.fetchImpl;
const store = createStore({ file: null });
const app = buildApp({ env, fetchImpl, store });
const server = createServer(app);

server.listen(port, '127.0.0.1', () => {
  console.log(
    `Fixture backend on http://127.0.0.1:${port} (${
      overpassDown ? 'Overpass timing out' : emptyPlaces ? 'Overpass returning zero places' : 'Overpass stubbed'
    }${delayMs ? `, ${delayMs} ms provider delay` : ''})`,
  );
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
