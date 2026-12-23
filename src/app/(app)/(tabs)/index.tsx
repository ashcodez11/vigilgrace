/**
 * Safety Dashboard — Apple-inspired executive safety interface.
 * Features:
 * - Refined greeting & on-device privacy guarantee
 * - Prominent manual SOS control (with synchronous instant-tap & safe cancel)
 * - Honest protection telemetry matrix (Location, Shake, Voice, Cryptography)
 * - Emergency contact shortcuts
 * - Safe-location discovery preview
 * - Genuine recent incident history (rendered only when real data exists)
 */

import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import type { GeoLocationFix } from '@/core/types';
import {
    ACOUSTIC_PRESETS,
    DEFAULT_ACOUSTIC_CONFIG,
    type DistressEvent,
} from '@/core/voice/acoustic-analyzer';
import { useShakeMonitor } from '@/hooks/use-shake-monitor';
import { useSosController } from '@/hooks/use-sos-controller';
import { useVoiceMonitor } from '@/hooks/use-voice-monitor';
import {
    buildOsmPreviewUrl,
    buildShareLink,
    checkLocationPermission,
    getCurrentFix,
    openInMaps,
    requestLocationPermission,
} from '@/services/location';
import { discoverSafeLocations, formatDistance, type SafeLocation } from '@/services/safe-locations';
import { useAuthStore } from '@/state/auth-store';
import { useContactsStore } from '@/state/contacts-store';
import { useHistoryStore } from '@/state/history-store';
import { useSettingsStore } from '@/state/settings-store';
import { useSosStore } from '@/state/sos-store';
import { useVoiceLogStore } from '@/state/voice-log-store';
import { describePendingIncident } from '@/core/sos/pending-incidents';
import { ConnectionBanner } from '@/ui/vigil/ConnectionBanner';
import { openDialer, openSmsComposer } from '@/services/dialer';
import { AppButton, Banner, Card, Row, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { SosButton, type SosMode } from '@/ui/vigil/SosButton';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { useTokens } from '@/ui/vigil/use-tokens';
import { VigilImage } from '@/ui/vigil/VigilImage';

const VOICE_CORROBORATION_WINDOW_MS = 15000;

export default function DashboardScreen() {
  const t = useTokens();
  const { state, trigger, cancel, confirmNow, retry, reset, evidenceRecording } = useSosController();
  // Incidents recovered from a previous process: surfaced, never auto-sent.
  const recovered = useSosStore((s) => s.recovered);
  const dismissRecovered = useSosStore((s) => s.dismissRecovered);
  const contacts = useContactsStore((s) => s.contacts);
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);
  const alerts = useHistoryStore((s) => s.alerts);
  const refreshHistory = useHistoryStore((s) => s.refresh);

  const voiceEnabled = useSettingsStore((s) => s.voiceEnabled);
  const voiceSensitivity = useSettingsStore((s) => s.voiceSensitivity);
  const voiceRequireCorroboration = useSettingsStore((s) => s.voiceRequireCorroboration);
  const voiceKeywords = useSettingsStore((s) => s.voiceKeywords);

  const voiceConfig = useMemo(
    () => ({
      ...ACOUSTIC_PRESETS[voiceSensitivity],
      enabled: voiceEnabled,
      cooldownMs: DEFAULT_ACOUSTIC_CONFIG.cooldownMs,
      requireCorroboration: voiceRequireCorroboration,
      keywords: voiceKeywords,
    }),
    [voiceSensitivity, voiceEnabled, voiceRequireCorroboration, voiceKeywords],
  );

  const shakeEnabled = useSettingsStore((s) => s.shakeEnabled);
  const countdownSeconds = useSettingsStore((s) => s.countdownSeconds);

  const lastShakeAt = useRef<number | null>(null);
  const [pendingVoice, setPendingVoice] = useState<DistressEvent | null>(null);

  const shake = useShakeMonitor((source) => {
    lastShakeAt.current = Date.now();
    trigger(source);
  });

  const onVoiceEvent = useCallback(
    (event: DistressEvent) => {
      useVoiceLogStore.getState().push(event);
      const corroboratedByShake =
        lastShakeAt.current !== null && Date.now() - lastShakeAt.current < VOICE_CORROBORATION_WINDOW_MS;
      if (!voiceConfig.requireCorroboration && event.highConfidence) {
        trigger('voice');
        return;
      }
      if (corroboratedByShake) {
        trigger('voice');
        return;
      }
      setPendingVoice(event);
    },
    [trigger, voiceConfig.requireCorroboration],
  );

  const voice = useVoiceMonitor(voiceConfig, onVoiceEvent);

  // Live location
  const [location, setLocation] = useState<GeoLocationFix | null>(null);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationBusy, setLocationBusy] = useState(false);

  // Safe locations preview
  const [nearestSafeLocation, setNearestSafeLocation] = useState<SafeLocation | null>(null);

  const refreshLocation = useCallback(async (ask: boolean) => {
    setLocationBusy(true);
    setLocationError(null);
    try {
      const permission = ask ? await requestLocationPermission() : await checkLocationPermission();
      if (!permission.granted) {
        setLocationError('Location permission denied — alerts will be sent without coordinates.');
        setLocation(null);
        return;
      }
      const fix = await getCurrentFix();
      if (!fix) {
        setLocationError('No GPS location fix available yet.');
        return;
      }
      setLocation(fix);

      // Discover nearest safe haven
      const discovery = await discoverSafeLocations(fix, { limit: 1 });
      if (discovery.locations.length > 0) {
        setNearestSafeLocation(discovery.locations[0] ?? null);
      }
    } finally {
      setLocationBusy(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshLocation(false);
    }, 0);
    return () => clearTimeout(timer);
  }, [refreshLocation]);

  useEffect(() => {
    if (token) {
      void refreshHistory(token);
    }
  }, [token, refreshHistory]);

  const verifiedContacts = contacts.filter((c) => c.verified);
  const verifiedCount = verifiedContacts.length;
  /**
   * Who to offer for a direct message when server delivery failed. Prefers a
   * verified contact; falls back to any saved number, because a phone's own SMS
   * app does not require VigilGrace verification to work.
   */
  const manualFallbackContact = verifiedContacts[0] ?? contacts[0] ?? null;

  // Countdown timer calculation
  const [countdownLeft, setCountdownLeft] = useState(0);
  useEffect(() => {
    if (state.status !== 'countdown' || !state.countdownEndsAt) return undefined;
    const endsAt = state.countdownEndsAt;
    const tick = () => setCountdownLeft(Math.max(0, Math.ceil((endsAt - Date.now()) / 1000)));
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 250);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [state.status, state.countdownEndsAt]);

  const previewUrl = useMemo(
    () => (location ? buildOsmPreviewUrl(location, 640, 280) : null),
    [location],
  );
  const shareLink = location ? buildShareLink(location) : null;

  // Map state to SOS button mode
  const sosMode: SosMode =
    state.status === 'countdown'
      ? 'countdown'
      : state.status === 'sending' || state.status === 'retrying'
        ? 'sending'
        : 'ready';

  const mock = state.report?.deliveryMode === 'mock';
  const deliveredCount =
    state.report?.results.filter((r) => ['delivered', 'simulated', 'sent'].includes(r.state)).length ??
    0;

  // Time-based greeting
  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour < 12) return 'Good morning';
    if (hour < 17) return 'Good afternoon';
    return 'Good evening';
  }, []);

  return (
    <Screen>
      {/* Refined Header Greeting & Status */}
      <View style={styles.headerRow}>
        <View style={styles.greetingBlock}>
          <Text style={[styles.greetingText, { color: t.textSecondary }]}>
            {user?.name ? `${greeting}, ${user.name}` : greeting}
          </Text>
          <Text style={[styles.brandTitle, { color: t.textPrimary }]}>VigilGrace</Text>
        </View>

        <Pressable
          onPress={() => router.push('/(app)/profile')}
          accessibilityRole="button"
          accessibilityLabel="Open user profile"
          style={[styles.profileButton, { backgroundColor: t.surface, borderColor: t.separator }]}
        >
          <Icon name="profile" size={20} color={t.accent} strokeWidth={1.8} />
        </Pressable>
      </View>

      {/* Privacy & Protection Guarantee Pill */}
      <View style={[styles.protectionPill, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
        <Icon name="lock" size={14} color={t.success} strokeWidth={2} />
        <Text style={[styles.protectionText, { color: t.textPrimary }]}>
          Post-Quantum sealed alert · {countdownSeconds}s countdown · On-device
        </Text>
      </View>

      {/* Primary SOS Action Center */}
      <Card style={styles.sosCard}>
        <View style={styles.sosButtonContainer}>
          <SosButton
            mode={sosMode}
            secondsLeft={countdownLeft}
            onPress={() => {
              if (state.status === 'countdown') {
                cancel();
              } else if (state.status !== 'sending' && state.status !== 'retrying') {
                trigger('manual');
              }
            }}
          />
        </View>

        {evidenceRecording ? (
          <View style={[styles.recordingIndicator, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <View style={[styles.recordingDot, { backgroundColor: t.emergency }]} />
            <Text style={[styles.recordingText, { color: t.emergency }]}>
              Recording consented audio evidence clip (metadata on-device)
            </Text>
          </View>
        ) : null}

        {state.status === 'countdown' ? (
          <View style={styles.countdownActions}>
            <AppButton
              label="CANCEL SOS"
              variant="secondary"
              onPress={cancel}
              style={{ flex: 1 }}
              large
            />
            <AppButton
              label="SEND NOW"
              variant="danger"
              onPress={confirmNow}
              style={{ flex: 1 }}
              large
            />
          </View>
        ) : null}

        {state.status === 'delivered' ? (
          <Banner
            tone={mock ? 'warning' : 'success'}
            title={mock ? 'SOS recorded — Simulated Delivery' : 'SOS Dispatched'}
            actions={<AppButton label="Dismiss" variant="ghost" onPress={reset} />}
          >
            {mock
              ? `Backend accepted the alert in mock test mode and simulated delivery to ${deliveredCount} contact(s). No cellular SMS or calls were placed.`
              : `The backend dispatched the alert to ${deliveredCount} contact(s). The carrier accepted it; delivery to handset is dependent on cellular network.`}
          </Banner>
        ) : null}

        {state.status === 'failed' ? (
          <Banner
            tone="error"
            title="SOS Delivery Failed"
            actions={
              <View style={styles.bannerActions}>
                <AppButton label="Retry Alert" variant="danger" onPress={retry} style={{ flex: 1 }} />
                <AppButton label="Dismiss" variant="secondary" onPress={reset} style={{ flex: 1 }} />
              </View>
            }
          >
            {state.lastError ?? 'Could not dispatch alert.'}
            {'\n'}
            {state.report
              ? 'Retry re-attempts delivery only to contacts who were not already reached.'
              : 'Alert record was not completed; re-attempting will not send duplicates.'}
            {'\n\n'}
            {/* Direct fallback: when the backend or the network is gone, retrying
                cannot succeed. Opening the device SMS composer is the path that
                still works — it is the phone's own radio, not VigilGrace. */}
            {manualFallbackContact ? (
              <>
                <Text
                  style={{ color: t.accent, fontWeight: '700' }}
                  onPress={() => {
                    haptic('tap');
                    void openSmsComposer(
                      manualFallbackContact.phone,
                      'EMERGENCY: I need help. This is a message from VigilGrace.',
                      { alertId: state.alertId },
                    );
                  }}
                >
                  Text {manualFallbackContact.name} from this phone →
                </Text>
                {'\n'}
                <Text style={{ color: t.textSecondary, fontSize: 12.5, lineHeight: 17 }}>
                  Opens your phone’s own messaging app with a draft. VigilGrace cannot confirm whether
                  you send it or whether it is received.
                </Text>
              </>
            ) : (
              <Text style={{ color: t.textSecondary, fontSize: 12.5, lineHeight: 17 }}>
                No verified contact is available to text directly. Use your phone’s dialer to call
                emergency services.
              </Text>
            )}
          </Banner>
        ) : null}

        {state.status === 'cancelled' ? (
          <Banner
            tone="info"
            title="SOS Cancelled"
            actions={<AppButton label="OK" variant="ghost" onPress={reset} />}
          >
            The emergency countdown was cancelled. No alert was dispatched to your contacts.
          </Banner>
        ) : null}
      </Card>

      <ConnectionBanner compact />

      {/* An emergency from an earlier session that never reached the backend. */}
      {recovered.length > 0 && state.status === 'idle' ? (
        <Banner
          tone="warning"
          title={
            recovered.length === 1
              ? 'Unfinished emergency found'
              : `${recovered.length} unfinished emergencies found`
          }
        >
          {recovered.map((incident) => (
            <View key={incident.alertId} style={styles.recoveredRow}>
              <Text style={{ color: t.textSecondary, flex: 1, fontSize: 12.5, lineHeight: 17 }}>
                {describePendingIncident(incident)}
              </Text>
              <AppButton
                label="Acknowledge"
                variant="ghost"
                onPress={() => void dismissRecovered(incident.alertId)}
              />
            </View>
          ))}
          <Text style={{ color: t.textSecondary, fontSize: 12.5, lineHeight: 17 }}>
            Raising a new SOS is always available from the button above. Stored incidents are never
            re-sent automatically, because a provider may already have received them.
          </Text>
        </Banner>
      ) : null}

      {/* Verified Contacts Notice if 0 */}
      {verifiedCount === 0 ? (
        <Banner tone="warning" title="No Verified Contacts">
          Add and verify at least one emergency contact so your SOS can be delivered.{' '}
          <Text
            style={{ color: t.accent, fontWeight: '700' }}
            onPress={() => router.push('/contacts')}
          >
            Configure contacts →
          </Text>
        </Banner>
      ) : (
        /* Emergency Contact Quick Access Bar */
        <Card>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderLeft}>
              <Icon name="contacts" size={17} color={t.accent} strokeWidth={2} />
              <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Emergency Contacts</Text>
            </View>
            <StatusChip label={`${verifiedCount} Verified`} tone="success" />
          </View>

          <View style={styles.contactsShortcutRow}>
            {verifiedContacts.slice(0, 3).map((c) => (
              <Pressable
                key={c.id}
                onPress={() => {
                  haptic('tap');
                  // Opens the dialer; it does not place or confirm a call.
                  void openDialer(c.phone, { alertId: state.alertId });
                }}
                accessibilityRole="button"
                accessibilityLabel={`Call emergency contact ${c.name}`}
                style={[styles.contactPill, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}
              >
                <Icon name="phone" size={13} color={t.accent} strokeWidth={2} />
                <Text style={[styles.contactName, { color: t.textPrimary }]} numberOfLines={1}>
                  {c.name}
                </Text>
              </Pressable>
            ))}
            <Pressable
              onPress={() => router.push('/contacts')}
              accessibilityRole="button"
              accessibilityLabel="View all contacts"
              style={[styles.contactPill, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}
            >
              <Text style={[styles.contactMore, { color: t.accent }]}>All ({contacts.length}) →</Text>
            </Pressable>
          </View>
        </Card>
      )}

      {/* Distress Corroboration Card if Triggered */}
      {pendingVoice ? (
        <Card style={{ borderColor: t.warning }}>
          <View style={styles.cardHeader}>
            <Text style={[styles.cardTitle, { color: t.warning }]}>Possible Distress Detected</Text>
            <Icon name="warning" size={18} color={t.warning} strokeWidth={2} />
          </View>
          <Text style={[styles.promptBody, { color: t.textPrimary }]}>
            Acoustic confidence {(pendingVoice.confidence * 100).toFixed(0)}% at{' '}
            {pendingVoice.dbfs.toFixed(0)} dBFS{pendingVoice.voiced ? ' (speech-like)' : ''}. Corroboration is
            required before sending an alert.
          </Text>
          <View style={styles.promptActions}>
            <AppButton
              label="Send SOS Now"
              variant="danger"
              onPress={() => {
                setPendingVoice(null);
                trigger('voice');
              }}
              style={{ flex: 1 }}
            />
            <AppButton
              label="Dismiss"
              variant="secondary"
              onPress={() => setPendingVoice(null)}
              style={{ flex: 1 }}
            />
          </View>
        </Card>
      ) : null}

      {/* Emergency help: government helplines, reachable without an account. */}
      <Pressable
        onPress={() => router.push('/(app)/support' as any)}
        accessibilityRole="button"
        accessibilityLabel="Emergency help — official helplines including 112, 181 and 1091"
        accessibilityHint="Opens the offline list of government helplines. No account needed."
        style={[styles.helpCard, { backgroundColor: t.surface, borderColor: t.emergency }]}
      >
        <View style={styles.helpIconWrap}>
          <Icon name="phone" size={20} color={t.emergency} strokeWidth={2} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Emergency help & helplines</Text>
          <Text style={[styles.tileSub, { color: t.textSecondary }]}>
            112 · 181 · 1091 · 1098 · 1930 — official numbers and websites, available offline
          </Text>
        </View>
        <Text style={[styles.cardLink, { color: t.accent }]}>Open →</Text>
      </Pressable>

      {/* Honest Protection Telemetry Matrix (2x2 Grid) */}
      <View style={styles.telemetryGrid}>
        <Pressable
          onPress={() => router.push('/(app)/motion')}
          style={[styles.telemetryTile, { backgroundColor: t.surface, borderColor: t.separator }]}
        >
          <View style={styles.tileHeader}>
            <Icon name="activity" size={16} color={shakeEnabled ? t.success : t.textSecondary} strokeWidth={2} />
            <Text style={[styles.tileStatus, { color: shakeEnabled ? t.success : t.textSecondary }]}>
              {shakeEnabled ? 'Active' : 'Off'}
            </Text>
          </View>
          <Text style={[styles.tileLabel, { color: t.textPrimary }]}>Shake to SOS</Text>
          <Text style={[styles.tileSub, { color: t.textSecondary }]}>
            {shakeEnabled ? `${shake.status}` : 'Disabled in Settings'}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => router.push('/(app)/voice')}
          style={[styles.telemetryTile, { backgroundColor: t.surface, borderColor: t.separator }]}
        >
          <View style={styles.tileHeader}>
            <Icon name="warning" size={16} color={voiceEnabled ? t.success : t.textSecondary} strokeWidth={2} />
            <Text style={[styles.tileStatus, { color: voiceEnabled ? t.success : t.textSecondary }]}>
              {voiceEnabled ? 'Active' : 'Off'}
            </Text>
          </View>
          <Text style={[styles.tileLabel, { color: t.textPrimary }]}>Voice Distress</Text>
          <Text style={[styles.tileSub, { color: t.textSecondary }]}>
            {voiceEnabled ? `${voice.status} (${voiceConfig.requireCorroboration ? 'Corroborated' : 'Direct'})` : 'Disabled in Settings'}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => void refreshLocation(true)}
          style={[styles.telemetryTile, { backgroundColor: t.surface, borderColor: t.separator }]}
        >
          <View style={styles.tileHeader}>
            <Icon name="location" size={16} color={location ? t.success : t.warning} strokeWidth={2} />
            <Text style={[styles.tileStatus, { color: location ? t.success : t.warning }]}>
              {location ? 'Acquired' : 'Idle'}
            </Text>
          </View>
          <Text style={[styles.tileLabel, { color: t.textPrimary }]}>GPS Precision</Text>
          <Text style={[styles.tileSub, { color: t.textSecondary }]}>
            {location?.accuracyMeters ? `±${Math.round(location.accuracyMeters)} m` : 'Tap to refresh'}
          </Text>
        </Pressable>

        <Pressable
          onPress={() => router.push('/(app)/security')}
          style={[styles.telemetryTile, { backgroundColor: t.surface, borderColor: t.separator }]}
        >
          <View style={styles.tileHeader}>
            <Icon name="lock" size={16} color={t.accent} strokeWidth={2} />
            <Text style={[styles.tileStatus, { color: t.accent }]}>FIPS 203/204</Text>
          </View>
          <Text style={[styles.tileLabel, { color: t.textPrimary }]}>Crypto Engine</Text>
          <Text style={[styles.tileSub, { color: t.textSecondary }]}>ML-KEM + ML-DSA</Text>
        </Pressable>
      </View>

      {/* Safe-Location Discovery Spotlight */}
      <Card>
        <View style={styles.cardHeader}>
          <View style={styles.cardHeaderLeft}>
            <Icon name="hospital" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Nearby Emergency Facility</Text>
          </View>
          <Pressable
            onPress={() => router.push('/(app)/safe-locations' as any)}
            accessibilityRole="button"
            accessibilityLabel="View all nearby safe locations"
          >
            <Text style={[styles.cardLink, { color: t.accent }]}>Discover all →</Text>
          </Pressable>
        </View>

        {nearestSafeLocation ? (
          <View style={[styles.safeHavenSnippet, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <View style={styles.safeHavenInfo}>
              <Text style={[styles.safeHavenName, { color: t.textPrimary }]} numberOfLines={1}>
                {nearestSafeLocation.name}
              </Text>
              <Text style={[styles.safeHavenMeta, { color: t.textSecondary }]}>
                {formatDistance(nearestSafeLocation.distanceMeters)} away · {nearestSafeLocation.category.toUpperCase()}
                {nearestSafeLocation.is24x7 ? ' · 24/7 Open' : ''}
                {' · OpenStreetMap data, not verified'}
              </Text>
            </View>

            <AppButton
              label="Directions"
              variant="secondary"
              onPress={() => {
                const url = `https://maps.google.com/?q=${nearestSafeLocation.latitude},${nearestSafeLocation.longitude}`;
                void Linking.openURL(url);
              }}
            />
          </View>
        ) : (
          <Text style={[styles.muted, { color: t.textSecondary }]}>
            {location
              ? 'Finding nearby emergency facilities (OpenStreetMap)…'
              : 'Acquire GPS location to discover nearby police stations, ERs, and pharmacies.'}
          </Text>
        )}
      </Card>

      {/* Route planning spotlight */}
      <Card>
        <View style={styles.cardHeader}>
          <View style={styles.cardHeaderLeft}>
            <Icon name="navigation" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Safe Routes & Nearby Places</Text>
          </View>
        </View>
        <Text style={[styles.muted, { color: t.textSecondary }]}>
          Compare the fastest route with a mapped-data safety estimate, choose walking or driving, and plan for a
          specific departure time.
        </Text>
        <AppButton
          label="Plan a safe route"
          variant="secondary"
          onPress={() => router.push('/(app)/safe-routes' as any)}
        />
      </Card>

      {/* Live Location Preview Map */}
      <Card>
        <View style={styles.cardHeader}>
          <View style={styles.cardHeaderLeft}>
            <Icon name="location" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Live Location Preview</Text>
          </View>
          <StatusChip status={location ? 'verified' : 'unverified'} label={location ? 'Acquired' : 'Idle'} />
        </View>

        {previewUrl ? (
          <Pressable onPress={() => location && void openInMaps(location)}>
            <VigilImage
              source={previewUrl}
              aspectRatio={16 / 7}
              accessibilityLabel="OpenStreetMap preview of your acquired GPS coordinates"
            />
          </Pressable>
        ) : (
          <Text style={[styles.muted, { color: t.textSecondary }]}>
            {locationError ?? 'Location not acquired. Tap refresh to request satellite coordinates.'}
          </Text>
        )}

        {location ? (
          <View style={styles.coordinatesBlock}>
            <Row
              label="Coordinates"
              value={`${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}`}
            />
            <Row
              label="Accuracy"
              value={location.accuracyMeters ? `±${Math.round(location.accuracyMeters)} m` : 'approximate'}
            />
          </View>
        ) : null}

        <View style={styles.rowActions}>
          <AppButton
            label={locationBusy ? 'Locating…' : 'Refresh GPS'}
            variant="secondary"
            loading={locationBusy}
            onPress={() => void refreshLocation(true)}
            style={{ flex: 1 }}
          />
          <AppButton
            label="Copy Link"
            variant="secondary"
            disabled={!shareLink}
            onPress={() => shareLink && void Clipboard.setStringAsync(shareLink)}
            style={{ flex: 1 }}
          />
          <AppButton
            label="Open Maps"
            variant="secondary"
            disabled={!location}
            onPress={() => location && void openInMaps(location)}
            style={{ flex: 1 }}
          />
        </View>
      </Card>

      {/* Recent Activity — Rendered ONLY when actual alerts exist */}
      {alerts && alerts.length > 0 ? (
        <Card>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderLeft}>
              <Icon name="history" size={18} color={t.accent} strokeWidth={2} />
              <Text style={[styles.cardTitle, { color: t.textPrimary }]}>Recent Activity</Text>
            </View>
            <Pressable onPress={() => router.push('/history')}>
              <Text style={[styles.cardLink, { color: t.accent }]}>View history →</Text>
            </Pressable>
          </View>

          {alerts.slice(0, 2).map((alert) => (
            <View
              key={alert.id}
              style={[styles.historySnippet, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}
            >
              <View style={styles.historySnippetHeader}>
                <Text style={[styles.historyDate, { color: t.textPrimary }]}>
                  {new Date(alert.createdAt).toLocaleDateString()} at{' '}
                  {new Date(alert.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </Text>
                <StatusChip
                  status={alert.status}
                  label={alert.deliveryMode === 'mock' ? `Simulated (${alert.status})` : alert.status}
                />
              </View>
              <Text style={[styles.historyTrigger, { color: t.textSecondary }]}>
                Trigger: {alert.trigger} · {alert.location ? 'GPS Included' : 'No coordinates'}
              </Text>
            </View>
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  recoveredRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginBottom: spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.xs,
  },
  greetingBlock: {
    gap: 2,
  },
  greetingText: {
    fontSize: 13,
    fontWeight: '500',
    letterSpacing: 0.1,
  },
  brandTitle: {
    fontSize: 28,
    fontWeight: '700',
    letterSpacing: -0.5,
  },
  profileButton: {
    width: 40,
    height: 40,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  protectionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    alignSelf: 'flex-start',
    marginBottom: spacing.xs,
  },
  protectionText: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  sosCard: {
    alignItems: 'center',
    paddingVertical: spacing.lg,
  },
  sosButtonContainer: {
    marginVertical: spacing.sm,
  },
  recordingIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: spacing.sm,
  },
  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  recordingText: {
    fontSize: 12,
    fontWeight: '600',
  },
  countdownActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    width: '100%',
    marginTop: spacing.md,
  },
  bannerActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cardHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  cardLink: {
    fontSize: 13,
    fontWeight: '600',
  },
  contactsShortcutRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs + 2,
    marginTop: 4,
  },
  contactPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  contactName: {
    fontSize: 13,
    fontWeight: '600',
    maxWidth: 120,
  },
  contactMore: {
    fontSize: 13,
    fontWeight: '600',
  },
  helpCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.sm,
  },
  helpIconWrap: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  telemetryGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  telemetryTile: {
    width: '48%',
    flexGrow: 1,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: 4,
  },
  tileHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  tileStatus: {
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  tileLabel: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 4,
  },
  tileSub: {
    fontSize: 12,
    lineHeight: 16,
  },
  safeHavenSnippet: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: spacing.sm + 2,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
  },
  safeHavenInfo: {
    flex: 1,
    gap: 2,
  },
  safeHavenName: {
    fontSize: 14,
    fontWeight: '700',
  },
  safeHavenMeta: {
    fontSize: 12,
  },
  coordinatesBlock: {
    gap: 2,
    marginTop: 4,
  },
  rowActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: 4,
  },
  muted: {
    fontSize: 13,
    lineHeight: 18,
  },
  promptBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  promptActions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  historySnippet: {
    padding: spacing.sm + 2,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
    marginTop: 6,
  },
  historySnippetHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  historyDate: {
    fontSize: 13,
    fontWeight: '600',
  },
  historyTrigger: {
    fontSize: 12,
  },
});
