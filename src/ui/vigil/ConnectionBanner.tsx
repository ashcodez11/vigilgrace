/**
 * Backend connection status with a retry action and actionable diagnostics.
 *
 * Rendered on screens that read from the backend (Contacts, Settings, SOS,
 * History, Profile). It never blocks: when the backend is unreachable the screen
 * below stays usable and manual SOS remains armed.
 */

import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { setApiBaseUrlOverride } from '@/services/api';
import { failureLabel } from '@/services/connection';
import { useConnectionStore } from '@/state/connection-store';
import { spacing } from '../theme';
import { Banner } from '../components';
import { VigilButton } from './VigilButton';
import { useTokens } from './use-tokens';

export function ConnectionBanner({
  /** Probe automatically the first time this banner mounts. */
  autoCheck = true,
  /** Hide the green "connected" line; useful on dense screens. */
  hideWhenOnline = true,
  compact = false,
}: {
  autoCheck?: boolean;
  hideWhenOnline?: boolean;
  compact?: boolean;
}) {
  const t = useTokens();
  const { status, result, refresh } = useConnectionStore();

  useEffect(() => {
    if (autoCheck && status === 'unknown') void refresh();
  }, [autoCheck, refresh, status]);

  if (status === 'unknown' || status === 'checking') {
    return null;
  }

  if (status === 'online') {
    // The probe answered on an address other than the configured one — usually a
    // router that re-leased the computer a new LAN IP. Requests still go to the
    // configured address, so this must be actionable, not just informational.
    const configured = result?.target.baseUrl;
    const working = result?.baseUrl;
    const diverged = Boolean(configured && working && configured !== working);

    if (diverged) {
      return (
        <Banner
          tone="warning"
          title="Reachable on a different address"
          actions={
            <VigilButton
              label="Use this address"
              variant="secondary"
              onPress={() => {
                void (async () => {
                  await setApiBaseUrlOverride(working!);
                  await refresh();
                })();
              }}
            />
          }
        >
          <View style={styles.body}>
            <Text style={[styles.line, { color: t.textSecondary }]}>
              Configured: {configured}
            </Text>
            <Text style={[styles.line, { color: t.textSecondary }]}>
              Answered: {working}
            </Text>
            <Text style={[styles.line, { color: t.textSecondary }]}>
              The computer’s address likely changed. Nothing is switched automatically — tap “Use
              this address” to send new requests there.
            </Text>
          </View>
        </Banner>
      );
    }

    if (hideWhenOnline) return null;
    const smsNote =
      result?.health?.smsProvider === 'unknown'
        ? ' — no SMS provider configured, so verification codes cannot be sent'
        : '';
    return (
      <View style={[styles.row, { borderColor: t.separator, backgroundColor: t.surfaceSunken }]}>
        <View style={[styles.dot, { backgroundColor: t.success }]} />
        <Text style={[styles.onlineText, { color: t.textSecondary }]} accessibilityLiveRegion="polite">
          Backend connected at {result?.baseUrl ?? '—'}
          {result?.latencyMs != null ? ` (${result.latencyMs} ms)` : ''}
          {smsNote}
        </Text>
      </View>
    );
  }

  const failure = result?.failure ?? null;
  const diagnosis = result?.diagnosis ?? [];
  const tried = result?.tried.length ?? 0;

  return (
    <Banner
      tone="warning"
      title={`Backend unreachable — ${failureLabel(failure)}`}
      actions={
        <VigilButton
          label="Retry connection"
          variant="secondary"
          onPress={() => void refresh()}
        />
      }
    >
      <View style={styles.body}>
        <Text style={[styles.line, { color: t.textSecondary }]}>
          Tried {tried} address{tried === 1 ? '' : 'es'}.
          {result?.baseUrl ? ` Configured: ${result.baseUrl}` : ''}
        </Text>
        {diagnosis.map((line) => (
          <Text key={line} style={[styles.bullet, { color: t.textSecondary }]}>
            • {line}
          </Text>
        ))}
        {!compact ? (
          <Text style={[styles.line, { color: t.textSecondary }]}>
            Emergency SOS still works offline: a manual alert is queued on this device and retried
            when a route opens.
          </Text>
        ) : null}
      </View>
    </Banner>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  onlineText: { flex: 1, fontSize: 12.5, lineHeight: 17 },
  body: { gap: 4 },
  line: { fontSize: 12.5, lineHeight: 17 },
  bullet: { fontSize: 12.5, lineHeight: 17, paddingLeft: 2 },
});
