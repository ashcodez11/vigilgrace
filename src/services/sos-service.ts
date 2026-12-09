/**
 * SOS dispatch orchestration.
 *
 * 1. Acquire the freshest possible location (permission-aware, time-boxed,
 *    non-fatal — see src/services/location.ts).
 * 2. Build the alert payload (id, user, trigger, location, timestamp).
 * 3. Seal it: AES-256-GCM(payload) with an HKDF key derived from an ML-KEM-768
 *    encapsulation to the server's public key, then ML-DSA-65-sign the envelope.
 * 4. POST the envelope; the alertId is fixed for the whole run so retries are
 *    de-duplicated server-side.
 *
 * "Delivered" is NEVER assumed here — the backend returns per-contact delivery
 * results and the UI must reflect exactly those (including 'simulated' in mock
 * mode).
 *
 * KEY-ROTATION RECOVERY
 * The server publishes the id of the KEM key clients should seal to, and keeps
 * retired ids decryptable for a week, so a rotation is normally invisible. When
 * this install has a cache older than that (or the server was rebuilt), intake
 * answers `unknown-key-version`. That is not a dead end: the fix is to refetch
 * the published key and re-seal the SAME alertId once. Reusing the id means a
 * rotation can never produce a second emergency for one panic.
 */

import { fromBase64 } from '@/core/crypto/bytes';
import { recordIncidentEvents } from './incident-log';
import { keyIdForKemPublicKey, sealAlertEnvelope, type SealedEnvelope } from '@/core/crypto/envelope';
import { buildEvidenceRecord, locationSnapshotEvidence } from '@/core/evidence/integrity';
import type { DispatchOutcome } from '@/core/sos/sos-machine';
import type {
    EmergencyAlertPayload,
    EvidenceMetadata,
    SosTriggerSource,
} from '@/core/types';
import { getApiBaseUrl } from './api';
import {
    ApiError,
    fetchServerCrypto,
    submitAlertEnvelope,
    type ServerCryptoInfo,
} from './backend';
import { cacheServerKeys, getCachedServerKeys, loadOrCreateIdentity } from './identity-keys';
import { getCurrentFix } from './location';
import { cryptoRandom, uuid } from './random';
import { loadSession } from './session';

const SERVER_KEYS_TTL_MS = 24 * 60 * 60 * 1000;

/** Server answers that mean "your cached server key is not usable". */
const STALE_SERVER_KEY_CODES = new Set(['unknown-key-version', 'unsupported-key-version']);

export function generateAlertId(): string {
  return uuid();
}

export async function resolveServerCrypto(force = false): Promise<ServerCryptoInfo> {
  const baseUrl = await getApiBaseUrl();
  if (!force) {
    // Only reuse keys that were fetched from the backend we are about to talk
    // to: envelopes sealed to another server's KEM key cannot be opened there.
    const cached = await getCachedServerKeys(baseUrl);
    if (cached && Date.now() - Date.parse(cached.fetchedAt) < SERVER_KEYS_TTL_MS) {
      return {
        kemPublicKeyB64: cached.kemPublicKeyB64,
        sigPublicKeyB64: cached.sigPublicKeyB64,
        algorithms: { kem: 'ml-kem-768', signature: 'ml-dsa-65', aead: 'aes-256-gcm', hash: 'sha-256' },
        // An install whose cache predates v2 has no stored id: derive it from
        // the key it did store, so the envelope still names the right version.
        keyId: cached.keyId ?? keyIdForKemPublicKey(fromBase64(cached.kemPublicKeyB64)),
      };
    }
  }
  const info = await fetchServerCrypto();
  await cacheServerKeys(
    {
      kemPublicKeyB64: info.kemPublicKeyB64,
      sigPublicKeyB64: info.sigPublicKeyB64,
      fetchedAt: new Date().toISOString(),
      keyId: info.keyId,
      keyEpoch: info.keyEpoch,
    },
    baseUrl,
  );
  // A pre-v2 server does not publish an id; derive it so the v2 wire format is
  // always complete (a missing kid would be refused as malformed).
  return {
    ...info,
    keyId: info.keyId ?? keyIdForKemPublicKey(fromBase64(info.kemPublicKeyB64)),
  };
}

/**
 * A sealing failure happens entirely on this device: the payload could not be
 * encrypted and signed. It is therefore permanent for this run — retrying the
 * identical local code path cannot succeed — so it must be reported once, as a
 * rejection, instead of being retried as if the network were flaky.
 *
 * This is the shape the "crypto.getRandomValues() must be defined" defect took:
 * sealing threw, the error was classified as `unavailable`, and the ladder
 * re-attempted six times with the same result before showing a message that
 * looked like a transport problem.
 */
