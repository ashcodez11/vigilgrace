/**
 * Domain types shared across the VigilGrace app.
 * This module is pure TypeScript with no React Native imports so it can be
 * unit-tested in Node (vitest) and reused by tooling.
 */

export type SosTriggerSource = 'manual' | 'shake' | 'voice' | 'test';

export type SosStatus =
  | 'idle'
  | 'countdown'
  | 'sending'
  | 'retrying'
  | 'delivered'
  | 'failed'
  | 'cancelled';

export type DeliveryChannel = 'sms' | 'call' | 'push' | 'webhook';

export type DeliveryState =
  | 'pending'
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'simulated'
  /**
   * The provider never answered (timeout) or answered ambiguously. The message
   * may or may not have gone out, so this is NOT `failed` and the app must not
   * retry it automatically — a duplicate emergency SMS is worse than an
   * unconfirmed one. Settle it with the provider's own record (the phone's sent
   * folder, or /delivery/status after a receipt).
   */
  | 'outcome_unknown';

export interface EmergencyContact {
  id: string;
  name: string;
  /** Raw phone number as entered by the user (digits / +). */
  phone: string;
  relation?: string;
  verified: boolean;
  verifyRequestedAt?: string;
  createdAt: string;
  /**
   * 1-based escalation order (1 = called first). Saved on the server so it
   * survives a restart and a sign-in on another device. Absent on contacts
   * created before ordering existed; the app then uses list order.
   */
  priority?: number;
}

export interface ContactSeed {
  name: string;
  phone: string;
  relation?: string;
}

export interface GeoLocationFix {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  altitudeMeters: number | null;
  /** Milliseconds since epoch, when the fix was taken (not when it was read). */
  timestamp: number;
  /**
   * `fresh` = read from GPS during this alert. `last-known` = the OS cached fix,
   * which may be minutes old; an alert must say so instead of presenting it as
   * the user's current position.
   */
  source?: 'fresh' | 'last-known';
}

export interface EmergencyAlertPayload {
  alertId: string;
  userId: string;
  createdAt: string;
  trigger: SosTriggerSource;
  location: GeoLocationFix | null;
  message: string;
  /** Free-form signal confidences, e.g. { shake: 0.9, voice: 0.4 }. */
  signals?: Record<string, number>;
  evidence?: EvidenceMetadata[];
}

export interface ContactDeliveryResult {
  contactId: string;
  contactName: string;
  channel: DeliveryChannel;
  state: DeliveryState;
  detail?: string;
  /**
   * Provider/carrier reference proving the provider accepted the message.
   * Its presence is what may justify `delivered`; absent it, the strongest
   * honest claim is `provider_accepted`.
   */
  providerRef?: string | null;
}

export interface AlertDeliveryReport {
  alertId: string;
  status: SosStatus;
  deliveryMode: 'mock' | 'twilio' | 'webhook' | 'unknown';
  results: ContactDeliveryResult[];
  updatedAt: string;
}

export interface EvidenceMetadata {
  id: string;
  kind: 'audio' | 'location-snapshot' | 'note';
  createdAt: string;
  /** SHA-256 digest of the evidence artifact (base64; legacy hex also accepted). */
  sha256: string;
  /** Local file URI (app-private storage) when applicable. */
  localUri?: string;
  /** True when the artifact bytes were uploaded anywhere. False = metadata only. */
  uploaded: boolean;
  contentType?: string;
  sizeBytes?: number;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  mlKemPublicKeyB64?: string;
  mlDsaPublicKeyB64?: string;
}

export type ImplementationStatus =
  | 'implemented'
  | 'prototype'
  | 'requires-dev-build'
  | 'requires-hardware'
  | 'not-implemented';

export interface FeatureStatus {
  key: string;
  title: string;
  status: ImplementationStatus;
  summary: string;
}
