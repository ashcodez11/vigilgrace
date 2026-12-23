/**
 * Safe Routes & Nearby Places.
 *
 * WHAT THIS SCREEN DOES
 *  - takes a start point (current location, or typed coordinates) and a searched
 *    destination;
 *  - asks the backend for real Geoapify routes for walking or driving at a chosen
 *    departure time, as two documented preferences, and offers only the distinct
 *    geometries the provider actually returned;
 *  - labels the fastest route as fastest, and the safer/balanced options from the
 *    backend's own selection, including the reason when no comparison is possible;
 *  - lists mapped emergency facilities, transit and public places from
 *    OpenStreetMap with their reported opening status at that departure time.
 *
 * WHAT IT REFUSES TO DO
 *  - show a map, route or place it did not receive;
 *  - call a shop "safe" because it is mapped, or "open" when its hours are
 *    unreadable (those render as unknown);
 *  - hide a provider error behind an empty list. Missing keys, exhausted quota,
 *    timeouts and offline all read differently.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  candidateRole,
  describeGeoError,
  fetchGeoStatus,
  fetchRoutePlan,
  formatDistance,
  formatDuration,
  isStale,
  parseLocalDateTime,
  resolveDeparture,
  searchDestinations,
  type DepartureChoice,
  type Destination,
  type GeoPoint,
  type GeoStatus,
  type NearbyPlace,
  type RouteCandidate,
  type RoutePlan,
  type TravelMode,
} from '@/services/geo';
import { checkLocationPermission, getCurrentFix, requestLocationPermission } from '@/services/location';
import { AppButton, Banner, Card, EmptyState, Field, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { RouteMap } from '@/ui/vigil/RouteMap';
import { useTokens } from '@/ui/vigil/use-tokens';

const ROLE_LABEL: Record<ReturnType<typeof candidateRole>, string> = {
  fastest: 'Fastest route',
  'best-open': 'Most businesses open on arrival',
  'emergency-access': 'Most mapped emergency facilities',
  safer: 'Safer route estimate',
  balanced: 'Balanced',
  alternative: 'Alternative',
};

function todayLocal(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A clock time in the PLAN's time zone, not the device's.
 *
 * The backend evaluates opening hours in the time zone the plan was requested
 * in (the server default unless the user picks one). Formatting arrival times
 * and place status with the device's zone showed a phone in another zone a
 * different clock from the one the "open on arrival" evidence used.
 */
function clockIn(iso: string, timeZone: string | undefined): string {
  return new Date(iso).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    ...(timeZone ? { timeZone } : {}),
  });
}

function parsePointInput(latText: string, lonText: string): GeoPoint | null {
  const latitude = Number(latText.trim());
  const longitude = Number(lonText.trim());
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;
  return { latitude, longitude };
}

function openingTone(state: 'open' | 'closing-soon' | 'closed' | 'unknown'): {
  label: string;
  color: string;
} {
  if (state === 'open') return { label: 'Reported open', color: '#1E8E3E' };
  if (state === 'closing-soon') return { label: 'Reported open · closing soon', color: '#B26A00' };
  if (state === 'closed') return { label: 'Reported closed', color: '#F2A900' };
  return { label: 'Hours unknown', color: '#9AA8B6' };
}

