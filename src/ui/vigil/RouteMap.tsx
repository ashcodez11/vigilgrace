/**
 * MapLibre route map — native implementation.
 *
 * WHY A SEPARATE .native FILE
 * `@maplibre/maplibre-react-native` wraps a native SDK; Metro would otherwise
 * pull it into the web bundle, where it cannot work. Platform file resolution
 * means the web build gets `RouteMap.web.tsx` instead.
 *
 * EXPO GO
 * The native module does not exist in Expo Go. The package is required
 * defensively so a Go session shows the honest fallback ("this map needs the
 * development build") instead of crashing the whole screen.
 *
 * TILES
 * The default style is an OpenStreetMap raster style, which is acceptable for
 * low-volume use **with attribution**. The OSM tile policy does not permit
 * heavy app traffic: set EXPO_PUBLIC_MAP_STYLE_URL to a self-hosted or
 * commercial style before shipping to many users, and keep the attribution.
 */

import { View, StyleSheet, Text } from 'react-native';

import type { NearbyPlace, RouteCandidate } from '@/services/geo';
import { placesToGeoJson, routesToGeoJson } from '@/services/geo';
import { RouteMapFallback } from './RouteMapFallback';
import { useTokens } from './use-tokens';

type MapLibreModule = typeof import('@maplibre/maplibre-react-native');

let maplibre: MapLibreModule | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  maplibre = require('@maplibre/maplibre-react-native') as MapLibreModule;
} catch {
  maplibre = null;
}

const OSM_STYLE = {
  version: 8 as const,
  name: 'VigilGrace OSM raster',
  sources: {
    osm: {
      type: 'raster' as const,
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '© OpenStreetMap contributors',
    },
  },
  layers: [{ id: 'osm', type: 'raster' as const, source: 'osm' }],
};

const STYLE_URL = process.env.EXPO_PUBLIC_MAP_STYLE_URL || null;

export interface RouteMapProps {
  origin: { latitude: number; longitude: number };
  destination: { latitude: number; longitude: number } | null;
  routes: RouteCandidate[];
  selectedRouteId: string | null;
  places: NearbyPlace[];
  height?: number;
  /** Tap-to-select a destination on the map. */
  onPickDestination?: (point: { latitude: number; longitude: number }) => void;
}

function zoomForSpan(meters: number): number {
  if (meters < 400) return 16;
  if (meters < 1200) return 15;
  if (meters < 3000) return 14;
  if (meters < 8000) return 12.5;
  return 11;
}

function spanMeters(a: RouteMapProps['origin'], b: RouteMapProps['origin']): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function RouteMap({
  origin,
  destination,
  routes,
  selectedRouteId,
  places,
  height = 280,
  onPickDestination,
}: RouteMapProps) {
  const t = useTokens();

  if (!maplibre) {
    return <RouteMapFallback reason="go" height={height} />;
  }

  const { Map, Camera, GeoJSONSource, Layer, Marker } = maplibre;

  const center = destination
    ? [
        (origin.longitude + destination.longitude) / 2,
        (origin.latitude + destination.latitude) / 2,
      ]
    : [origin.longitude, origin.latitude];
  const zoom = destination ? zoomForSpan(spanMeters(origin, destination)) : 15;

  // The selected route is drawn last (on top) and wider, so the choice is
  // visible without relying on colour alone.
  const ordered = [...routes].sort((a, b) =>
    a.id === selectedRouteId ? 1 : b.id === selectedRouteId ? -1 : 0,
  );

  return (
    <View style={{ height, borderRadius: 16, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: t.separator }}>
      <Map
        mapStyle={STYLE_URL ?? OSM_STYLE}
        style={{ flex: 1 }}
        attribution
        logo={false}
        compass={false}
        touchRotate={false}
        touchPitch={false}
        accessibilityLabel="Map showing your start point, destination and route options. Tap the map to set a destination."
        onPress={(event) => {
          if (!onPickDestination) return;
          const [longitude, latitude] = event.nativeEvent.lngLat;
          if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;
          onPickDestination({ latitude, longitude });
        }}
      >
        <Camera center={center as [number, number]} zoom={zoom} />
        <GeoJSONSource id="vigilgrace-routes" data={routesToGeoJson(ordered)}>
          <Layer
            id="vigilgrace-route-lines"
            type="line"
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            paint={{
              'line-color': '#2F6FED',
              'line-width': 4,
              'line-opacity': 0.85,
            }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="vigilgrace-places" data={placesToGeoJson(places)}>
          <Layer
            id="vigilgrace-place-points"
            type="circle"
            paint={{
              'circle-radius': 4,
              'circle-color': '#F2A900',
              'circle-stroke-width': 1,
              'circle-stroke-color': '#0B0F14',
            }}
          />
        </GeoJSONSource>
        <Marker id="origin" lngLat={[origin.longitude, origin.latitude]} anchor="center">
          <View style={[styles.originDot, { backgroundColor: t.accent, borderColor: '#FFFFFF' }]} />
        </Marker>
        {destination ? (
          <Marker id="destination" lngLat={[destination.longitude, destination.latitude]} anchor="center">
            <View style={[styles.destinationDot, { backgroundColor: t.emergency, borderColor: '#FFFFFF' }]} />
          </Marker>
        ) : null}
      </Map>
      <Text style={[styles.attribution, { color: t.textSecondary }]}>
        © OpenStreetMap contributors
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  originDot: { width: 16, height: 16, borderRadius: 8, borderWidth: 3 },
  destinationDot: { width: 16, height: 16, borderRadius: 4, borderWidth: 3 },
  attribution: {
    position: 'absolute',
    bottom: 4,
    right: 6,
    fontSize: 10,
    backgroundColor: 'rgba(255,255,255,0.8)',
    paddingHorizontal: 4,
    borderRadius: 3,
  },
});
