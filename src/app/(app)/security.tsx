/**
 * Secure Communication & Post-Quantum Cryptography Screen.
 * Apple-inspired status for on-device ML-KEM-768 and ML-DSA-65 keys,
 * server key cache validation, and local cryptographic self-test.
 */

import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { toBase64 } from '@/core/crypto/bytes';
import { sealAlertEnvelope, verifyEnvelopeSignature } from '@/core/crypto/envelope';
import { hashBytes } from '@/core/crypto/pqc';
import type { EmergencyAlertPayload } from '@/core/types';
import { getApiBaseUrl } from '@/services/api';
import { loadOrCreateIdentity, getCachedServerKeys, type Identity } from '@/services/identity-keys';
import { cryptoRandom } from '@/services/random';
import { useAuthStore } from '@/state/auth-store';
import { AppButton, Banner, Card, LoadingView, Row, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { useTokens } from '@/ui/vigil/use-tokens';

function fingerprint(publicKey: Uint8Array): string {
  const digest = hashBytes(publicKey);
  const hex = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex}…`;
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export default function SecurityScreen() {
  const t = useTokens();
  const user = useAuthStore((s) => s.user);
  const userId = user?.id ?? 'self-test';
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [serverKeys, setServerKeys] = useState<Awaited<ReturnType<typeof getCachedServerKeys>>>(null);
  const [selfTest, setSelfTest] = useState<{ success: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      const id = await loadOrCreateIdentity();
      const baseUrl = await getApiBaseUrl();
      const keys = await getCachedServerKeys(baseUrl);
      if (!mounted) return;
      setIdentity(id);
      setServerKeys(keys);
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const runSelfTest = useCallback(async () => {
    if (!identity) return;
    haptic('tap');
    setBusy(true);
    setSelfTest(null);
    try {
      const payload: EmergencyAlertPayload = {
        alertId: `self-test-${Date.now()}`,
        userId,
        trigger: 'manual',
        createdAt: new Date().toISOString(),
        location: null,
        message: 'VigilGrace local envelope self-test',
      };
      const envelope = sealAlertEnvelope({
        payload,
        serverKemPublicKey: identity.kem.publicKey,
        signer: identity.dsa,
        random: cryptoRandom,
      });
      const signatureOk = verifyEnvelopeSignature(envelope);
      const expectedHash = toBase64(hashBytes(new TextEncoder().encode(JSON.stringify(payload))));
      if (signatureOk) {
        haptic('success');
        setSelfTest({
          success: true,
          message: `Sealed ${envelope.alertId} — ML-DSA-65 signature verified valid on this device. Envelope size ~${JSON.stringify(envelope).length} bytes.`,
        });
      } else {
        haptic('warning');
        setSelfTest({
          success: false,
          message: `Verification failed: signature invalid (expected hash ${expectedHash.slice(0, 12)}…).`,
        });
      }
    } catch (err) {
      haptic('warning');
      setSelfTest({
        success: false,
        message: `Self-test failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusy(false);
    }
  }, [identity, userId]);

  if (!identity) return <LoadingView text="Loading post-quantum cryptographic identity…" />;

  return (
    <Screen
      title="Security & Keys"
      subtitle="FIPS 203/204 Post-Quantum Cryptographic Identity"
    >
      <Banner tone="info" title="Quantum-Resistant Encryption">
        VigilGrace uses NIST FIPS 203 (ML-KEM-768) key encapsulation combined with AES-256-GCM and
        NIST FIPS 204 (ML-DSA-65) digital signatures. Your private keys are derived on-device inside
        SecureStore and never transmitted.
      </Banner>

      {/* On-Device Identity Card */}
      <Card>
        <View style={styles.cardHeaderBetween}>
          <View style={styles.cardHeaderLeft}>
            <Icon name="lock" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Device Identity Keys</Text>
          </View>
          <StatusChip
            status="verified"
            label={identity.created ? 'Generated' : 'Keystore Loaded'}
          />
        </View>

        <View style={[styles.infoBlock, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <Row label="KEM Algorithm" value="ML-KEM-768 (FIPS 203)" />
          <Row label="Signature Algorithm" value="ML-DSA-65 (FIPS 204)" />
          <Row
            label="KEM Public Fingerprint"
            value={<Text style={styles.monoText}>{fingerprint(identity.kem.publicKey)}</Text>}
          />
          <Row
            label="DSA Public Fingerprint"
            value={<Text style={styles.monoText}>{fingerprint(identity.dsa.publicKey)}</Text>}
          />
          <Row label="Registered Owner" value={user?.name ?? 'Device Default'} />
        </View>

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Private seeds reside exclusively in hardware-backed SecureStore. Only the public half-keys
          are published to the backend for alert signature verification.
        </Text>
      </Card>

      {/* Server Key Cache Card */}
      <Card>
        <View style={styles.cardHeaderLeft}>
          <Icon name="shield" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Server Key Cache</Text>
        </View>

        {serverKeys ? (
          <View style={[styles.infoBlock, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Row
              label="Server KEM Fingerprint"
              value={<Text style={styles.monoText}>{fingerprint(base64ToBytes(serverKeys.kemPublicKeyB64))}</Text>}
            />
            <Row
              label="Server DSA Fingerprint"
              value={<Text style={styles.monoText}>{fingerprint(base64ToBytes(serverKeys.sigPublicKeyB64))}</Text>}
            />
            <Row
              label="Last Cache Synchronization"
              value={new Date(serverKeys.fetchedAt).toLocaleDateString()}
            />
          </View>
        ) : (
          <Banner tone="info" title="Keys Not Cached Yet">
            The backend’s post-quantum public keys are fetched automatically during sign-in or initial SOS dispatch.
          </Banner>
        )}
      </Card>

      {/* Local Loop-Back Self Test */}
      <Card>
        <View style={styles.cardHeaderLeft}>
          <Icon name="activity" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Cryptographic Loop-Back Self-Test</Text>
        </View>

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Seals a dummy emergency envelope to this device’s own KEM key and verifies the ML-DSA signature
          locally without sending network traffic.
        </Text>

        <AppButton
          label="Execute Envelope Self-Test"
          variant="secondary"
          icon={<Icon name="lock" size={16} color={t.textPrimary} strokeWidth={2} />}
          loading={busy}
          onPress={() => void runSelfTest()}
        />

        {selfTest ? (
          <Banner
            tone={selfTest.success ? 'success' : 'error'}
            title={selfTest.success ? 'Self-Test Passed' : 'Self-Test Error'}
          >
            {selfTest.message}
          </Banner>
        ) : null}
      </Card>

      <Banner tone="info" title="Honest Trust Boundary Disclosure">
        Emergency alerts are sealed end-to-app-server. The server must open the envelope to dispatch SMS/voice calls
        to cellular carriers. The VigilGrace server is thus part of the trusted dispatch perimeter.
      </Banner>
    </Screen>
  );
}

const styles = StyleSheet.create({
  cardHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cardHeaderBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  infoBlock: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: 4,
    marginVertical: 4,
  },
  monoText: {
    fontFamily: 'monospace',
    fontSize: 12,
  },
  hint: {
    fontSize: 12.5,
    lineHeight: 18,
  },
});