export default function SafeRoutesScreen() {
  const t = useTokens();

  const [status, setStatus] = useState<GeoStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [origin, setOrigin] = useState<GeoPoint | null>(null);
  const [originLabel, setOriginLabel] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [manualLat, setManualLat] = useState('');
  const [manualLon, setManualLon] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);

  const [searchText, setSearchText] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<Destination[] | null>(null);
  const [destination, setDestination] = useState<Destination | null>(null);

  const [mode, setMode] = useState<TravelMode>('walk');
  const [departure, setDeparture] = useState<DepartureChoice>({ kind: 'now' });
  const [customDate, setCustomDate] = useState(todayLocal());
  const [customTime, setCustomTime] = useState('21:00');

  const [plan, setPlan] = useState<RoutePlan | null>(null);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const requestRef = useRef<AbortController | null>(null);
  // Set by an explicit "Refresh" / "Try again" press so the next request asks the
  // backend to bypass its cache. Without this, retrying within a minute returned
  // the cached degraded answer and looked like the button did nothing.
  const forceRefreshRef = useRef(false);

  const requestRefresh = useCallback(() => {
    haptic('tap');
    forceRefreshRef.current = true;
    setRefreshNonce((n) => n + 1);
  }, []);

  // Capability is public and does not need a session; it tells the screen whether
  // routing is configured at all, instead of discovering it on the first request.
  useEffect(() => {
    let cancelled = false;
    fetchGeoStatus()
      .then((value) => {
        if (!cancelled) setStatus(value);
      })
      .catch((error: unknown) => {
        if (!cancelled) setStatusError(describeGeoError(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const locate = useCallback(async () => {
    haptic('tap');
    setLocating(true);
    setLocationError(null);
    try {
      let permission = await checkLocationPermission();
      if (!permission.granted && permission.canAskAgain) {
        permission = await requestLocationPermission();
      }
      if (!permission.granted) {
        setLocationError(
          'Location permission is not granted. You can still type start coordinates below — nothing is tracked in the background.',
        );
        return;
      }
      const fix = await getCurrentFix();
      if (!fix) {
        setLocationError('Your device did not return a location in time. Enter coordinates manually or try again.');
        return;
      }
      setOrigin({ latitude: fix.latitude, longitude: fix.longitude });
      setOriginLabel(`Current location (±${Math.round(fix.accuracyMeters ?? 0)} m)`);
    } catch {
      setLocationError('Location is unavailable on this device. Enter coordinates manually.');
    } finally {
      setLocating(false);
    }
  }, []);

  function useManualPoint() {
    const point = parsePointInput(manualLat, manualLon);
    if (!point) {
      setManualError('Enter a latitude between -90 and 90 and a longitude between -180 and 180.');
      return;
    }
    setManualError(null);
    setLocationError(null);
    setOrigin(point);
    setOriginLabel('Entered manually');
  }

  async function runSearch() {
    const text = searchText.trim();
    if (text.length < 2) {
      setSearchError('Enter at least two characters.');
      return;
    }
    haptic('tap');
    setSearching(true);
    setSearchError(null);
    try {
      const response = await searchDestinations(text, { bias: origin ?? undefined });
      setResults(response.results);
      if (response.results.length === 0) {
        setSearchError('No destination matched that text. Try a landmark, street or area name.');
      }
    } catch (error) {
      setResults(null);
      setSearchError(describeGeoError(error));
    } finally {
      setSearching(false);
    }
  }

  function chooseDestination(item: Destination) {
    haptic('select');
    setDestination(item);
    setSearchText(item.name);
    setResults(null);
    setSearchError(null);
  }

  /**
   * A point tapped on the map is a real destination, but it has no searched
   * name — so it is labelled as a point, not dressed up as an address.
   */
  function pickDestinationOnMap(point: GeoPoint) {
    const label = `${point.latitude.toFixed(5)}, ${point.longitude.toFixed(5)}`;
    setDestination({
      id: `map-${label}`,
      name: 'Point on map',
      formatted: label,
      latitude: point.latitude,
      longitude: point.longitude,
      city: null,
      countryCode: null,
    });
    setSearchText('');
    setResults(null);
    setSearchError(null);
  }

  const departureKey = useMemo(() => {
    if (departure.kind === 'custom') return `custom:${customDate}:${customTime}`;
    if (departure.kind === 'preset') return `preset:${departure.minutes}`;
    return 'now';
  }, [departure, customDate, customTime]);

  // Derived, not stored: a custom departure is validated during render so no
  // effect has to write state back and the message cannot lag behind the input.
  const customDeparture = useMemo(
    () => (departure.kind === 'custom' ? parseLocalDateTime(customDate, customTime) : null),
    [departure.kind, customDate, customTime],
  );
  const departureError = customDeparture && !customDeparture.ok ? customDeparture.error : null;

  // One request per (start, destination, mode, departure) combination. A new
  // request aborts the previous one so a fast mode switch cannot show the answer
  // to an older question.
  useEffect(() => {
    if (!origin || !destination) return;
    if (customDeparture && !customDeparture.ok) return;

    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;

    // A custom departure uses the entered date and time; `now`/presets use their
    // own offset. The chip's placeholder Date is never sent.
    const at = customDeparture?.ok ? customDeparture.at.toISOString() : resolveDeparture(departure).at;
    const refresh = forceRefreshRef.current;
    forceRefreshRef.current = false;
    const timer = setTimeout(() => {
      setPlanLoading(true);
      setPlanError(null);
      fetchRoutePlan({
        from: origin,
        to: { latitude: destination.latitude, longitude: destination.longitude },
        mode,
        at,
        timeZone: status?.defaultTimeZone,
        refresh,
        signal: controller.signal,
      })
        .then((value) => {
          if (controller.signal.aborted) return;
          setPlan(value);
          setSelectedId((current) =>
            current && value.candidates.some((c) => c.id === current)
              ? current
              : (value.selection.balancedId ?? value.selection.fastestId ?? value.candidates[0]?.id ?? null),
          );
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setPlan(null);
          setPlanError(describeGeoError(error));
        })
        .finally(() => {
          if (!controller.signal.aborted) setPlanLoading(false);
        });
    }, 350);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [origin, destination, mode, departureKey, refreshNonce, status?.defaultTimeZone, departure, customDeparture]);

  const selected = plan?.candidates.find((c) => c.id === selectedId) ?? null;

  const nearby = useMemo(() => {
    if (!plan) return [];
    return plan.places
      .filter((place) => place.opening !== null || place.categories.includes('emergency'))
      .slice(0, 12);
  }, [plan]);

  return (
    <Screen
      title="Safe Routes & Nearby Places"
      subtitle="Real walking and driving routes, with nearby mapped facilities and their published opening hours."
    >
      {statusError ? (
        <Banner tone="error" title="Backend unreachable">
          {statusError}
        </Banner>
      ) : null}

      {status && !status.routing.configured ? (
        <Banner tone="warning" title="Routing is not configured">
          {status.routing.detail} Add GEOAPIFY_API_KEY to the backend environment, restart it, and reload this screen.
        </Banner>
      ) : null}

      {/* Start point */}
      <Card>
        <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Start</Text>
        <Text style={[styles.muted, { color: t.textSecondary }]}>
          {originLabel ?? 'No start point yet. Location is requested once, here — never tracked in the background.'}
        </Text>
        <AppButton
          label={locating ? 'Finding you…' : 'Use my current location'}
          onPress={() => void locate()}
          loading={locating}
          variant="secondary"
          icon={<Icon name="location" size={18} color={t.textPrimary} />}
        />
        {locationError ? (
          <Text style={[styles.hint, { color: t.warning }]} accessibilityLiveRegion="polite">
            {locationError}
          </Text>
        ) : null}

        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Field
              label="Latitude"
              value={manualLat}
              onChangeText={setManualLat}
              keyboardType="numbers-and-punctuation"
              placeholder="12.9716"
              autoCorrect={false}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Field
              label="Longitude"
              value={manualLon}
              onChangeText={setManualLon}
              keyboardType="numbers-and-punctuation"
              placeholder="77.5946"
              autoCorrect={false}
            />
          </View>
        </View>
        <AppButton label="Use these coordinates" onPress={useManualPoint} variant="ghost" />
        {manualError ? (
          <Text style={[styles.hint, { color: t.dangerText }]} accessibilityLiveRegion="polite">
            {manualError}
          </Text>
        ) : null}
      </Card>

      {/* Destination */}
      <Card>
        <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Destination</Text>
        <Field
          label="Search for a place"
          value={searchText}
          onChangeText={(value) => {
            setSearchText(value);
            if (destination && value !== destination.name) setDestination(null);
          }}
          onSubmitEditing={() => void runSearch()}
          returnKeyType="search"
          placeholder="Market, station, hospital…"
          autoCorrect={false}
        />
        <AppButton
          label="Search"
          onPress={() => void runSearch()}
          loading={searching}
          variant="secondary"
          disabled={!status?.geocoding.configured}
          icon={<Icon name="search" size={18} color={t.textPrimary} />}
        />
        {!status?.geocoding.configured && status ? (
          <Text style={[styles.hint, { color: t.textSecondary }]}>
            Destination search needs the same Geoapify key on the server, so it is unavailable until that is set.
          </Text>
        ) : null}
        {searchError ? (
          <Text style={[styles.hint, { color: t.dangerText }]} accessibilityLiveRegion="polite">
            {searchError}
          </Text>
        ) : null}

        {results?.map((item) => (
          <Pressable
            key={item.id}
            onPress={() => chooseDestination(item)}
            accessibilityRole="button"
            accessibilityLabel={`Choose ${item.name}`}
            style={[styles.resultRow, { borderColor: t.separator }]}
          >
            <Icon name="location" size={18} color={t.textSecondary} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.resultName, { color: t.textPrimary }]}>{item.name}</Text>
              {item.formatted ? (
                <Text style={[styles.resultMeta, { color: t.textSecondary }]}>{item.formatted}</Text>
              ) : null}
            </View>
          </Pressable>
        ))}

        {destination ? (
          <View style={[styles.selectedRow, { borderColor: t.separator, backgroundColor: t.surfaceSunken }]}>
            <Icon name="navigation" size={18} color={t.accent} />
            <Text style={[styles.resultName, { color: t.textPrimary, flex: 1 }]}>
              {destination.name} · {destination.latitude.toFixed(5)}, {destination.longitude.toFixed(5)}
            </Text>
          </View>
        ) : null}
      </Card>

      {/* Mode + departure */}
      <Card>
        <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Travel time and mode</Text>
        <View style={styles.chipRow}>
          {(['walk', 'drive'] as TravelMode[]).map((option) => (
            <Pressable
              key={option}
              onPress={() => {
                haptic('select');
                setMode(option);
              }}
              accessibilityRole="button"
              accessibilityState={{ selected: mode === option }}
              style={[
                styles.chip,
                {
                  borderColor: mode === option ? t.accent : t.separator,
                  backgroundColor: mode === option ? t.accentSoft : 'transparent',
                },
              ]}
            >
              <Text style={[styles.chipText, { color: mode === option ? t.accent : t.textSecondary }]}>
                {option === 'walk' ? 'Walking' : 'Driving'}
              </Text>
            </Pressable>
          ))}
        </View>

        <Text style={[styles.muted, { color: t.textSecondary, marginTop: spacing.sm }]}>Depart at</Text>
        <View style={styles.chipRow}>
          {[
            { key: 'now', label: 'Now', choice: { kind: 'now' } as DepartureChoice },
            { key: '30', label: 'In 30 min', choice: { kind: 'preset', minutes: 30 } as DepartureChoice },
            { key: '120', label: 'In 2 hours', choice: { kind: 'preset', minutes: 120 } as DepartureChoice },
            { key: 'custom', label: 'Pick a time', choice: { kind: 'custom', at: new Date() } as DepartureChoice },
          ].map((option) => {
            const active = departure.kind === option.choice.kind;
            return (
              <Pressable
                key={option.key}
                onPress={() => {
                  haptic('select');
                  setDeparture(option.choice);
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                style={[
                  styles.chip,
                  {
                    borderColor: active ? t.accent : t.separator,
                    backgroundColor: active ? t.accentSoft : 'transparent',
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: active ? t.accent : t.textSecondary }]}>
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {departure.kind === 'custom' ? (
          <>
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Field label="Date" value={customDate} onChangeText={setCustomDate} placeholder="2026-10-24" />
              </View>
              <View style={{ flex: 1 }}>
                <Field label="Time (24 h)" value={customTime} onChangeText={setCustomTime} placeholder="21:30" />
              </View>
            </View>
            {departureError ? (
              <Text style={[styles.hint, { color: t.dangerText }]} accessibilityLiveRegion="polite">
                {departureError}
              </Text>
            ) : null}
          </>
        ) : null}

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Opening status is evaluated at this departure time in {status?.defaultTimeZone ?? 'the server time zone'}.
        </Text>
      </Card>

      {/* Route results */}
      {planLoading ? (
        <Card>
          <View style={styles.loadingRow}>
            <ActivityIndicator color={t.accent} />
            <Text style={[styles.muted, { color: t.textSecondary }]}>Calculating real routes…</Text>
          </View>
        </Card>
      ) : null}

      {planError ? (
        <Banner
          tone="error"
          title="Route unavailable"
          actions={<AppButton label="Try again" variant="ghost" onPress={requestRefresh} />}
        >
          {planError}
        </Banner>
      ) : null}

      {!plan && !planLoading && !planError && (!origin || !destination) ? (
        <EmptyState
          title="Choose both ends of the trip"
          text="Set a start point and a destination. No route is estimated until there is a real one to calculate."
        />
      ) : null}

      {plan ? (
        <>
          <RouteMap
            origin={plan.origin}
            destination={plan.destination}
            routes={plan.candidates}
            selectedRouteId={selectedId}
            places={nearby}
            onPickDestination={pickDestinationOnMap}
          />
          {Platform.OS !== 'web' ? (
            <Text style={[styles.hint, { color: t.textSecondary }]}>
              Tap the map to move the destination to a point you choose.
            </Text>
          ) : null}

          <View style={styles.sectionHeader}>
            <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Route options</Text>
            <Pressable
              onPress={requestRefresh}
              accessibilityRole="button"
              accessibilityLabel="Refresh routes"
              style={styles.refresh}
            >
              <Icon name="refresh" size={16} color={t.accent} />
              <Text style={[styles.linkText, { color: t.accent }]}>Refresh</Text>
            </Pressable>
          </View>

          {plan.cached ? (
            <Text style={[styles.hint, { color: t.textSecondary }]}>
              Cached answer from {new Date(plan.generatedAt).toLocaleTimeString()}
              {isStale(plan.generatedAt) ? ' — provider results are reused for a few minutes.' : '.'}
            </Text>
          ) : null}

          {plan.candidates.map((candidate) => (
            <RouteOption
              key={candidate.id}
              candidate={candidate}
              timeZone={plan.departure.timeZone}
              role={candidateRole(candidate.id, plan.selection)}
              active={candidate.id === selectedId}
              onPress={() => {
                haptic('select');
                setSelectedId(candidate.id);
              }}
            />
          ))}

          <RouteComparison plan={plan} />

          {selected ? <SafetyBreakdown candidate={selected} /> : null}

          {/* Nearby places */}
          <Text style={[styles.sectionTitle, { color: t.textPrimary, marginTop: spacing.md }]}>
            Nearby mapped places
          </Text>
          {/*
           * This list is evaluated at departure, while each route option's
           * business evidence is evaluated at that route's own arrival. Without
           * saying so, "open · closes 12:40" here could look like a contradiction
           * of "closes soon after arrival" above.
           */}
          {plan.places.length > 0 ? (
            <Text style={[styles.hint, { color: t.textSecondary }]}>
              Opening status below is as of your departure time (
              {clockIn(plan.departure.at, plan.departure.timeZone)}).
              The route options above are each judged at that route’s own arrival time.
            </Text>
          ) : null}
          {plan.placesError ? (
            <Banner
              tone="warning"
              title="Place data unavailable"
              actions={<AppButton label="Retry place data" variant="ghost" onPress={requestRefresh} />}
            >
              {plan.placesError.message}
              {plan.placesError.retryAfterSeconds
                ? ` The server will allow another attempt in about ${plan.placesError.retryAfterSeconds} s.`
                : ''}
              {plan && plan.candidates.length > 0
                ? ' The routes above are real; only the safety estimate is unavailable.'
                : ''}
            </Banner>
          ) : null}
          {nearby.length === 0 && !plan.placesError ? (
            <Text style={[styles.hint, { color: t.textSecondary }]}>
              OpenStreetMap has no mapped places within the search radius of this route. That is missing data, not
              evidence that the area is empty or unsafe.
            </Text>
          ) : null}
          {nearby.map((place) => (
            <PlaceRow key={place.id} place={place} />
          ))}

          <Text style={[styles.attribution, { color: t.textSecondary }]}>{plan.attribution}</Text>
          {plan.limitations.map((line) => (
            <Text key={line} style={[styles.limitation, { color: t.textSecondary }]}>
              • {line}
            </Text>
          ))}
        </>
      ) : null}
    </Screen>
  );
}

function RouteOption({
  candidate,
  timeZone,
  role,
  active,
  onPress,
}: {
  candidate: RouteCandidate;
  timeZone?: string;
  role: keyof typeof ROLE_LABEL;
  active: boolean;
  onPress: () => void;
}) {
  const t = useTokens();
  const ok = candidate.safety.state === 'ok' && candidate.safety.score !== null;

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${ROLE_LABEL[role]}, ${formatDuration(candidate.timeSeconds)}, ${formatDistance(
        candidate.distanceMeters,
      )}${ok ? `, safety estimate ${candidate.safety.score} out of 100` : ', safety estimate unavailable'}`}
      style={[
        styles.option,
        {
          borderColor: active ? t.accent : t.separator,
          backgroundColor: active ? t.accentSoft : t.surface,
          borderWidth: active ? 2 : StyleSheet.hairlineWidth,
        },
      ]}
    >
      <View style={{ flex: 1 }}>
        <Text style={[styles.optionRole, { color: active ? t.accent : t.textPrimary }]}>{ROLE_LABEL[role]}</Text>
        <Text style={[styles.optionMeta, { color: t.textSecondary }]}>
          {formatDuration(candidate.timeSeconds)} · {formatDistance(candidate.distanceMeters)} ·{' '}
          {candidate.mode === 'walk' ? 'walking' : 'driving'}
          {candidate.arrivalAt ? ` · arrive ~${clockIn(candidate.arrivalAt, timeZone)}` : ''}
        </Text>
        <OptionEvidence candidate={candidate} role={role} />
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        {ok ? (
          <>
            <Text style={[styles.score, { color: t.textPrimary }]}>{candidate.safety.score}</Text>
            <Text style={[styles.optionMeta, { color: t.textSecondary }]}>
              /100 · {candidate.safety.confidence} confidence
            </Text>
          </>
        ) : (
          <Text style={[styles.optionMeta, { color: t.warning, textAlign: 'right', maxWidth: 110 }]}>
            No estimate — too little mapped data
          </Text>
        )}
      </View>
    </Pressable>
  );
}

/**
 * The evidence behind a role, stated without over-claiming.
 *
 * An open-business route is described as "mapped businesses whose published
 * hours cover the arrival time" — never as staffed, busy or safe.
 */
function OptionEvidence({ candidate, role }: { candidate: RouteCandidate; role: keyof typeof ROLE_LABEL }) {
  const t = useTokens();
  const business = candidate.business;
  const emergency = candidate.emergency;

  const lines: string[] = [];
  if (role === 'best-open' && business) {
    lines.push(
      `${business.openOnArrival} of ${business.hoursKnown} mapped place(s) with published hours are reported open at the estimated arrival.`,
    );
    if (business.closingSoon > 0) {
      lines.push(
        `${business.closingSoon} close soon after arrival — the schedule may not cover the whole ${
          candidate.mode === 'walk' ? 'walk' : 'drive'
        }.`,
      );
    }
    if (business.unknownHours > 0) {
      lines.push(`${business.unknownHours} nearby place(s) have no usable published hours (unknown, not closed).`);
    }
  }
  if (role === 'emergency-access' && emergency) {
    lines.push(
      `${emergency.facilities} mapped police/hospital/pharmacy facility(ies) near this route` +
        (emergency.nearestMeters !== null ? `, nearest ${formatDistance(emergency.nearestMeters)} away.` : '.'),
    );
    lines.push('Mapped data only — a missing facility is a mapping gap, not evidence of danger.');
  }

  if (lines.length === 0) return null;
  return (
    <View style={{ marginTop: 2 }}>
      {lines.map((line) => (
        <Text key={line} style={[styles.optionMeta, { color: t.textSecondary }]}>
          {line}
        </Text>
      ))}
    </View>
  );
}

/**
 * How the three options were compared: the ranking rules, the closing-soon
 * window, the sources, when data was retrieved, and what is *not* available
 * (live traffic, vehicle detection).
 */
function RouteComparison({ plan }: { plan: RoutePlan }) {
  const t = useTokens();
  const selection = plan.selection;
  const meta = plan.routeOptions;
  const window = selection.closingSoonMinutes ?? meta?.closingSoonMinutes;
  const traffic = plan.providers.traffic;
  const vehicle = selection.vehicle ?? plan.candidates[0]?.vehicleAccess;

  return (
    <Card>
      <Text style={[styles.cardTitle, { color: t.textPrimary }]}>How these routes were compared</Text>
      {selection.explanation.map((line) => (
        <Text key={line} style={[styles.hint, { color: t.textSecondary }]}>
          {line}
        </Text>
      ))}

      <Text style={[styles.hint, { color: t.textSecondary, marginTop: spacing.xs }]}>
        Ranking v{selection.routeOptionVersion ?? meta?.version ?? '—'} · open-business counts are evaluated at
        each route’s own estimated arrival{window !== undefined ? `, and “closing soon” means within ${window} min` : ''}.
        Sources: Geoapify (routing) and OpenStreetMap community data (places, opening hours)
        {meta
          ? ` · retrieved ${clockIn(meta.dataRetrievedAt, plan.departure.timeZone)} (${plan.departure.timeZone})`
          : ''}.
      </Text>

      {vehicle ? (
        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Vehicle access: {vehicle.routeKind.replace(/-/g, ' ')} · mapped road-access tags:{' '}
          {vehicle.mappedRoadAccess === 'unknown' ? 'unknown' : vehicle.mappedRoadAccess} · live traffic:{' '}
          {vehicle.liveTrafficState === 'available' ? vehicle.liveTraffic : 'not configured'} · nearby emergency
          vehicle detection: none.
        </Text>
      ) : null}

      {(selection.limitations ?? []).map((line) => (
        <Text key={line} style={[styles.limitation, { color: t.textSecondary }]}>
          • {line}
        </Text>
      ))}
      {traffic && !traffic.configured ? (
        <Text style={[styles.limitation, { color: t.textSecondary }]}>
          • No live traffic feed is connected, so current conditions are not claimed.
        </Text>
      ) : null}
    </Card>
  );
}

function SafetyBreakdown({ candidate }: { candidate: RouteCandidate }) {
  const t = useTokens();
  const safety = candidate.safety;
  return (
    <Card>
      <Text style={[styles.cardTitle, { color: t.textPrimary }]}>
        Why this estimate · v{safety.version}
      </Text>
      <Text style={[styles.hint, { color: t.textSecondary }]}>{safety.disclaimer}</Text>
      {safety.components.map((component) => (
        <View key={component.id} style={styles.component}>
          <View style={styles.componentHeader}>
            <Text style={[styles.componentLabel, { color: t.textPrimary }]}>{component.label}</Text>
            <Text style={[styles.componentValue, { color: component.available ? t.textPrimary : t.textSecondary }]}>
              {component.available && component.value !== null
                ? `${Math.round(component.value * 100)}%`
                : 'no data'}
            </Text>
          </View>
          <Text style={[styles.hint, { color: t.textSecondary }]}>{component.explanation}</Text>
          <Text style={[styles.source, { color: t.textSecondary }]}>{component.dataSources.join(' · ')}</Text>
        </View>
      ))}
      <Text style={[styles.hint, { color: t.textSecondary }]}>
        Coverage: {Math.round(safety.coverage.ratio * 100)}% of the route has mapped data (needs{' '}
        {Math.round(safety.coverage.minRequired * 100)}%). Evaluated at {safety.departure.at}.
      </Text>
      {safety.limitations.map((line) => (
        <Text key={line} style={[styles.limitation, { color: t.textSecondary }]}>
          • {line}
        </Text>
      ))}
    </Card>
  );
}

function PlaceRow({ place }: { place: NearbyPlace }) {
  const t = useTokens();
  const tone = openingTone(place.opening?.state ?? 'unknown');
  const icon =
    place.categories.includes('emergency')
      ? place.type.toLowerCase().includes('police')
        ? 'police'
        : 'hospital'
      : place.categories.includes('transit')
        ? 'transit'
        : 'location';

  return (
    <View style={[styles.placeRow, { borderColor: t.separator }]}>
      <Icon name={icon} size={18} color={t.textSecondary} />
      <View style={{ flex: 1 }}>
        <Text style={[styles.resultName, { color: t.textPrimary }]}>
          {place.name ?? 'Unnamed mapped place'} · {place.type}
        </Text>
        <Text style={[styles.resultMeta, { color: t.textSecondary }]}>
          {place.distanceFromRouteMeters !== null
            ? `${formatDistance(place.distanceFromRouteMeters)} from the route`
            : 'distance unknown'}
          {place.openingHours ? ` · published hours: ${place.openingHours}` : ' · no published hours'}
        </Text>
        {place.opening?.state === 'unknown' ? (
          <Text style={[styles.resultMeta, { color: t.textSecondary }]}>{place.opening.reason}</Text>
        ) : null}
        {place.phone ? (
          <Text
            style={[styles.linkText, { color: t.accent }]}
            accessibilityRole="link"
            onPress={() => void Linking.openURL(`tel:${place.phone}`)}
          >
            Call {place.phone}
          </Text>
        ) : null}
      </View>
      <Text style={[styles.opening, { color: tone.color }]}>{tone.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  cardTitle: { fontSize: 15, fontWeight: '700' },
  sectionTitle: { fontSize: 18, fontWeight: '700', letterSpacing: -0.2 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  muted: { fontSize: 13, lineHeight: 19 },
  hint: { fontSize: 12, lineHeight: 17 },
  row: { flexDirection: 'row', gap: spacing.sm },
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.xs },
  chip: {
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 40,
    justifyContent: 'center',
  },
  chipText: { fontSize: 13, fontWeight: '600' },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    minHeight: 48,
  },
  resultName: { fontSize: 14, fontWeight: '600' },
  resultMeta: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  selectedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
  },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  refresh: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 40, paddingHorizontal: 4 },
  linkText: { fontSize: 13, fontWeight: '700' },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderRadius: radius.lg,
    padding: spacing.md,
    minHeight: 72,
  },
  optionRole: { fontSize: 15, fontWeight: '700' },
  optionMeta: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  score: { fontSize: 22, fontWeight: '800' },
  component: { gap: 2, paddingVertical: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'transparent' },
  componentHeader: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.sm },
  componentLabel: { fontSize: 13, fontWeight: '600', flex: 1 },
  componentValue: { fontSize: 13, fontWeight: '700' },
  source: { fontSize: 11, fontStyle: 'italic', marginTop: 1 },
  placeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingVertical: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  opening: { fontSize: 11, fontWeight: '700', maxWidth: 84, textAlign: 'right' },
  attribution: { fontSize: 11, lineHeight: 16, marginTop: spacing.sm },
  limitation: { fontSize: 11, lineHeight: 16 },
});
