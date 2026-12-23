/**
 * Full Safe-Location Discovery Screen.
 * Lists nearby emergency resources (police, hospital, pharmacy, transit, help centres)
 * with category filters, radius expansion, and live OpenStreetMap data.
 * Truth in labelling: OSM is community-edited map data — facilities are shown as
 * mapped, never as "verified", and a failed lookup shows an error, never invented
 * places.
 */

import { useCallback, useEffect, useState } from 'react';
import {
    ActivityIndicator,
    Pressable,
    ScrollView,
    StyleSheet,
    Text,
    View,
} from 'react-native';

import type { GeoLocationFix } from '@/core/types';
import { checkLocationPermission, getCurrentFix, requestLocationPermission } from '@/services/location';
import {
    discoverSafeLocations,
    type DiscoveryResult,
    type SafeLocation,
    type SafeLocationCategory,
} from '@/services/safe-locations';
import { AppButton, EmptyState, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon, type IconName } from '@/ui/vigil/Icon';
import { SafeLocationCard } from '@/ui/vigil/SafeLocationCard';
import { useTokens } from '@/ui/vigil/use-tokens';

const CATEGORIES: { key: SafeLocationCategory; label: string; icon: IconName }[] = [
  { key: 'all', label: 'All', icon: 'shield' },
  { key: 'police', label: 'Police', icon: 'police' },
  { key: 'hospital', label: 'Hospital ER', icon: 'hospital' },
  { key: 'pharmacy', label: 'Pharmacy', icon: 'pharmacy' },
  { key: 'transit', label: 'Transit', icon: 'transit' },
  { key: 'shelter', label: 'Help Centers', icon: 'help-circle' },
];

export default function SafeLocationsScreen() {
  const t = useTokens();
  const [selectedCategory, setSelectedCategory] = useState<SafeLocationCategory>('all');
  const [locationFix, setLocationFix] = useState<GeoLocationFix | null>(null);
  const [loadingFix, setLoadingFix] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoveryResult, setDiscoveryResult] = useState<DiscoveryResult | null>(null);
  const [radiusKm, setRadiusKm] = useState(3);

  const fetchLocationAndDiscover = useCallback(
    async (force = false) => {
      setLoadingFix(true);
      try {
        const perm = await checkLocationPermission();
        let fix = locationFix;
        if (!perm.granted) {
          const requested = await requestLocationPermission();
          if (requested.granted) {
            fix = await getCurrentFix();
            setLocationFix(fix);
          }
        } else {
          fix = await getCurrentFix();
          setLocationFix(fix);
        }

        if (fix) {
          setDiscovering(true);
          const result = await discoverSafeLocations(fix, {
            radiusMeters: radiusKm * 1000,
            forceRefresh: force,
          });
          setDiscoveryResult(result);
        }
      } finally {
        setLoadingFix(false);
        setDiscovering(false);
      }
    },
    [locationFix, radiusKm],
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchLocationAndDiscover(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchLocationAndDiscover]);

  const filteredLocations = (discoveryResult?.locations ?? []).filter((item: SafeLocation) => {
    if (selectedCategory === 'all') return true;
    return item.category === selectedCategory;
  });

  return (
    <Screen
      title="Safe Locations"
      subtitle="Nearby emergency facilities from OpenStreetMap (community-mapped data)"
    >
      {/* Category Filter Horizontal Scroll */}
      <View style={styles.categoryScrollWrap}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.categoryRow}
        >
          {CATEGORIES.map((cat) => {
            const isSelected = selectedCategory === cat.key;
            return (
              <Pressable
                key={cat.key}
                onPress={() => {
                  haptic('select');
                  setSelectedCategory(cat.key);
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: isSelected }}
                style={[
                  styles.filterPill,
                  {
                    backgroundColor: isSelected ? t.accent : t.surface,
                    borderColor: isSelected ? t.accent : t.separator,
                  },
                ]}
              >
                <Icon
                  name={cat.icon}
                  size={14}
                  color={isSelected ? t.textOnAccent : t.textSecondary}
                  strokeWidth={2}
                />
                <Text
                  style={[
                    styles.filterText,
                    { color: isSelected ? t.textOnAccent : t.textPrimary },
                  ]}
                >
                  {cat.label}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {/* Status Bar */}
      <View style={styles.statusBar}>
        <View style={styles.sourceInfo}>
          <Text style={[styles.sourceText, { color: t.textSecondary }]}>
            {loadingFix || discovering
              ? 'Scanning nearby facilities…'
              : discoveryResult?.source === 'openstreetmap' || discoveryResult?.source === 'cached'
                ? 'Source: OpenStreetMap community data (mapped, not verified)'
                : discoveryResult?.source === 'cached-stale'
                  ? 'Offline — showing last known facilities; they may be outdated.'
                  : discoveryResult?.error ?? 'Source unavailable.'}
          </Text>
        </View>

        <Pressable
          onPress={() => void fetchLocationAndDiscover(true)}
          disabled={loadingFix || discovering}
          style={styles.refreshBtn}
          accessibilityRole="button"
          accessibilityLabel="Refresh safe locations"
        >
          {loadingFix || discovering ? (
            <ActivityIndicator size="small" color={t.accent} />
          ) : (
            <Icon name="refresh" size={16} color={t.accent} strokeWidth={2} />
          )}
        </Pressable>
      </View>

      {/* Locations List */}
      {discovering && !discoveryResult ? (
        <View style={styles.loadingWrap}>
          <ActivityIndicator size="large" color={t.accent} />
          <Text style={[styles.loadingText, { color: t.textSecondary }]}>
            Searching within {radiusKm} km radius…
          </Text>
        </View>
      ) : filteredLocations.length === 0 ? (
        <EmptyState
          title="No facilities found"
          text={
            discoveryResult?.error ??
            (!locationFix
              ? 'Enable GPS location permission to discover emergency facilities in your immediate area.'
              : `No ${selectedCategory === 'all' ? 'emergency facilities' : selectedCategory} mapped within ${radiusKm} km.`)
          }
          action={
            <AppButton
              label={!locationFix ? 'Authorize Location' : 'Expand Search (5 km)'}
              variant="secondary"
              onPress={() => {
                if (!locationFix) {
                  void fetchLocationAndDiscover(true);
                } else {
                  setRadiusKm(5);
                  void fetchLocationAndDiscover(true);
                }
              }}
            />
          }
        />
      ) : (
        <View style={styles.list}>
          {filteredLocations.map((location: SafeLocation) => (
            <SafeLocationCard key={location.id} location={location} />
          ))}
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  categoryScrollWrap: {
    marginHorizontal: -spacing.md,
    marginBottom: spacing.xs,
  },
  categoryRow: {
    paddingHorizontal: spacing.md,
    gap: spacing.xs + 2,
  },
  filterPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  filterText: {
    fontSize: 13,
    fontWeight: '600',
  },
  statusBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: spacing.xs,
  },
  sourceInfo: {
    flex: 1,
  },
  sourceText: {
    fontSize: 12,
    fontWeight: '500',
  },
  refreshBtn: {
    padding: 6,
  },
  loadingWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xl,
    gap: spacing.sm,
  },
  loadingText: {
    fontSize: 14,
  },
  list: {
    gap: spacing.sm,
  },
});
