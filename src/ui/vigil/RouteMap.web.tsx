/**
 * Web build of the route map.
 *
 * `@maplibre/maplibre-react-native` does not support React Native Web, and
 * pulling a native SDK into the web bundle is not something to fake. The web
 * build shows the honest fallback; the responsive public site under /support
 * uses MapLibre GL JS where a map is appropriate.
 */

import type { NearbyPlace, RouteCandidate } from '@/services/geo';
import { RouteMapFallback } from './RouteMapFallback';

export interface RouteMapProps {
  origin: { latitude: number; longitude: number };
  destination: { latitude: number; longitude: number } | null;
  routes: RouteCandidate[];
  selectedRouteId: string | null;
  places: NearbyPlace[];
  height?: number;
  /** Accepted for parity with native; the web fallback cannot pick a point. */
  onPickDestination?: (point: { latitude: number; longitude: number }) => void;
}

export function RouteMap({ height = 280 }: RouteMapProps) {
  return <RouteMapFallback reason="web" height={height} />;
}
