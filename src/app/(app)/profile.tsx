/**
 * Profile & System Permissions Screen — Apple-inspired account & device status.
 * Features:
 * - Account identity overview with initials avatar
 * - OS permission status with StatusChips
 * - Deep-link to platform settings (Linking.openSettings())
 * - Honest capability & telemetry checklist
 */

import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Linking, StyleSheet, Text, View } from 'react-native';

import { checkLocationPermission, requestLocationPermission } from '@/services/location';
import { checkMicrophonePermission } from '@/services/permissions';
import { useAuthStore } from '@/state/auth-store';
import { useContactsStore } from '@/state/contacts-store';
import { AppButton, Banner, Card, Row, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { useTokens } from '@/ui/vigil/use-tokens';

function openSettings() {
  haptic('tap');
  void Linking.openSettings();
}

export default function ProfileScreen() {
  const t = useTokens();
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const contacts = useContactsStore((s) => s.contacts);
  const [locationGranted, setLocationGranted] = useState<boolean | null>(null);
  const [micGranted, setMicGranted] = useState<boolean | null>(null);

  const refreshPermissions = useCallback(async () => {
    const loc = await checkLocationPermission();
    setLocationGranted(loc.granted);
    const mic = await checkMicrophonePermission();
    setMicGranted(mic.granted);
  }, []);

  useFocusEffect(
    useCallback(() => {
      void refreshPermissions();
    }, [refreshPermissions]),
  );

  const verifiedCount = contacts.filter((c) => c.verified).length;

  const initials = user?.name
    ? user.name
        .split(' ')
        .map((p) => p[0])
        .join('')
        .slice(0, 2)
        .toUpperCase()
    : 'VG';

  return (
    <Screen title="Profile & Access" subtitle={user?.email ?? 'Account & System Health'}>
      {/* Account Identity Card */}
      <Card>
        <View style={styles.userBanner}>
          <View style={[styles.avatar, { backgroundColor: t.accent, borderColor: t.separator }]}>
            <Text style={[styles.avatarText, { color: t.textOnAccent }]}>{initials}</Text>
          </View>
          <View style={styles.userInfo}>
            <Text style={[styles.userName, { color: t.textPrimary }]}>{user?.name ?? 'VigilGrace User'}</Text>
            <Text style={[styles.userEmail, { color: t.textSecondary }]}>{user?.email ?? '—'}</Text>
          </View>
        </View>

        <View style={[styles.detailsBox, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <Row label="User ID" value={<Text style={styles.monoId}>{user?.id ?? '—'}</Text>} />
          <Row label="Configured Contacts" value={`${contacts.length} (${verifiedCount} verified)`} />
          <Row label="Encryption Half-Keys" value="ML-KEM-768 / ML-DSA-65 Registered" />
        </View>

        <AppButton
          label="Sign Out"
          variant="danger"
          icon={<Icon name="close" size={16} color={t.textOnEmergency} strokeWidth={2} />}
          onPress={() => {
            haptic('warning');
            void logout();
          }}
        />
      </Card>

      {/* OS Permissions Card */}
      <Card>
        <View style={styles.headerRow}>
          <View style={styles.headerRowLeft}>
            <Icon name="lock" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Device OS Permissions</Text>
          </View>
          <AppButton
            label="Re-check"
            variant="ghost"
            onPress={() => {
              haptic('tap');
              void refreshPermissions();
            }}
          />
        </View>

        {/* Location Row */}
        <View style={[styles.permItem, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <View style={styles.permInfo}>
            <Text style={[styles.permLabel, { color: t.textPrimary }]}>Location Services</Text>
            <Text style={[styles.permSub, { color: t.textSecondary }]}>
              Attaches real GPS coordinates to emergency dispatch alerts
            </Text>
          </View>
          <StatusChip
            status={locationGranted === null ? 'pending' : locationGranted ? 'verified' : 'failed'}
            label={locationGranted === null ? 'Unknown' : locationGranted ? 'Granted' : 'Denied'}
          />
        </View>

        {/* Microphone Row */}
        <View style={[styles.permItem, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <View style={styles.permInfo}>
            <Text style={[styles.permLabel, { color: t.textPrimary }]}>Microphone (Audio Clip)</Text>
            <Text style={[styles.permSub, { color: t.textSecondary }]}>
              Consented emergency recording during active SOS countdown
            </Text>
          </View>
          <StatusChip
            status={micGranted === null ? 'pending' : micGranted ? 'verified' : 'failed'}
            label={micGranted === null ? 'Unknown' : micGranted ? 'Granted' : 'Denied'}
          />
        </View>

        <View style={styles.permActions}>
          {locationGranted === false ? (
            <AppButton
              label="Request Location Permission"
              variant="secondary"
              onPress={() => {
                haptic('tap');
                void requestLocationPermission().then((result) => setLocationGranted(result.granted));
              }}
              style={{ flex: 1 }}
            />
          ) : null}

          <AppButton
            label="Open Device Settings"
            variant="ghost"
            icon={<Icon name="external-link" size={15} color={t.accent} strokeWidth={2} />}
            onPress={openSettings}
            style={{ flex: 1 }}
          />
        </View>
      </Card>

      {/* Honest Capability Audit */}
      <Card>
        <View style={styles.headerRowLeft}>
          <Icon name="shield" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Honest Capability Checklist</Text>
        </View>

        <Row label="Manual SOS Dispatch" value="Operational + Synchronous" />
        <Row label="Post-Quantum Alert Seal" value="FIPS 203/204 — backend decrypts (not E2EE to contacts)" />
        <Row label="Emergency Contacts OTP" value="Twilio Cellular / Mock Dev labelled" />
        <Row label="Safe Locations Discovery" value="Live OpenStreetMap (community data, not verified)" />
        <Row label="Sensor Triggers (Shake/Voice)" value="Foreground only (no background drain)" />
        <Row label="Evidence Cryptographic Digest" value="SHA-256 integrity metadata on-device" />

        <AppButton
          label="Back to Safety Dashboard"
          variant="secondary"
          onPress={() => {
            haptic('tap');
            router.replace('/');
          }}
        />
      </Card>

      <Banner tone="info" title="Foreground Sensor Boundary">
        Sensors run exclusively while VigilGrace is active on screen. Lock screen or hardware key
        intercepts are intentionally omitted to comply with OS security sandboxes.
      </Banner>
    </Screen>
  );
}

const styles = StyleSheet.create({
  userBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  avatar: {
    width: 52,
    height: 52,
    borderRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  userInfo: {
    flex: 1,
    gap: 2,
  },
  userName: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  userEmail: {
    fontSize: 13,
  },
  detailsBox: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: 4,
    marginVertical: spacing.xs,
  },
  monoId: {
    fontFamily: 'monospace',
    fontSize: 12,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  headerRowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  permItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: spacing.sm + 2,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
  },
  permInfo: {
    flex: 1,
    gap: 2,
  },
  permLabel: {
    fontSize: 14,
    fontWeight: '600',
  },
  permSub: {
    fontSize: 12,
    lineHeight: 16,
  },
  permActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: 4,
  },
});
