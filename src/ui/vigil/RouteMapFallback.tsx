import { View, Text, StyleSheet, Linking } from 'react-native';

import { useTokens } from './use-tokens';

/**
 * Shown wherever the interactive MapLibre map is not available — Expo Go, or
 * the web build. It states the limitation instead of drawing a fake map, and
 * keeps the route/place text usable underneath.
 */
export function RouteMapFallback({
  reason,
  height = 280,
}: {
  reason: 'go' | 'web';
  height?: number;
}) {
  const t = useTokens();
  return (
    <View
      style={[
        styles.wrap,
        { height, backgroundColor: t.surfaceSunken, borderColor: t.separator },
      ]}
      accessibilityRole="summary"
    >
      <Text style={[styles.title, { color: t.textPrimary }]}>
        {reason === 'go' ? 'Map needs the VigilGrace development build' : 'Interactive map is not available in this build'}
      </Text>
      <Text style={[styles.body, { color: t.textSecondary }]}>
        {reason === 'go'
          ? 'The map is rendered by the native MapLibre SDK, which Expo Go does not include. Build the development app (npm run android, or an EAS development build) to see it.'
          : 'Use the Android or iOS app for the map. The route, distance, time and nearby places below come from the same data.'}
      </Text>
      <Text
        style={[styles.link, { color: t.accent }]}
        accessibilityRole="link"
        onPress={() => {
          void Linking.openURL('https://www.openstreetmap.org/copyright');
        }}
      >
        Map data © OpenStreetMap contributors
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    justifyContent: 'center',
    gap: 8,
  },
  title: { fontSize: 15, fontWeight: '700' },
  body: { fontSize: 13, lineHeight: 19 },
  link: { fontSize: 12, fontWeight: '600', marginTop: 4 },
});
