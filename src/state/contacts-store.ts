/**
 * Emergency contacts store — server-backed CRUD + verification flow.
 */

import { create } from 'zustand';

import type { ContactSeed, EmergencyContact } from '@/core/types';
import {
  createContact,
  deleteContact,
  listContacts,
  reorderContacts,
  requestContactVerification,
  updateContact,
  verifyContact,
  type SendVerifyResponse,
} from '@/services/backend';
import { ApiError } from '@/services/api';
import { getSecureItem, setSecureItem } from '@/services/secure-store';

/**
 * Last successfully-loaded contact list.
 *
 * Contacts are the one thing the user needs while the backend is unreachable:
 * they have to know who will (and will not) be alerted. Losing the list to a
 * dropped Wi-Fi link made the screen look like the contacts had been deleted, so
 * the last server answer is cached and shown explicitly as an offline copy.
 */
const CONTACTS_CACHE_KEY = 'contactsCache';

async function readCachedContacts(): Promise<EmergencyContact[]> {
  try {
    const raw = await getSecureItem(CONTACTS_CACHE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as EmergencyContact[]) : [];
  } catch {
    return [];
  }
}

async function writeCachedContacts(contacts: EmergencyContact[]): Promise<void> {
  try {
    await setSecureItem(CONTACTS_CACHE_KEY, JSON.stringify(contacts));
  } catch {
    // A cache miss must never make a successful request look like a failure.
  }
}

/**
 * Delivery modes that mean the backend really handed a code to a provider.
 * Anything else (notably `unknown`) means nothing was sent, so the UI must not
 * ask for a code that does not exist.
 */
const DISPATCHED_DELIVERIES = ['mock', 'twilio', 'webhook'] as const;

export function isDispatchedDelivery(delivery: string): boolean {
  return (DISPATCHED_DELIVERIES as readonly string[]).includes(delivery);
}

interface ContactsState {
  contacts: EmergencyContact[];
  loading: boolean;
  error: string | null;
  /** True when `contacts` came from the device cache, not the backend. */
  stale: boolean;
  pendingVerify: { contactId: string; delivery: string; devCode?: string } | null;

  refresh: (token: string) => Promise<void>;
  seedFromConfig: (token: string, seeds: ContactSeed[]) => Promise<void>;
  add: (token: string, input: { name: string; phone: string; relation?: string }) => Promise<void>;
  edit: (
    token: string,
    id: string,
    input: { name?: string; phone?: string; relation?: string },
  ) => Promise<void>;
  remove: (token: string, id: string) => Promise<void>;
  /** Move a contact one place up (-1) or down (+1) in the escalation order. */
  move: (token: string, id: string, direction: -1 | 1) => Promise<void>;
  sendVerification: (token: string, id: string) => Promise<SendVerifyResponse | null>;
  confirmVerification: (token: string, id: string, code: string) => Promise<boolean>;
  clearPendingVerify: () => void;
  reset: () => void;
}

export const useContactsStore = create<ContactsState>((set, get) => ({
  contacts: [],
  loading: false,
  error: null,
  stale: false,
  pendingVerify: null,

  refresh: async (token) => {
    set({ loading: true, error: null });
    try {
      const { contacts } = await listContacts(token);
      set({ contacts, loading: false, stale: false });
      void writeCachedContacts(contacts);
    } catch (err) {
      const cached = await readCachedContacts();
      set({
        loading: false,
        error: (err as Error).message,
        // Keep the newest information available, but label it honestly.
        contacts: cached.length > 0 ? cached : get().contacts,
        stale: cached.length > 0,
      });
    }
  },

  seedFromConfig: async (token, seeds) => {
    // Only seed when the account has no contacts yet (idempotent on re-login).
    try {
      const { contacts: existing } = await listContacts(token);
      if (existing.length > 0) {
        set({ contacts: existing });
        return;
      }
    } catch {
      // fall through and attempt seeding
    }
    const created: EmergencyContact[] = [];
    for (const seed of seeds) {
      try {
        const { contact } = await createContact(token, seed);
        created.push(contact);
      } catch {
        // skip invalid/duplicate seeds — user can add manually
      }
    }
    set({ contacts: created });
  },

  add: async (token, input) => {
    set({ error: null });
    try {
      const { contact } = await createContact(token, input);
      // New contacts are appended with the last priority; keep the list ordered.
      set({
        contacts: [...get().contacts, contact].sort(
          (a, b) => (a.priority ?? 99) - (b.priority ?? 99),
        ),
      });
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  edit: async (token, id, input) => {
    set({ error: null });
    try {
      const { contact } = await updateContact(token, id, input);
      set({ contacts: get().contacts.map((c) => (c.id === id ? contact : c)) });
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  remove: async (token, id) => {
    set({ error: null });
    try {
      await deleteContact(token, id);
      // The server renumbers after a delete; mirror that locally so the UI and
      // the next escalation agree without a refetch.
      const remaining = get().contacts.filter((c) => c.id !== id);
      set({ contacts: remaining.map((c, index) => ({ ...c, priority: index + 1 })) });
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  move: async (token, id, direction) => {
    const current = get().contacts;
    const sorted = current
      .map((contact, index) => ({ contact, index }))
      .sort(
        (a, b) =>
          (a.contact.priority ?? a.index + 1) - (b.contact.priority ?? b.index + 1) ||
          a.index - b.index,
      )
      .map((entry) => entry.contact);

    const from = sorted.findIndex((c) => c.id === id);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= sorted.length) return;

    const next = [...sorted];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);

    // Optimistic: the new order is what the user just asked for. A failure rolls
    // it back, so the list never shows an order the server did not accept.
    const previous = current;
    set({
      contacts: next.map((c, index) => ({ ...c, priority: index + 1 })),
      error: null,
    });
    try {
      const { contacts } = await reorderContacts(
        token,
        next.map((c) => c.id),
      );
      set({ contacts });
      void writeCachedContacts(contacts);
    } catch (err) {
      set({ contacts: previous, error: (err as Error).message });
    }
  },

  sendVerification: async (token, id) => {
    set({ error: null });
    try {
      const response = await requestContactVerification(token, id);

      // Guard: never enter the code-entry state — and never mark the contact as
      // "verification requested" — unless a provider actually accepted a code.
      if (!isDispatchedDelivery(response.delivery)) {
        set({
          pendingVerify: null,
          error:
            `The backend did not send a verification code (delivery: ${response.delivery}), ` +
            'so nothing was sent. Configure an SMS provider on the server, then request a new code.',
        });
        return null;
      }

      set({
        pendingVerify: {
          contactId: id,
          delivery: response.delivery,
          devCode: response.devCode,
        },
        contacts: get().contacts.map((c) =>
          c.id === id ? { ...c, verifyRequestedAt: new Date().toISOString() } : c,
        ),
      });
      return response;
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        set({ error: 'Verification requested too recently — try again later' });
        return null;
      }
      // ApiError carries the server's own reason (e.g. "No SMS provider is
      // configured…"); BackendUnreachableError explains the transport failure.
      set({ error: (err as Error).message });
      return null;
    }
  },

  confirmVerification: async (token, id, code) => {
    set({ error: null });
    try {
      const { contact } = await verifyContact(token, id, code.trim());
      set({
        contacts: get().contacts.map((c) => (c.id === id ? contact : c)),
        pendingVerify: null,
      });
      return true;
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    }
  },

  clearPendingVerify: () => set({ pendingVerify: null }),
  reset: () => set({ contacts: [], loading: false, error: null, stale: false, pendingVerify: null }),
}));