function sealFailureOutcome(err: unknown): DispatchOutcome {
  const detail = err instanceof Error ? err.message : String(err);
  const randomnessUnavailable = /getRandomValues|must be defined|random/i.test(detail);
  return {
    kind: 'rejected',
    error: randomnessUnavailable
      ? `This device could not obtain secure randomness, so the alert was not sealed (${detail}). ` +
        'Restart VigilGrace; if this persists the install is faulty.'
      : `This device could not seal the alert (${detail}).`,
  };
}

export interface DispatchSosOptions {
  alertId: string;
  source: SosTriggerSource;
  signals?: Record<string, number>;
  /** Evidence records to embed in the encrypted payload (metadata only). */
  evidence?: EvidenceMetadata[];
  message?: string;
}

export async function dispatchSos(options: DispatchSosOptions): Promise<DispatchOutcome> {
  const session = await loadSession();
  if (!session) {
    return { kind: 'rejected', error: 'Not signed in' };
  }

  try {
    const [identity, serverCrypto, location] = await Promise.all([
      loadOrCreateIdentity(),
      resolveServerCrypto(),
      // Ask for location permission here if it has never been granted: without
      // it the alert would carry no coordinates and the user would have no way
      // to fix that mid-emergency. Failure is non-fatal and time-boxed — the
      // alert still sends, with or without coordinates.
      getCurrentFix({ requestPermission: true }),
    ]);

    // Location availability is part of the incident timeline, including the
    // negative case: "no fix was obtained" is the fact an investigation needs.
    void recordIncidentEvents([
      location
        ? {
            id: uuid(),
            alertId: options.alertId,
            type: 'location.captured',
            at: new Date(location.timestamp).toISOString(),
            meta: {
              accuracyMeters: location.accuracyMeters ?? null,
              ageMs: Math.max(0, Date.now() - location.timestamp),
            },
          }
        : {
            id: uuid(),
            alertId: options.alertId,
            type: 'location.unavailable',
            at: new Date().toISOString(),
          },
    ]);

    const evidence: EvidenceMetadata[] = [...(options.evidence ?? [])];
    if (location) {
      evidence.push(
        locationSnapshotEvidence(location, uuid, new Date(location.timestamp).toISOString()),
      );
    }

    const payload: EmergencyAlertPayload = {
      alertId: options.alertId,
      userId: session.user.id,
      createdAt: new Date().toISOString(),
      trigger: options.source,
      location,
      message: options.message ?? 'SOS triggered — immediate assistance requested.',
      signals: options.signals,
      evidence: evidence.length > 0 ? evidence : undefined,
    };

    const sealFor = (kemPublicKeyB64: string, kid?: string): SealedEnvelope =>
      sealAlertEnvelope({
        payload,
        serverKemPublicKey: fromBase64(kemPublicKeyB64),
        signer: identity.dsa,
        random: cryptoRandom,
        serverKeyId: kid,
      });

    let envelope: SealedEnvelope;
    try {
      envelope = sealFor(serverCrypto.kemPublicKeyB64, serverCrypto.keyId);
    } catch (err) {
      return sealFailureOutcome(err);
    }
    let response;
    try {
      response = await submitAlertEnvelope(session.token, envelope);
    } catch (err) {
      if (err instanceof ApiError && STALE_SERVER_KEY_CODES.has(err.code ?? '')) {
        // Refresh once and re-seal the same alert. If this second attempt also
        // fails, the error propagates and the SOS machine retries normally.
        const fresh = await resolveServerCrypto(true);
        try {
          envelope = sealFor(fresh.kemPublicKeyB64, fresh.keyId);
        } catch (sealErr) {
          return sealFailureOutcome(sealErr);
        }
        response = await submitAlertEnvelope(session.token, envelope);
      } else {
        throw err;
      }
    }
    return { kind: 'accepted', report: response.report };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status >= 400 && err.status < 500) {
        return { kind: 'rejected', error: err.message };
      }
      return { kind: 'unavailable', error: err.message };
    }
    // fetch()/network failures
    return {
      kind: 'unavailable',
      error: (err as Error).message || 'Network unavailable',
    };
  }
}

export function audioContentTypeForUri(localUri: string): string {
  const ext = localUri.split('?')[0]?.split('.').pop()?.toLowerCase();
  if (ext === '3gp') return 'audio/3gpp';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'caf') return 'audio/x-caf';
  if (ext === 'aac') return 'audio/aac';
  // RecordingPresets produce MPEG-4 containers on both iOS and Android.
  return 'audio/mp4';
}

/** Build evidence metadata for a consented audio clip from its raw bytes. */
export function audioEvidenceRecord(
  localUri: string,
  bytes: Uint8Array,
  sizeBytes = bytes.length,
): EvidenceMetadata {
  return buildEvidenceRecord({
    id: uuid(),
    kind: 'audio',
    createdAt: new Date().toISOString(),
    sha256: '',
    localUri,
    uploaded: false,
    // Describe the container the recorder actually produced instead of
    // hardcoding one extension's MIME type for every platform.
    contentType: audioContentTypeForUri(localUri),
    sizeBytes,
    contentForHash: bytes,
  });
}
