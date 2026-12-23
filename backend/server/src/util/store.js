/**
 * Persistence: a single JSON document on disk (backend/server/data/db.json by
 * default). Small, dependency-free and easy to inspect/back up. Pass
 * `{ file: null }` for an in-memory store (used by tests).
 *
 * Secrets never live here in the clear beyond what the design requires: users
 * keep scrypt password hashes and token digests, verification records keep
 * salted code digests only. `serverKeys`/`keyring` hold the backend's own
 * post-quantum key material (it must be able to open sealed alert envelopes) and
 * `alerts` keeps the received envelopes, which are ciphertext, not plaintext.
 *
 * The file is written 0600 and backend/server/data/ is gitignored. Prefer
 * configuring VIGILGRACE_SERVER_KEY_SEED instead of persisting server keys.
 *
 * CONCURRENCY AND CORRUPTION — what this module does and does not guarantee
 * Because `save()` is synchronous inside one process, two requests in the same
 * server can never interleave partial writes. The hazards that remain are
 * cross-process, and they are real:
 *   1. a shared temp filename (`db.json.tmp`) let one process rename another's
 *      half-written temp file into place, so a concurrent writer could publish
 *      the other's document; the temp name now carries pid + a random suffix;
 *   2. `mode: 0o600` on `writeFileSync` is ignored when the file already exists,
 *      so a temp file left by a crash (or created with a umask-derived mode)
 *      could be published world-readable; the mode is now forced with chmod;
 *   3. two servers pointed at the same file silently overwrite each other — the
 *      last full snapshot wins and the other's writes vanish (alerts included).
 *      A lock file records the owning pid so a second writer is *detected and
 *      refused* instead of corrupting data. A stale lock (dead pid) is reclaimed
 *      after restart, which is what makes restart behaviour deterministic.
 *
 * Single-node only. Anything wanting real concurrency needs a database, which is
 * the actual argument for Supabase — see docs/architecture/PERSISTENCE_AND_SUPABASE.md.
 */

import {
    chmodSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const EMPTY = {
  users: [],
  contacts: [],
  verifications: [],
  sessions: [],
  alerts: [],
  /**
   * Client-authored incident timeline (see routes/incidents.js). Append-only and
   * idempotent on `id`, so a client retry after a timeout cannot duplicate it.
   */
  incidentEvents: [],
  serverKeys: null,
  keyring: [],
};

const LOCK_STALE_MS = 30_000;

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user.
    return err.code === 'EPERM';
  }
}

export function createStore({ file = null, env = process.env, now = () => Date.now() } = {}) {
  let db = structuredClone(EMPTY);

  if (file) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      db = { ...structuredClone(EMPTY), ...parsed };
      if (!Array.isArray(db.keyring)) db.keyring = [];
    } catch {
      // first run: start empty
    }
  }

  /**
   * Claim exclusive write access. Refuses to start a second writer over the same
   * file (which would lose one side's records) but reclaims a lock whose owner
   * is no longer running, so a crash or a `kill -9` never wedges the server.
   */
  const lockFile = file ? `${file}.lock` : null;
  const lockToken = `${process.pid}:${now()}:${Math.random().toString(36).slice(2, 10)}`;

  function acquireLock() {
    if (!lockFile) return () => {};
    const release = () => {
      try {
        if (readFileSync(lockFile, 'utf8') === lockToken) rmSync(lockFile, { force: true });
      } catch {
        // best effort — the lock content is advisory
      }
    };
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        // 'wx' fails when the file exists, so creation is atomic.
        writeFileSync(lockFile, lockToken, { mode: 0o600, flag: 'wx' });
        return release;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        let holder = '';
        let mtimeMs = now();
        try {
          holder = readFileSync(lockFile, 'utf8');
          mtimeMs = statSync(lockFile).mtimeMs;
        } catch {
          continue; // vanished between the failed claim and the read: retry
        }
        const ownerPid = Number.parseInt(String(holder).split(':')[0], 10);
        const age = now() - mtimeMs;
        if (ownerPid && !pidAlive(ownerPid)) {
          try {
            rmSync(lockFile, { force: true });
          } catch {
            /* ignore */
          }
          continue;
        }
        if (!ownerPid && age > LOCK_STALE_MS) {
          try {
            rmSync(lockFile, { force: true });
          } catch {
            /* ignore */
          }
          continue;
        }
        throw new Error(
          `Another VigilGrace server already holds ${file} (pid ${ownerPid || 'unknown'}). ` +
            'Two processes writing one data file lose records; run a single server, or move to a database.',
        );
      }
    }
    // Only reachable when the lock file keeps failing to read: refuse rather
    // than spin, because writing anyway risks a torn/replaced data file.
    throw new Error(`Could not claim the data file lock at ${lockFile}.`);
  }

  const releaseLock = acquireLock();

  const persist = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    // Unique temp name: a shared one let a concurrent process rename someone
    // else's partial write into place.
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(db, null, 2), { mode: 0o600 });
      // writeFileSync only applies `mode` when it *creates* the file.
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
      throw err;
    }
  };

  return {
    get data() {
      return db;
    },
    save: persist,
    /** Give up the write lock (process shutdown). */
    close: releaseLock,
    /** Test helper: wipe everything. */
    reset() {
      db = structuredClone(EMPTY);
      persist();
    },
  };
}
