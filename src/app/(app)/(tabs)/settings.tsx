/**
 * Settings Screen — Apple-inspired preferences & diagnostics suite.
 * Features:
 * - Settled brand theme selector (Ivory Rose & Black Cherry) with live swatches
 * - Countdown stepper with haptic feedback
 * - Background & sensor trigger toggles
 * - Quick sub-screen links (Motion, Voice, Security, Profile, Safe Locations)
 * - Backend base URL diagnostics and live health checks
 * - Session termination guard
 */

import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useAuthStore } from '@/state/auth-store';
import { useSettingsStore } from '@/state/settings-store';
import { getApiTarget, setApiBaseUrlOverride, type ApiTargetInfo } from '@/services/api';
import { failureLabel } from '@/services/connection';
import { useConnectionStore } from '@/state/connection-store';
import { AppButton, Banner, Card, Field, Screen, ToggleRow } from '@/ui/components';
import { ConnectionBanner } from '@/ui/vigil/ConnectionBanner';
import { SyncStatusLine } from '@/ui/vigil/SyncStatusLine';
import { themes, useTheme, type ThemeId } from '@/ui/theme-context';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { useTokens } from '@/ui/vigil/use-tokens';

export default function SettingsScreen() {
  const t = useTokens();
  const { themeId, setThemeId } = useTheme();
  const settings = useSettingsStore();
  const logout = useAuthStore((s) => s.logout);
  const [apiOverride, setApiOverride] = useState('');
  const [apiStatus, setApiStatus] = useState<string | null>(null);
  const [apiTarget, setApiTarget] = useState<ApiTargetInfo | null>(null);
  const { refresh: refreshConnection, status: connectionStatus } = useConnectionStore();
  const testing = connectionStatus === 'checking';

  const refreshApiTarget = async () => {
    try {
      setApiTarget(await getApiTarget());
    } catch {
      setApiTarget(null);
    }
  };

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const target = await getApiTarget();
        if (mounted) setApiTarget(target);
      } catch {
        if (mounted) setApiTarget(null);
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const saveApiOverride = async () => {
    haptic('tap');
    await setApiBaseUrlOverride(apiOverride.trim() ? apiOverride.trim() : null);
    await refreshApiTarget();
    setApiStatus('Saved. The next request uses the address shown above.');
  };

  const testConnection = async () => {
    haptic('tap');
    setApiStatus(null);
    // Probes every candidate address in order — the configured one, the last
    // address that actually answered, and the dev-server host — so a router that
    // handed out a new LAN IP recovers without the user retyping anything.
    const result = await refreshConnection();
    if (!result) {
      setApiStatus('Connection check failed unexpectedly. Press Test Connection to retry.');
      haptic('warning');
      return;
    }
    if (result.ok) {
      const sms =
        result.health?.smsProvider === 'unknown'
          ? 'SMS provider NOT configured (codes refused with 503)'
          : `SMS provider: ${result.health?.smsProvider ?? 'unknown'}`;
      const moved =
        result.baseUrl !== result.target.baseUrl
          ? ` It answered on ${result.baseUrl}, which differs from the configured address — use the “Use this address” button above to switch.`
          : '';
      setApiStatus(
        `Connected — ${result.health?.name ?? 'backend'} v${result.health?.version ?? '?'} ` +
          `in ${result.latencyMs ?? '?'} ms. ${sms}.${moved}`,
      );
      haptic('success');
    } else {
      const first = result.diagnosis[0] ?? 'The backend did not answer.';
      setApiStatus(`Unreachable (${failureLabel(result.failure)}). ${first}`);
      haptic('warning');
    }
    void refreshApiTarget();
  };

  return (
    <Screen
      title="Settings"
      subtitle="Theme preferences, emergency triggers, and network diagnostics"
    >
      {/* Visual Identity & Theme Selector */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="sun" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Appearance & Theme</Text>
        </View>

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Curated Apple-inspired palette: Burgundy + Muted Rose + Warm Ivory, supported by Deep Charcoal.
        </Text>

        <View style={styles.themeGrid}>
          {/* Primary Settled Brand Themes */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Select Black Cherry Dark Theme"
            onPress={() => {
              haptic('select');
              setThemeId('black-cherry');
            }}
            style={[
              styles.themeCard,
              {
                backgroundColor: '#1C0B12',
                borderColor: themeId === 'black-cherry' ? t.accent : t.separator,
                borderWidth: themeId === 'black-cherry' ? 2 : StyleSheet.hairlineWidth,
              },
            ]}
          >
            <View style={styles.themeColorDots}>
              <View style={[styles.dot, { backgroundColor: '#5A1F2E' }]} />
              <View style={[styles.dot, { backgroundColor: '#B9857C' }]} />
              <View style={[styles.dot, { backgroundColor: '#EFE1CE' }]} />
            </View>
            <Text style={[styles.themeTitle, { color: '#EFE1CE' }]}>Black Cherry</Text>
            <Text style={[styles.themeSubtitle, { color: '#D8B8BE' }]}>Deep Charcoal Dark</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Select Ivory Rose Light Theme"
            onPress={() => {
              haptic('select');
              setThemeId('ivory-rose');
            }}
            style={[
              styles.themeCard,
              {
                backgroundColor: '#F6F2EF',
                borderColor: themeId === 'ivory-rose' ? t.accent : t.separator,
                borderWidth: themeId === 'ivory-rose' ? 2 : StyleSheet.hairlineWidth,
              },
            ]}
          >
            <View style={styles.themeColorDots}>
              <View style={[styles.dot, { backgroundColor: '#5A1F2E' }]} />
              <View style={[styles.dot, { backgroundColor: '#D8B8BE' }]} />
              <View style={[styles.dot, { backgroundColor: '#FFFFFF' }]} />
            </View>
            <Text style={[styles.themeTitle, { color: '#3F383D' }]}>Ivory Rose</Text>
            <Text style={[styles.themeSubtitle, { color: '#6B4A5E' }]}>Warm Ivory Light</Text>
          </Pressable>
        </View>

        {/* Legacy / Alternate Themes Picker */}
        <View style={styles.legacyThemesRow}>
          {(['gothic-noir', 'soft-girl'] as ThemeId[]).map((id) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityLabel={`Select ${themes[id].name}`}
              style={[
                styles.legacyThemeBtn,
                {
                  backgroundColor: themeId === id ? t.accent : t.surfaceSunken,
                  borderColor: t.separator,
                },
              ]}
              onPress={() => {
                haptic('select');
                setThemeId(id);
              }}
            >
              <Text
                style={[
                  styles.legacyThemeText,
                  { color: themeId === id ? t.textOnAccent : t.textSecondary },
                ]}
              >
                {themes[id].name}
              </Text>
            </Pressable>
          ))}
        </View>

        <AppButton
          label="Design System Tokens Preview"
          variant="ghost"
          icon={<Icon name="sliders" size={15} color={t.accent} strokeWidth={2} />}
          onPress={() => router.push('/(app)/design-system')}
        />
      </Card>

      {/* SOS Behaviour & Countdown Control */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="shield-alert" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>SOS Dispatch Configuration</Text>
        </View>

        <View style={styles.stepperContainer}>
          <Text style={[styles.label, { color: t.textPrimary }]}>
            Countdown Window:{' '}
            <Text style={{ color: t.accent, fontWeight: '700' }}>
              {settings.countdownSeconds === 0 ? 'Instant (0s)' : `${settings.countdownSeconds} seconds`}
            </Text>
          </Text>

          <View style={styles.stepperRow}>
            <AppButton
              label="−5s"
              variant="secondary"
              onPress={() => {
                haptic('select');
                settings.setCountdownSeconds(settings.countdownSeconds - 5);
              }}
            />
            <AppButton
              label="−1s"
              variant="secondary"
              onPress={() => {
                haptic('select');
                settings.setCountdownSeconds(settings.countdownSeconds - 1);
              }}
            />
            <AppButton
              label="+1s"
              variant="secondary"
              onPress={() => {
                haptic('select');
                settings.setCountdownSeconds(settings.countdownSeconds + 1);
              }}
            />
            <AppButton
              label="+5s"
              variant="secondary"
              onPress={() => {
                haptic('select');
                settings.setCountdownSeconds(settings.countdownSeconds + 5);
              }}
            />
          </View>
        </View>

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          A countdown window gives you time to cancel accidental presses before emergency dispatch occurs.
          Setting to 0 dispatches immediately.
        </Text>

        <ToggleRow
          label="Evidence Audio Recording"
          description="Records an on-device clip during active SOS (requires microphone permission). Only cryptographic SHA-256 digest leaves the device."
          value={settings.evidenceRecordingConsent}
          onValueChange={settings.setEvidenceRecordingConsent}
        />
      </Card>

      {/* Monitoring & Triggers Section */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="activity" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Safety Triggers & Sensors</Text>
        </View>

        <ToggleRow
          label="Shake-to-SOS"
          description={settings.shakeEnabled ? 'Active (foreground monitoring)' : 'Disabled'}
          value={settings.shakeEnabled}
          onValueChange={settings.setShakeEnabled}
        />

        <ToggleRow
          label="Voice Distress Detection"
          description={
            settings.voiceEnabled
              ? `Active — ${settings.voiceSensitivity} acoustic sensitivity`
              : 'Disabled'
          }
          value={settings.voiceEnabled}
          onValueChange={settings.setVoiceEnabled}
        />

        <View style={styles.quickLinksGrid}>
          <AppButton
            label="Motion Settings"
            variant="ghost"
            onPress={() => router.push('/(app)/motion')}
            style={styles.flex}
          />
          <AppButton
            label="Voice Settings"
            variant="ghost"
            onPress={() => router.push('/(app)/voice')}
            style={styles.flex}
          />
        </View>

        <View style={styles.quickLinksGrid}>
          <AppButton
            label="Security & Keys"
            variant="ghost"
            onPress={() => router.push('/(app)/security')}
            style={styles.flex}
          />
          <AppButton
            label="Profile & Permissions"
            variant="ghost"
            onPress={() => router.push('/(app)/profile')}
            style={styles.flex}
          />
        </View>
      </Card>

      {/* Backend & Network Diagnostics */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="lock" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Backend Diagnostics</Text>
        </View>

        <ConnectionBanner autoCheck={false} hideWhenOnline={false} compact />

        {/* Device-first guarantee made visible: what is copied, what is not. */}
        <SyncStatusLine />

        {apiTarget ? (
          <View style={[styles.activeTargetBox, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.statusText, { color: t.textPrimary }]}>
              Active Target: <Text style={{ fontWeight: '700' }}>{apiTarget.baseUrl}</Text>
            </Text>
            <Text style={[styles.statusSub, { color: t.textSecondary }]}>
              Config source: {apiTarget.source} {apiTarget.devServerHost ? `(dev host ${apiTarget.devServerHost})` : ''}
            </Text>
          </View>
        ) : null}

        {apiTarget?.warning ? (
          <Banner tone="warning" title="Address Unreachable">
            {apiTarget.warning}
          </Banner>
        ) : null}

        <Field
          label="Backend Base URL Override"
          value={apiOverride}
          onChangeText={setApiOverride}
          autoCapitalize="none"
          placeholder="http://192.168.1.20:4001"
          hint="Leave empty to use automatic dev server derivation or configured default."
        />

        <View style={styles.quickLinksGrid}>
          <AppButton
            label="Save Override"
            variant="secondary"
            onPress={() => void saveApiOverride()}
            style={styles.flex}
          />
          <AppButton
            label={testing ? 'Testing…' : 'Test Connection'}
            variant="ghost"
            loading={testing}
            disabled={testing}
            onPress={() => void testConnection()}
            style={styles.flex}
          />
        </View>

        {apiStatus ? (
          <Text style={[styles.apiStatusText, { color: t.accent }]}>{apiStatus}</Text>
        ) : null}
      </Card>

      <Banner tone="info" title="Device Operation Scope">
        Monitoring sensors (accelerometer, microphone) operate strictly while VigilGrace is in the active foreground,
        safeguarding battery life and ensuring zero background audio monitoring.
      </Banner>

      <AppButton
        label="Sign Out"
        variant="danger"
        icon={<Icon name="close" size={16} color={t.textOnEmergency} strokeWidth={2} />}
        onPress={() => {
          haptic('warning');
          void logout();
        }}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  hint: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  themeGrid: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginVertical: 4,
  },
  themeCard: {
    flex: 1,
    padding: spacing.md,
    borderRadius: radius.md,
    gap: 4,
    minHeight: 96,
  },
  themeColorDots: {
    flexDirection: 'row',
    gap: 5,
    marginBottom: 4,
  },
  dot: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  themeTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  themeSubtitle: {
    fontSize: 11,
    fontWeight: '500',
  },
  legacyThemesRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  legacyThemeBtn: {
    flex: 1,
    paddingVertical: 10,
    alignItems: 'center',
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  legacyThemeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  stepperContainer: {
    gap: spacing.xs,
  },
  label: {
    fontSize: 14,
    fontWeight: '600',
  },
  stepperRow: {
    flexDirection: 'row',
    gap: spacing.xs + 2,
    marginTop: 4,
  },
  quickLinksGrid: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  flex: {
    flex: 1,
  },
  activeTargetBox: {
    padding: spacing.sm + 2,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  statusText: {
    fontSize: 13,
  },
  statusSub: {
    fontSize: 11,
  },
  apiStatusText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
