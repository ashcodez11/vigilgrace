/**
 * Emergency History Screen — Apple-inspired cryptographic incident log.
 * Displays every raised emergency alert with delivery confirmation status,
 * GPS coordinates, and cryptographic payload integrity digests (SHA-256 / ML-DSA).
 */

import * as Clipboard from 'expo-clipboard';
import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useAuthStore } from '@/state/auth-store';
import { useHistoryStore } from '@/state/history-store';
import { AppButton, Banner, Card, EmptyState, LoadingView, Row, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { useTokens } from '@/ui/vigil/use-tokens';

function shortHash(hashB64: string): string {
  if (!hashB64) return '—';
  try {
    const hex = Array.from(
      Uint8Array.from(atob(hashB64), (c) => c.charCodeAt(0)),
      (b) => b.toString(16).padStart(2, '0'),
    ).join('');
    return `${hex.slice(0, 10)}…${hex.slice(-6)}`;
  } catch {
    return `${hashB64.slice(0, 10)}…`;
  }
}

export default function HistoryScreen() {
  const t = useTokens();
  const token = useAuthStore((s) => s.token);
  const { alerts, loading, error, refresh } = useHistoryStore();
  const [copied, setCopied] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      if (token) void refresh(token);
    }, [refresh, token]),
  );

  if (loading && alerts.length === 0) {
    return <LoadingView text="Loading cryptographic incident records…" />;
  }

  return (
    <Screen
      title="Incident History"
      subtitle="Verifiable incident records with post-quantum integrity digests"
      footer={
        <AppButton
          label="Refresh History"
          variant="secondary"
          icon={<Icon name="refresh" size={16} color={t.textPrimary} strokeWidth={2} />}
          onPress={() => {
            haptic('tap');
            if (token) void refresh(token);
          }}
        />
      }
    >
      <Banner tone="info" title="Cryptographic Integrity Proofs">
        Every emergency dispatch is sealed with ML-KEM-768 and signed with ML-DSA-65. The SHA-256
        digests below allow third-party verification that the incident timestamp and GPS data were
        not altered.
      </Banner>

      {error ? (
        <Banner tone="error" title="History Sync Error">
          {error}
        </Banner>
      ) : null}

      {alerts.length === 0 ? (
        <EmptyState
          title="No Emergency Incidents"
          text="You have not raised any emergency alerts. When an SOS is triggered, its cryptographic receipt and delivery logs will appear here."
        />
      ) : null}

      {alerts.map((alert) => (
        <Card key={alert.id}>
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <Icon name="shield-alert" size={18} color={t.accent} strokeWidth={2} />
              <Text style={[styles.title, { color: t.textPrimary }]}>
                {new Date(alert.createdAt).toLocaleDateString()} at{' '}
                {new Date(alert.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </Text>
            </View>

            <StatusChip
              status={alert.status}
              label={
                alert.deliveryMode === 'mock'
                  ? `Simulated (${alert.status})`
                  : alert.status === 'delivered'
                    ? 'Delivered'
                    : alert.status === 'failed'
                      ? 'Failed'
                      : alert.status
              }
            />
          </View>

          {/* Trigger & Delivery Summary */}
          <View style={[styles.badgeStrip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.stripText, { color: t.textSecondary }]}>
              Trigger: <Text style={{ color: t.textPrimary, fontWeight: '700' }}>{alert.trigger.toUpperCase()}</Text>
            </Text>
            <Text style={[styles.stripText, { color: t.textSecondary }]}>
              Mode: <Text style={{ color: t.textPrimary, fontWeight: '700' }}>{alert.deliveryMode}</Text>
            </Text>
          </View>

          {/* Metrics */}
          <Row
            label="GPS Position"
            value={
              alert.location
                ? `${alert.location.latitude.toFixed(4)}, ${alert.location.longitude.toFixed(4)}`
                : 'No coordinates attached'
            }
          />

          <Row
            label="Payload Digest (SHA-256)"
            value={
              <Text style={[styles.monoText, { color: t.textPrimary }]}>
                {shortHash(alert.payloadHashB64)}
              </Text>
            }
          />

          {/* Attached Evidence Items */}
          {alert.evidence && alert.evidence.length > 0 ? (
            <View style={styles.evidenceSection}>
              <Text style={[styles.evidenceSectionTitle, { color: t.textPrimary }]}>
                Attached Evidence ({alert.evidence.length})
              </Text>

              {alert.evidence.map((ev) => (
                <View
                  key={ev.id}
                  style={[styles.evidenceCard, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
                  <View style={styles.evidenceCardTop}>
                    <Text style={[styles.evidenceKind, { color: t.textPrimary }]}>
                      {ev.kind === 'audio'
                        ? 'AUDIO CLIP'
                        : ev.kind === 'location-snapshot'
                          ? 'LOCATION SNAPSHOT'
                          : 'NOTE'}
                    </Text>
                    <StatusChip
                      status={ev.uploaded ? 'verified' : 'unverified'}
                      label={ev.uploaded ? 'Metadata Uploaded' : 'On-Device Only'}
                    />
                  </View>
                  <Text style={[styles.evidenceTime, { color: t.textSecondary }]}>
                    Captured: {new Date(ev.createdAt).toLocaleTimeString()}
                  </Text>
                  <Text style={[styles.monoHash, { color: t.textSecondary }]}>
                    Digest: {shortHash(ev.sha256)}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* Copy Full Digest Action */}
          <AppButton
            label={copied === alert.id ? 'Digest Copied to Clipboard' : 'Copy Full Cryptographic Digest'}
            variant="ghost"
            icon={<Icon name="lock" size={15} color={t.accent} strokeWidth={2} />}
            onPress={() => {
              haptic('tap');
              void Clipboard.setStringAsync(alert.payloadHashB64);
              setCopied(alert.id);
              setTimeout(() => setCopied(null), 2500);
            }}
          />
        </Card>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  badgeStrip: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  stripText: {
    fontSize: 12,
  },
  monoText: {
    fontFamily: 'monospace',
    fontSize: 12,
    letterSpacing: 0.5,
  },
  evidenceSection: {
    gap: 6,
    marginTop: 4,
  },
  evidenceSectionTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  evidenceCard: {
    padding: spacing.sm,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 3,
  },
  evidenceCardTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  evidenceKind: {
    fontSize: 12,
    fontWeight: '700',
  },
  evidenceTime: {
    fontSize: 11,
  },
  monoHash: {
    fontFamily: 'monospace',
    fontSize: 11,
  },
});
