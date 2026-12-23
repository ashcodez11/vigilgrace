/**
 * Voice Distress Trigger Settings — Apple-inspired acoustic analysis console.
 * Features:
 * - Acoustic sensitivity calibration
 * - Corroboration requirement toggle (cross-corroboration with shake)
 * - Keyword management with chip tags
 * - Live detection telemetry log & test window
 * - Honest prototype & boundary disclosures
 */

import { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ACOUSTIC_PRESETS, type VoiceSensitivity } from '@/core/voice/acoustic-analyzer';
import { useSettingsStore } from '@/state/settings-store';
import { useVoiceLogStore } from '@/state/voice-log-store';
import { AppButton, Banner, Card, Field, Row, Screen, ToggleRow } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { useTokens } from '@/ui/vigil/use-tokens';

const SENSITIVITIES: VoiceSensitivity[] = ['low', 'medium', 'high'];
const TEST_WINDOW_MS = 8000;

export default function VoiceSettingsScreen() {
  const t = useTokens();
  const voiceEnabled = useSettingsStore((s) => s.voiceEnabled);
  const setVoiceEnabled = useSettingsStore((s) => s.setVoiceEnabled);
  const sensitivity = useSettingsStore((s) => s.voiceSensitivity);
  const setVoiceSensitivity = useSettingsStore((s) => s.setVoiceSensitivity);
  const requireCorroboration = useSettingsStore((s) => s.voiceRequireCorroboration);
  const setRequireCorroboration = useSettingsStore((s) => s.setVoiceRequireCorroboration);
  const keywords = useSettingsStore((s) => s.voiceKeywords);
  const setKeywords = useSettingsStore((s) => s.setVoiceKeywords);

  const { entries, clear } = useVoiceLogStore();
  const [keywordDraft, setKeywordDraft] = useState('');
  const wasEnabled = useRef(voiceEnabled);
  const testTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (testTimer.current) clearTimeout(testTimer.current);
    },
    [],
  );

  const startTest = () => {
    haptic('tap');
    if (voiceEnabled) return;
    wasEnabled.current = false;
    clear();
    setVoiceEnabled(true);
    testTimer.current = setTimeout(() => {
      setVoiceEnabled(false);
      haptic('select');
    }, TEST_WINDOW_MS);
  };

  const addKeyword = () => {
    const word = keywordDraft.trim().toLowerCase();
    if (!word || keywords.includes(word)) return;
    haptic('select');
    setKeywords([...keywords, word]);
    setKeywordDraft('');
  };

  const removeKeyword = (word: string) => {
    haptic('select');
    setKeywords(keywords.filter((k) => k !== word));
  };

  const preset = ACOUSTIC_PRESETS[sensitivity];

  return (
    <Screen
      title="Voice Distress"
      subtitle="On-device acoustic analysis for emergency distress sounds"
    >
      <Banner tone="warning" title="Acoustic Prototype Disclosure">
        VigilGrace analyzes on-device audio features (loudness in dBFS, zero-crossing rate speech-likeness,
        and sustained shout energy). There is no cloud audio streaming. A candidate sound alone requires
        cross-corroboration by default to prevent false alerts.
      </Banner>

      <ToggleRow
        label="Enable Voice Distress Monitoring"
        description={
          voiceEnabled
            ? 'Active while VigilGrace is open in foreground'
            : 'Paused — only monitors while app is in foreground'
        }
        value={voiceEnabled}
        onValueChange={setVoiceEnabled}
      />

      {/* Sensitivity Calibration */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="sliders" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Acoustic Sensitivity</Text>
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
                  setVoiceSensitivity(option);
                }}
                style={styles.flex}
              />
            );
          })}
        </View>

        <View style={[styles.specsBox, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
          <Row
            label="Confidence Threshold"
            value={`≥ ${(preset.minConfidence * 100).toFixed(0)}% confidence`}
          />
          <Row
            label="Minimum Burst Energy"
            value={`≥ ${Math.round(preset.minBurstMs)} ms duration`}
          />
        </View>

        <ToggleRow
          label="Require Cross-Corroboration"
          description="Strongly recommended. Triggers SOS only if confirmed on screen or if preceded by a shake motion event within 15 seconds."
          value={requireCorroboration}
          onValueChange={setRequireCorroboration}
        />

        {!requireCorroboration ? (
          <Banner tone="error" title="Direct Trigger Warning">
            With corroboration disabled, loud ambient sounds or sudden shouts may automatically start the
            SOS countdown.
          </Banner>
        ) : null}
      </Card>

      {/* Keyword Watchlist Card */}
      <Card>
        <View style={styles.cardHeader}>
          <Icon name="history" size={18} color={t.accent} strokeWidth={2} />
          <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Watched Emergency Keywords</Text>
        </View>

        <Text style={[styles.hint, { color: t.textSecondary }]}>
          Saved for on-device phoneme matcher. Analysis currently evaluates acoustic energy and vocal frequency.
        </Text>

        <View style={styles.chipWrap}>
          {keywords.map((word) => (
            <View
              key={word}
              style={[styles.keywordChip, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}
            >
              <Text style={[styles.keywordText, { color: t.textPrimary }]}>{word}</Text>
              <Pressable
                onPress={() => removeKeyword(word)}
                accessibilityRole="button"
                accessibilityLabel={`Remove keyword ${word}`}
                style={styles.removeChipBtn}
              >
                <Icon name="close" size={12} color={t.textSecondary} strokeWidth={2} />
              </Pressable>
            </View>
          ))}
        </View>

        <View style={styles.addKeywordRow}>
          <Field
            label="Add Custom Keyword"
            value={keywordDraft}
            onChangeText={setKeywordDraft}
            autoCapitalize="none"
            placeholder="e.g. emergency"
            onSubmitEditing={addKeyword}
            style={styles.flex}
          />
          <AppButton label="Add" variant="secondary" onPress={addKeyword} style={{ alignSelf: 'flex-end' }} />
        </View>
      </Card>

      {/* Detection Log Telemetry Card */}
      <Card>
        <View style={styles.cardHeaderBetween}>
          <View style={styles.cardHeaderLeft}>
            <Icon name="activity" size={18} color={t.accent} strokeWidth={2} />
            <Text style={[styles.sectionTitle, { color: t.textPrimary }]}>Acoustic Telemetry Log</Text>
          </View>
          <StatusChip
            status={voiceEnabled ? 'verified' : 'unverified'}
            label={voiceEnabled ? 'Monitoring' : 'Idle'}
          />
        </View>

        {entries.length === 0 ? (
          <Text style={[styles.hint, { color: t.textSecondary }]}>
            No candidate distress sounds detected yet.
          </Text>
        ) : (
          <View style={styles.logList}>
            {entries.slice(-4).map((entry) => (
              <View
                key={`${entry.at}`}
                style={[styles.logEntry, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}
              >
                <View style={styles.logEntryTop}>
                  <Text style={[styles.logEntryTime, { color: t.textPrimary }]}>
                    {new Date(entry.at).toLocaleTimeString()}
                  </Text>
                  <StatusChip
                    status={entry.highConfidence ? 'danger' : 'info'}
                    label={entry.voiced ? 'Speech-like' : 'Acoustic Spike'}
                  />
                </View>
                <Text style={[styles.logEntryMeta, { color: t.textSecondary }]}>
                  Confidence: {(entry.confidence * 100).toFixed(0)}% · Level: {entry.dbfs.toFixed(0)} dBFS
                </Text>
              </View>
            ))}
          </View>
        )}

        <View style={styles.actionRow}>
          <AppButton
            label={voiceEnabled ? 'Live on Safety Tab' : `Test (${TEST_WINDOW_MS / 1000}s)`}
            variant="secondary"
            loading={voiceEnabled}
            onPress={startTest}
            style={styles.flex}
          />
          <AppButton
            label="Clear Log"
            variant="ghost"
            onPress={() => {
              haptic('tap');
              clear();
            }}
            style={styles.flex}
          />
        </View>
      </Card>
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
  specsBox: {
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 4,
    marginVertical: 4,
  },
  hint: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
  },
  keywordChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  keywordText: {
    fontSize: 13,
    fontWeight: '600',
  },
  removeChipBtn: {
    padding: 2,
  },
  addKeywordRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    alignItems: 'flex-end',
    marginTop: 4,
  },
  logList: {
    gap: 6,
    marginTop: 4,
  },
  logEntry: {
    padding: spacing.sm + 2,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 3,
  },
  logEntryTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  logEntryTime: {
    fontSize: 12,
    fontWeight: '600',
  },
  logEntryMeta: {
    fontSize: 11,
  },
  actionRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: 4,
  },
});
