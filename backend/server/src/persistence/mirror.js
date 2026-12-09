/**
 * Mirror provider factory.
 *
 * The backend can mirror its incident records into more than one durable store.
 * Both adapters expose the SAME public shape (see `supabase.js` and
 * `pocketbase.js`), so this module is the only place that knows which provider
 * is in use. Routes call `createMirror(...)` and never import a provider
 * directly; /health and /ready call `describeMirrorConfig(...)`.
 *
 * SELECTION
 *   - `VIGILGRACE_MIRROR=supabase|pocketbase` is honoured verbatim.
 *   - Otherwise the provider is auto-selected: Supabase if it is configured,
 *     else PocketBase if it is configured, else the (unconfigured) Supabase
 *     adapter, which already reports `configured: false` without touching the
 *     network. An unconfigured mirror is a supported configuration.
 */

import { createPocketBaseMirror, isPocketBaseConfigured, pocketbaseConfig } from './pocketbase.js';
import { createSupabaseMirror, isSupabaseConfigured, supabaseConfig } from './supabase.js';

/** The providers this factory can select. */
export const MIRROR_PROVIDERS = Object.freeze(['supabase', 'pocketbase']);

/**
 * Which provider this process should use. Returns 'supabase' as the default
 * even when nothing is configured, because the Supabase adapter degrades to an
 * inert `configured: false` mirror rather than a special "none" object.
 */
export function mirrorProvider(env = process.env) {
  const forced = String(env.VIGILGRACE_MIRROR || '').trim().toLowerCase();
  if (forced === 'supabase' || forced === 'pocketbase') return forced;
  if (isSupabaseConfigured(env)) return 'supabase';
  if (isPocketBaseConfigured(env)) return 'pocketbase';
  return 'supabase';
}

/**
 * Build the mirror the environment selects. Unknown/absent `fetchImpl`,
 * `onError` and `retryDelaysMs` fall through to the adapter's own defaults, so
 * production and tests both behave as if the adapter were constructed directly.
 */
export function createMirror({ env = process.env, fetchImpl, onError, retryDelaysMs } = {}) {
  const deps = { env, fetchImpl, onError, retryDelaysMs };
  if (mirrorProvider(env) === 'pocketbase') return createPocketBaseMirror(deps);
  return createSupabaseMirror(deps);
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Configuration-only description of whichever mirror provider is selected.
 *
 * Keeps the JSON field names `/health` and `/ready` already publish
 * (`configured`, `reason`, `keyFormat`, `host`) so existing dashboards keep
 * working, and adds `provider` (`'supabase' | 'pocketbase' | null`). Never
 * includes a credential.
 */
export function describeMirrorConfig(env = process.env) {
  if (mirrorProvider(env) === 'pocketbase') {
    const config = pocketbaseConfig(env);
    if (!config) return { configured: false, reason: 'no-credential', provider: null };
    return {
      configured: true,
      provider: 'pocketbase',
      keyFormat: config.format,
      host: hostOf(config.url),
    };
  }

  const config = supabaseConfig(env);
  if (!config) return { configured: false, reason: 'no-credential', provider: null };
  return {
    configured: true,
    provider: 'supabase',
    keyFormat: config.format,
    host: hostOf(config.url),
  };
}
