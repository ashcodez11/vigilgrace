/**
 * One line of incident-mirror status.
 *
 * States are stated, not promised: "waiting to be copied" is the truth when the
 * device holds a record the cloud has not confirmed, and nothing here claims a
 * background sync that does not exist — the backlog is drained when the app is
 * open and a connection is confirmed.
 *
 * No incident content is shown: a state and a count only, so nothing sensitive
 * can appear on a lock screen or in a notification.
 */

import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useSyncStore, type SyncState } from '@/state/sync-store';
import { spacing } from '../theme';
import { VigilButton } from './VigilButton';
import { useTokens } from './use-tokens';

const LABELS: Record<SyncState, string> = {
  idle: 'Incident history has not been copied to the cloud yet.',
  syncing: 'Copying incident history…',
  synced: 'Incident history is copied to the cloud.',
  pending: 'Incident history is saved on this device and waiting to be copied.',
  failed: 'Incident history could not be copied yet. Nothing was lost.',
  rejected: 'Incident history is linked to a different account on the server.',
};

/** A retry only makes sense when retrying could actually change the outcome. */
const CAN_RETRY: Record<SyncState, boolean> = {
  idle: true,
  syncing: false,
  synced: true,
  pending: true,
  failed: true,
  rejected: false,
};

export function SyncStatusLine({ showWhenSynced = true }: { showWhenSynced?: boolean }) {
  const t = useTokens();
  const { state, pending, refresh, run } = useSyncStore();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!showWhenSynced && state === 'synced') return null;

  // "Not copied yet" would be alarming when there is nothing to copy.
  const label = state === 'idle' && pending === 0 ? 'Nothing waiting to be copied.' : LABELS[state];
  const countText =
    pending > 0 ? ` ${pending} record${pending === 1 ? '' : 's'} pending.` : '';
  const tone =
    state === 'failed' || state === 'rejected'
      ? t.dangerText
      : state === 'pending'
        ? t.warning
        : t.textSecondary;

  return (
    <View style={[styles.wrap, { borderColor: t.separator, backgroundColor: t.surfaceSunken }]}>
      <View style={styles.row}>
        <View
          style={[
            styles.dot,
            {
              backgroundColor:
                state === 'synced'
                  ? t.success
                  : state === 'failed' || state === 'rejected'
                    ? t.dangerText
                    : t.warning,
            },
          ]}
        />
        <Text
          style={[styles.text, { color: state === 'synced' ? t.textSecondary : tone }]}
          accessibilityLiveRegion="polite"
          accessibilityLabel={`Incident sync status: ${label}${countText}`}
        >
          {label}
          {countText}
        </Text>
      </View>
      {CAN_RETRY[state] ? (
        <VigilButton
          label="Sync now"
          variant="ghost"
          onPress={() => void run()}
          accessibilityHint="Tries to copy any incident records this device has not confirmed yet."
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    gap: spacing.xs,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  dot: { width: 8, height: 8, borderRadius: 4 },
  text: { flex: 1, fontSize: 12.5, lineHeight: 17 },
});
