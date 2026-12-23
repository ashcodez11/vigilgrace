/**
 * Session persistence: auth token + profile in SecureStore.
 */

import type { UserProfile } from '@/core/types';
import { deleteSecureItem, getSecureItem, setSecureItem } from './secure-store';

const TOKEN_KEY = 'auth_token';
const USER_KEY = 'auth_user';

export async function saveSession(token: string, user: UserProfile): Promise<void> {
  await setSecureItem(TOKEN_KEY, token);
  await setSecureItem(USER_KEY, JSON.stringify(user));
}

export async function loadSession(): Promise<{ token: string; user: UserProfile } | null> {
  const token = await getSecureItem(TOKEN_KEY);
  const userRaw = await getSecureItem(USER_KEY);
  if (!token || !userRaw) return null;
  try {
    return { token, user: JSON.parse(userRaw) as UserProfile };
  } catch {
    return null;
  }
}

/**
 * Bearer token for a service call, or null when this device is signed out.
 *
 * Services (map search, routing, place discovery) used to call the backend with
 * no Authorization header at all, so every request from a signed-in user was
 * answered `401 Sign in to use map search and routing` — the app then showed
 * "sign in" to someone who already was. Reading the token from the same
 * SecureStore record the auth store writes means there is exactly one source of
 * truth, and a restored session needs no extra wiring at startup.
 */
export async function getSessionToken(): Promise<string | null> {
  return (await loadSession())?.token ?? null;
}

export async function clearSession(): Promise<void> {
  await deleteSecureItem(TOKEN_KEY);
  await deleteSecureItem(USER_KEY);
}
