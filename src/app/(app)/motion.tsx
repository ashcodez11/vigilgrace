/**
 * Motion Trigger Settings — Apple-inspired accelerometer telemetry.
 * Displays live sensor deviation, peak detection progress toward threshold,
 * and sensitivity calibration options with foreground-only safeguards.
 */

import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Accelerometer } from 'expo-sensors';

import { SENSITIVITY_PRESETS, ShakeDetectorEngine } from '@/core/motion/shake-detector';
import type { ShakeSensitivity } from '@/core/motion/shake-detector';
import { useSettingsStore } from '@/state/settings-store';
import { AppButton, Banner, Card, Screen, ToggleRow } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { useTokens } from '@/ui/vigil/use-tokens';

const SENSITIVITIES: ShakeSensitivity[] = ['low', 'medium', 'high'];

export default function MotionSettingsScreen() {
  const t = useTokens();
  const shakeEnabled = useSettingsStore((s) => s.shakeEnabled);
  const setShakeEnabled = useSettingsStore((s) => s.setShakeEnabled);
  const sensitivity = useSettingsStore((s) => s.shakeSensitivity);
  const setSensitivity = useSettingsStore((s) => s.setShakeSensitivity);

  const [peaks, setPeaks] = useState(0);
  const [lastDeviation, setLastDeviation] = useState(0);
  const engineRef = useRef(new ShakeDetectorEngine(SENSITIVITY_PRESETS[sensitivity]));

  useEffect(() => {
    engineRef.current.setConfig(SENSITIVITY_PRESETS[sensitivity]);
  }, [sensitivity]);

  useEffect(() => {
    const engine = engineRef.current;
    let subscription: { remove: () => void } | null = null;
    let mounted = true;
    if (shakeEnabled) {
      Accelerometer.setUpdateInterval(100);
      subscription = Accelerometer.addListener((m) => {
        if (!mounted) return;
        const evaluation = engine.push({
          x: m.x,
          y: m.y,
          z: m.z,
          tMs: Math.round(m.timestamp * 1000),
        });
        setPeaks(evaluation.peaksInWindow);
        setLastDeviation(evaluation.deviationG);
      });
    }
    return () => {
      mounted = false;
      subscription?.remove();
      engine.reset();
    };
  }, [shakeEnabled, sensitivity]);

  const preset = SENSITIVITY_PRESETS[sensitivity];
  const peakProgress = Math.min(1, peaks / preset.minPeaks);

  return (
    <Screen
      title="Motion Trigger"
      subtitle="Foreground accelerometer monitoring for emergency Shake-to-SOS"
    >
      <ToggleRow
        label="Enable Shake-to-SOS"
        description="Deliberate rhythmic shaking triggers the standard emergency SOS flow with full cancellation countdown."
        value={shakeEnabled}
        onValueChange={setShakeEnabled}
      />

      {/* Sensitivity Calibration */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="sliders" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Sensitivity Preset</Text>
        </View>

        <View style={styles.segment}>
          {SENSITIVITIES.map((option) => {
            const isSelected = sensitivity === option;
            return (
              <AppButton
                key={option}
                label={option.toUpperCase()}
                variant={isSelected ? 'primary' : 'secondary'}
                onPress={() => {
                  haptic('select');
                  setSensitivity(option);
                }}
                style={styles.flex}
              />
            );
          })}
        </View>

        <View style={styles.specsGrid}>
          <View style={[styles.specChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.specLabel, { color: t.textSecondary }]}>Threshold</Text>
            <Text style={[styles.specVal, { color: t.textPrimary }]}>{preset.peakThresholdG} g</Text>
          </View>
          <View style={[styles.specChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.specLabel, { color: t.textSecondary }]}>Required Peaks</Text>
            <Text style={[styles.specVal, { color: t.textPrimary }]}>{preset.minPeaks} / {preset.windowMs / 1000}s</Text>
          </View>
          <View style={[styles.specChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <Text style={[styles.specLabel, { color: t.textSecondary }]}>Cooldown</Text>
            <Text style={[styles.specVal, { color: t.textPrimary }]}>{preset.cooldownMs / 1000}s</Text>
          </View>
        </View>
      </Card>

      {/* Live Accelerometer Telemetry Visualizer */}
      <Card>
        <View style={styles.cardHeaderBetween}>
          <View style={styles.cardHeaderLeft}>
            <Icon name="activity" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Live Sensor Feedback</Text>
          </View>
          <StatusChip
            status={shakeEnabled ? 'verified' : 'unverified'}
            label={shakeEnabled ? 'Active' : 'Paused'}
          />
        </View>

        {/* Progress Toward Trigger Bar */}
        <View style={styles.progressContainer}>
          <View style={styles.progressLabelRow}>
            <Text style={[styles.progressLabel, { color: t.textSecondary }]}>
              Trigger Progress ({peaks}/{preset.minPeaks} peaks)
            </Text>
            <Text style={[styles.progressPct, { color: t.accent }]}>
              {Math.round(peakProgress * 100)}%
            </Text>
          </View>
          <View style={[styles.progressBarTrack, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
            <View
              style={[
                styles.progressBarFill,
                {
                  backgroundColor: peakProgress >= 1 ? t.emergency : t.accent,
                  width: `${peakProgress * 100}%`,
                },
              ]}
            />
          </View>
        </View>

        <View style={[styles.metricsBox, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <View style={styles.metricRow}>
            <Text style={[styles.metricTitle, { color: t.textSecondary }]}>Latest Acceleration Deviation</Text>
            <Text style={[styles.metricVal, { color: t.textPrimary }]}>{lastDeviation.toFixed(2)} g</Text>
          </View>
          <View style={styles.metricRow}>
            <Text style={[styles.metricTitle, { color: t.textSecondary }]}>Peaks in Window</Text>
            <Text style={[styles.metricVal, { color: t.textPrimary }]}>{peaks}</Text>
          </View>
        </View>

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Test by shaking the device: peaks climb toward {preset.minPeaks} to activate the SOS countdown.
        </Text>
      </Card>

      <Banner tone="info" title="False-Positive Safeguards">
        To prevent accidental triggering in vehicles or bags: a peak must exceed {preset.peakThresholdG} g
        deviation from Earth gravity, {preset.minPeaks} peaks must occur within {preset.windowMs / 1000}s,
        and peaks closer than {preset.peakMinSpacingMs} ms are filtered.
      </Banner>

      <Banner tone="warning" title="Foreground Sensor Boundary">
        Expo accelerometer listeners run strictly while VigilGrace is open on screen. Background or
        locked-device gesture detection is intentionally not claimed or supported.
      </Banner>
    </Screen>
  );
}

const styles = StyleSheet.create({
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cardHeaderBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  cardHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  segment: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: 4,
  },
  flex: {
    flex: 1,
  },
  specsGrid: {
    flexDirection: 'row',
    gap: spacing.xs + 2,
    marginTop: 4,
  },
  specChip: {
    flex: 1,
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 2,
  },
  specLabel: {
    fontSize: 10,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  specVal: {
    fontSize: 13,
    fontWeight: '700',
  },
  progressContainer: {
    gap: 6,
    marginTop: 4,
  },
  progressLabelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  progressLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  progressPct: {
    fontSize: 12,
    fontWeight: '700',
  },
  progressBarTrack: {
    height: 8,
    borderRadius: 4,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  progressBarFill: {
    height: '100%',
    borderRadius: 4,
  },
  metricsBox: {
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 6,
    marginVertical: 4,
  },
  metricRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  metricTitle: {
    fontSize: 13,
  },
  metricVal: {
    fontSize: 14,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  hint: {
    fontSize: 12,
    lineHeight: 17,
  },
});
