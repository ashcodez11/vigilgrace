/**
 * Apple-inspired card presenting a nearby emergency / safe resource.
 * Truth in labelling: Displays real facility category, accurate geographic distance,
 * confirmed opening hours (only when present in the source data), the data source,
 * and direct navigation links. No source in this build attests facilities, so the
 * card never claims a place is "verified" unless `verified` is actually true.
 */

import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { formatDistance, type SafeLocation } from '@/services/safe-locations';
import { radius, spacing } from '../theme';
import { haptic } from './haptics';
import { Icon, type IconName } from './Icon';
import { useTokens } from './use-tokens';

const CATEGORY_CONFIG: Record<
  SafeLocation['category'],
  { label: string; icon: IconName; tone: 'danger' | 'warning' | 'info' | 'success' }
> = {
  police: { label: 'Police Station', icon: 'police', tone: 'danger' },
  hospital: { label: 'Emergency Hospital', icon: 'hospital', tone: 'danger' },
  pharmacy: { label: 'Pharmacy', icon: 'pharmacy', tone: 'info' },
  transit: { label: 'Transit Hub', icon: 'transit', tone: 'info' },
  shelter: { label: 'Community Help Centre', icon: 'shield', tone: 'success' },
};

export function SafeLocationCard({
  location,
  onPress,
}: {
  location: SafeLocation;
  onPress?: () => void;
}) {
  const t = useTokens();
  const meta = CATEGORY_CONFIG[location.category];

  const categoryColor =
    meta.tone === 'danger'
      ? t.dangerText
      : meta.tone === 'warning'
        ? t.warning
        : meta.tone === 'success'
          ? t.success
          : t.info;

  const openDirections = async () => {
    haptic('tap');
    const url = `https://maps.google.com/?q=${location.latitude},${location.longitude}`;
    try {
      await Linking.openURL(`geo:${location.latitude},${location.longitude}`);
    } catch {
      await Linking.openURL(url);
    }
  };

  const callPhone = async () => {
    if (!location.phone) return;
    haptic('tap');
    await Linking.openURL(`tel:${location.phone}`);
  };

  return (
    <Pressable
      onPress={onPress ?? openDirections}
      accessibilityRole="button"
      accessibilityLabel={`${location.name}, ${meta.label}, ${formatDistance(location.distanceMeters)} away`}
      style={({ pressed }) => [
        styles.card,
        {
          backgroundColor: t.surface,
          borderColor: t.separator,
          opacity: pressed ? 0.92 : 1,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.categoryBadge}>
          <Icon name={meta.icon} size={15} color={categoryColor} strokeWidth={2} />
          <Text style={[styles.categoryText, { color: categoryColor }]}>{meta.label}</Text>
        </View>

        <View style={[styles.distancePill, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <Icon name="navigation" size={11} color={t.textSecondary} strokeWidth={2} />
          <Text style={[styles.distanceText, { color: t.textPrimary }]}>
            {formatDistance(location.distanceMeters)}
          </Text>
        </View>
      </View>

      <Text style={[styles.title, { color: t.textPrimary }]} numberOfLines={2}>
        {location.name}
      </Text>

      {location.address ? (
        <Text style={[styles.address, { color: t.textSecondary }]} numberOfLines={1}>
          {location.address}
        </Text>
      ) : null}

      <View style={styles.badgeRow}>
        {location.is24x7 ? (
          <View style={[styles.featureChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.chipText, { color: t.success }]}>● 24/7 Open</Text>
          </View>
        ) : location.openingHours ? (
          <View style={[styles.featureChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.chipText, { color: t.textSecondary }]}>
              {location.openingHours}
            </Text>
          </View>
        ) : null}

        {location.emergencyDepartment ? (
          <View style={[styles.featureChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.chipText, { color: t.dangerText }]}>ER Designated</Text>
          </View>
        ) : null}

        {location.verified ? (
          <View style={[styles.featureChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.chipText, { color: t.success }]}>✓ Verified</Text>
          </View>
        ) : (
          <View style={[styles.featureChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.chipText, { color: t.textSecondary }]}>
              Mapped · not verified
            </Text>
          </View>
        )}

        <View style={[styles.featureChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <Text style={[styles.chipText, { color: t.textSecondary }]}>
            OpenStreetMap
          </Text>
        </View>
      </View>

      <View style={[styles.actionRow, { borderTopColor: t.separator }]}>
        <Pressable
          onPress={openDirections}
          accessibilityRole="button"
          accessibilityLabel="Open directions in maps"
          style={styles.actionBtn}
        >
          <Icon name="external-link" size={14} color={t.accent} strokeWidth={2} />
          <Text style={[styles.actionBtnText, { color: t.accent }]}>Directions</Text>
        </Pressable>

        {location.phone ? (
          <Pressable
            onPress={callPhone}
            accessibilityRole="button"
            accessibilityLabel={`Call ${location.name}`}
            style={styles.actionBtn}
          >
            <Icon name="phone" size={14} color={t.accent} strokeWidth={2} />
            <Text style={[styles.actionBtnText, { color: t.accent }]}>Call</Text>
          </Pressable>
        ) : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: 8,
  },
  topRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  categoryBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  categoryText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.2,
    textTransform: 'uppercase',
  },
  distancePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  distanceText: {
    fontSize: 12,
    fontWeight: '700',
  },
  title: {
    fontSize: 16,
    fontWeight: '700',
    lineHeight: 22,
    letterSpacing: -0.2,
  },
  address: {
    fontSize: 13,
    lineHeight: 18,
  },
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 2,
  },
  featureChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: {
    fontSize: 11,
    fontWeight: '600',
  },
  actionRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    gap: spacing.lg,
    paddingTop: 8,
    marginTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 2,
  },
  actionBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
