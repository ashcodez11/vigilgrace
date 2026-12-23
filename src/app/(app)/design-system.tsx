/**
 * Design-System Preview: renders the shared tokens, iconography,
 * safe location components, and core primitives in the active theme.
 * Static sample content only — triggers no alerts and reads no user data.
 */

import { useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { useTheme } from '@/ui/theme-context';
import {
    Icon,
    SosButton,
    StatusChip,
    VigilButton,
    VigilCard,
    VigilField,
    VigilImage,
    useTokens,
    type IconName,
    type SosMode,
} from '@/ui/vigil';
import { SafeLocationCard } from '@/ui/vigil/SafeLocationCard';

const ICONS: IconName[] = [
  'shield',
  'shield-alert',
  'location',
  'contacts',
  'lock',
  'history',
  'sliders',
  'phone',
  'search',
  'hospital',
  'police',
  'pharmacy',
  'transit',
  'help-circle',
  'navigation',
  'refresh',
  'external-link',
  'sun',
  'moon',
  'eye',
  'eye-off',
];

export default function DesignSystemScreen() {
  const t = useTokens();
  const { theme } = useTheme();
  const [mode, setMode] = useState<SosMode>('ready');
  const [secs, setSecs] = useState(5);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <Screen title="Design System" subtitle={`${theme.name} · Apple-inspired design tokens`}>
      {/* SOS Button Sample */}
      <VigilCard elevated>
        <Text style={[styles.h, { color: t.textPrimary }]}>Emergency SOS Control</Text>
        <View style={styles.centerWrap}>
          <SosButton
            mode={mode}
            secondsLeft={secs}
            onPress={() => {
              if (mode === 'ready') {
                setSecs(5);
                setMode('countdown');
              } else setMode('ready');
            }}
          />
        </View>
        <Text style={[styles.note, { color: t.textSecondary }]}>
          Sample interactive state: tap to preview the countdown, tap again to cancel. No alerts are dispatched.
        </Text>
      </VigilCard>

      {/* Safe Location Sample */}
      <VigilCard>
        <Text style={[styles.h, { color: t.textPrimary }]}>Safe-Location Discovery Card</Text>
        <SafeLocationCard
          location={{
            id: 'sample-police',
            name: 'Central Police Station & Women Desk',
            category: 'police',
            latitude: 12.9716,
            longitude: 77.5946,
            distanceMeters: 420,
            address: 'MG Road Civic Block',
            is24x7: true,
            source: 'openstreetmap',
            verified: false,
            phone: '112',
          }}
        />
      </VigilCard>

      {/* Image & Placeholder Component */}
      <VigilCard>
        <Text style={[styles.h, { color: t.textPrimary }]}>Image Component with Fallback</Text>
        <VigilImage
          source={null}
          aspectRatio={16 / 7}
          accessibilityLabel="Sample empty image placeholder"
          fallbackLabel="Tasteful local vector fallback when remote imagery is unavailable"
        />
      </VigilCard>

      {/* Buttons */}
      <VigilCard>
        <Text style={[styles.h, { color: t.textPrimary }]}>Vigil Buttons</Text>
        <VigilButton label="Primary Action" onPress={() => {}} />
        <VigilButton label="Secondary Action" variant="secondary" onPress={() => {}} />
        <VigilButton label="Ghost Action" variant="ghost" onPress={() => {}} />
        <VigilButton label="Danger Action" variant="danger" onPress={() => {}} />
        <VigilButton
          label="Loading State"
          loading={busy}
          onPress={() => {
            setBusy(true);
            setTimeout(() => setBusy(false), 1200);
          }}
        />
        <VigilButton label="Disabled State" disabled onPress={() => {}} />
      </VigilCard>

      {/* Form Fields */}
      <VigilCard>
        <Text style={[styles.h, { color: t.textPrimary }]}>Input Fields</Text>
        <VigilField
          label="Emergency Contact Name"
          hint="Helper hint label"
          value={name}
          onChangeText={setName}
          placeholder="e.g. Maya Sharma"
        />
        <VigilField
          label="Mobile Phone"
          error="Please enter a valid 10-digit number"
          placeholder="+91…"
        />
      </VigilCard>

      {/* Status Chips */}
      <VigilCard>
        <Text style={[styles.h, { color: t.textPrimary }]}>Truth-in-Labelling Status Chips</Text>
        <View style={styles.wrap}>
          {[
            'delivered',
            'sent',
            'queued',
            'pending',
            'simulated',
            'failed',
            'verified',
            'unverified',
          ].map((s) => (
            <StatusChip key={s} status={s} />
          ))}
        </View>
      </VigilCard>

      {/* Outline Vector Icon Grid */}
      <VigilCard>
        <Text style={[styles.h, { color: t.textPrimary }]}>Vector Outline Icon Family (24px)</Text>
        <View style={styles.iconGrid}>
          {ICONS.map((n) => (
            <View key={n} style={[styles.iconBox, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
              <Icon name={n} size={22} color={t.accent} strokeWidth={1.8} />
              <Text style={[styles.iconLabel, { color: t.textSecondary }]} numberOfLines={1}>
                {n}
              </Text>
            </View>
          ))}
        </View>
      </VigilCard>
    </Screen>
  );
}

const styles = StyleSheet.create({
  h: { fontSize: 16, fontWeight: '700', letterSpacing: -0.2 },
  centerWrap: { alignItems: 'center', marginVertical: spacing.sm },
  note: { fontSize: 12.5, lineHeight: 18, textAlign: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs + 2 },
  iconGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  iconBox: {
    width: '30%',
    flexGrow: 1,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
  },
  iconLabel: {
    fontSize: 10,
    fontWeight: '600',
  },
});
