/**
 * Emergency Help — official helplines and websites.
 *
 * WHY THIS SCREEN LOOKS THE WAY IT DOES
 *  - It is public: the root layout's session guard exempts it, so 112 is one tap
 *    away even for someone with no account.
 *  - Its data is bundled (shared/support-resources.json), so the numbers and
 *    descriptions work with no network. Only opening a website needs a
 *    connection, and that failure is reported honestly.
 *  - Emergency numbers need a second, deliberate tap. The confirmation is shown
 *    on the card itself, not in a modal, so the number stays visible.
 *  - The 112 card is visually distinct from VigilGrace's own SOS action and says
 *    so: it calls government emergency services, not the app's alert pipeline.
 *  - A dial intent is never reported as a connected call.
 */

import { useCallback, useState } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  DIAL_FAILED_NOTE,
  DIAL_OPENED_NOTE,
  LINK_FAILED_NOTE,
  decideCall,
  isSafeWebUrl,
  openSafely,
  type DialLine,
} from '@/core/support/actions';
import {
  DEFAULT_REGION_ID,
  SUPPORT,
  orderedLines,
  primaryEmergencyLine,
  regionById,
  type SupportLine,
} from '@/content/support-resources';
import { AppButton, Banner, Card, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { useTokens } from '@/ui/vigil/use-tokens';

type Message = { tone: 'info' | 'error'; text: string } | null;

export default function SupportScreen() {
  const t = useTokens();
  const [regionId, setRegionId] = useState(DEFAULT_REGION_ID);
  const region = regionById(regionId);
  const lines = orderedLines(region);
  const primary = primaryEmergencyLine(region.id);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [message, setMessage] = useState<Message>(null);

  const openUrl = useCallback((url: string) => Linking.openURL(url), []);

  const onCall = useCallback(
    async (line: SupportLine) => {
      haptic('tap');
      const decision = decideCall(line as DialLine, confirmingId);

      if (decision.kind === 'confirm') {
        setConfirmingId(decision.lineId);
        setMessage(null);
        return;
      }
      if (decision.kind === 'invalid') {
        setConfirmingId(null);
        setMessage({ tone: 'error', text: decision.message });
        return;
      }

      setConfirmingId(null);
      const result = await openSafely(decision.url, openUrl, DIAL_FAILED_NOTE);
      setMessage(
        result.ok
          ? { tone: 'info', text: DIAL_OPENED_NOTE }
          : { tone: 'error', text: result.message ?? DIAL_FAILED_NOTE },
      );
    },
    [confirmingId, openUrl],
  );

  const onWebsite = useCallback(
    async (url: string) => {
      haptic('tap');
      if (!isSafeWebUrl(url)) {
        setMessage({ tone: 'error', text: 'That link is not an official https address, so it was not opened.' });
        return;
      }
      const result = await openSafely(url, openUrl, LINK_FAILED_NOTE);
      if (!result.ok) setMessage({ tone: 'error', text: result.message ?? LINK_FAILED_NOTE });
      else setMessage(null);
    },
    [openUrl],
  );

  const callButton = (line: SupportLine, big = false) => {
    const armed = confirmingId === line.id;
    return (
      <Pressable
        onPress={() => void onCall(line)}
        accessibilityRole="button"
        accessibilityLabel={
          armed ? `Confirm call to ${line.name} on ${line.number}` : `Call ${line.name} on ${line.number}`
        }
        accessibilityHint={
          line.priority === 'emergency' && !armed
            ? 'Asks for confirmation before opening the dialler.'
            : 'Opens the phone dialler. Nothing is dialled automatically.'
        }
        style={[
          big ? styles.primaryDial : styles.dial,
          { backgroundColor: armed ? t.textPrimary : t.emergency },
        ]}
      >
        <Text style={big ? styles.primaryNumber : styles.dialNumber}>{line.number}</Text>
        <Text style={big ? styles.primaryHint : styles.dialHint}>
          {armed ? 'Tap again to call' : 'Call'}
        </Text>
      </Pressable>
    );
  };

  return (
    <Screen
      title="Emergency Help"
      subtitle="Official helplines and websites. Works without an account and without a connection. Numbers can change — each entry links to its source."
    >
      {message ? (
        <Banner tone={message.tone === 'error' ? 'error' : 'info'} title={message.tone === 'error' ? 'Not opened' : 'Dialler opened'}>
          {message.text}
        </Banner>
      ) : null}

      {/* Primary action: 112. Deliberately not styled like the app's SOS button. */}
      {primary ? (
        <Card>
          <View style={styles.primaryHeader}>
            <View style={[styles.primaryBadge, { borderColor: t.separator, backgroundColor: t.surfaceSunken }]}>
              <Icon name="phone" size={14} color={t.emergency} />
              <Text style={[styles.primaryBadgeText, { color: t.textSecondary }]}>
                Government emergency line
              </Text>
            </View>
          </View>
          <Text style={[styles.primaryTitle, { color: t.textPrimary }]}>
            In immediate danger? Call {primary.number}
          </Text>
          <Text style={[styles.note, { color: t.textSecondary }]}>
            {primary.name} reaches police, fire and ambulance. This is not the VigilGrace SOS — it dials
            the national emergency service directly.
          </Text>
          <View style={styles.primaryRow}>
            {callButton(primary, true)}
            <View style={{ flex: 1, gap: spacing.xs }}>
              {confirmingId === primary.id ? (
                <AppButton
                  label="Cancel"
                  variant="secondary"
                  onPress={() => {
                    haptic('tap');
                    setConfirmingId(null);
                  }}
                />
              ) : null}
              {primary.websiteUrl ? (
                <AppButton
                  label="Official website"
                  variant="ghost"
                  icon={<Icon name="external-link" size={16} color={t.textPrimary} />}
                  onPress={() => void onWebsite(primary.websiteUrl as string)}
                />
              ) : null}
            </View>
          </View>
        </Card>
      ) : null}

      {/* Region selector */}
      <View style={styles.chipRow} accessibilityRole="tablist">
        {SUPPORT.regions.map((item) => {
          const active = item.id === region.id;
          return (
            <Pressable
              key={item.id}
              onPress={() => {
                haptic('select');
                setRegionId(item.id);
                setConfirmingId(null);
              }}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              style={[
                styles.chip,
                {
                  borderColor: active ? t.accent : t.separator,
                  backgroundColor: active ? t.accentSoft : 'transparent',
                },
              ]}
            >
              <Text style={[styles.chipText, { color: active ? t.accent : t.textSecondary }]}>{item.name}</Text>
            </Pressable>
          );
        })}
      </View>

      {lines
        .filter((line) => line.id !== primary?.id)
        .map((line) => (
          <Card key={line.id}>
            <View style={styles.lineHeader}>
              {callButton(line)}
              <View style={{ flex: 1 }}>
                <Text style={[styles.lineName, { color: t.textPrimary }]}>
                  {line.number} · {line.name}
                </Text>
                <Text style={[styles.meta, { color: t.textSecondary }]}>{line.operator}</Text>
                <Text style={[styles.meta, { color: t.textSecondary }]}>
                  {line.coverage} · {line.hours}
                </Text>
              </View>
            </View>

            {line.note ? <Text style={[styles.note, { color: t.textPrimary }]}>{line.note}</Text> : null}

            {confirmingId === line.id ? (
              <Text style={[styles.meta, { color: t.warning }]}>
                Tap the number again to confirm, or tap another number to cancel.
              </Text>
            ) : null}

            <View style={styles.actionRow}>
              {line.websiteUrl ? (
                <AppButton
                  label="Official website"
                  variant="secondary"
                  icon={<Icon name="external-link" size={16} color={t.textPrimary} />}
                  onPress={() => void onWebsite(line.websiteUrl as string)}
                  style={{ flex: 1 }}
                />
              ) : null}
              <AppButton
                label="Source"
                variant="ghost"
                onPress={() => void onWebsite(line.sourceUrl)}
                style={{ flex: 1 }}
              />
            </View>
          </Card>
        ))}

      <Text style={[styles.sectionTitle, { color: t.textPrimary, marginTop: spacing.md }]}>
        Image-based abuse and online complaints
      </Text>
      <Text style={[styles.note, { color: t.textSecondary }]}>
        These services run on their own sites. VigilGrace never asks for, uploads or stores intimate images.
      </Text>
      {SUPPORT.onlineResources.map((resource) => (
        <Card key={resource.id}>
          <Text style={[styles.lineName, { color: t.textPrimary }]}>{resource.name}</Text>
          <Text style={[styles.note, { color: t.textPrimary }]}>{resource.description}</Text>
          <Text style={[styles.meta, { color: t.textSecondary }]}>
            {resource.operator} · {resource.eligibility}
          </Text>
          <AppButton
            label="Open service"
            variant="secondary"
            onPress={() => void onWebsite(resource.url)}
            icon={<Icon name="external-link" size={16} color={t.textPrimary} />}
          />
        </Card>
      ))}

      {/* Official portals, attributed, with the date the list was last reviewed. */}
      <Text style={[styles.sectionTitle, { color: t.textPrimary, marginTop: spacing.md }]}>
        Official resources
      </Text>
      <Card>
        {SUPPORT.officialResources.map((resource) => (
          <Pressable
            key={resource.id}
            onPress={() => void onWebsite(resource.url)}
            accessibilityRole="link"
            accessibilityLabel={`Open ${resource.name} (${resource.operator})`}
            style={styles.resourceRow}
          >
            <Icon name="external-link" size={16} color={t.accent} />
            <View style={{ flex: 1 }}>
              <Text style={[styles.lineName, { color: t.textPrimary }]}>{resource.name}</Text>
              <Text style={[styles.meta, { color: t.textSecondary }]}>
                {resource.operator} · {resource.url.replace(/^https:\/\//, '')}
              </Text>
            </View>
          </Pressable>
        ))}
        <Text style={[styles.meta, { color: t.textSecondary, marginTop: spacing.sm }]}>
          Last reviewed {SUPPORT.reviewedAt} · directory version {SUPPORT.version}
        </Text>
        <Text style={[styles.meta, { color: t.textSecondary }]}>
          Regional availability and the services behind a number can change without notice. Where an
          official source is linked, that source is authoritative.
        </Text>
      </Card>

      <Card>
        <Text style={[styles.lineName, { color: t.textPrimary }]}>Privacy</Text>
        {SUPPORT.privacy.map((line) => (
          <Text key={line} style={[styles.note, { color: t.textSecondary }]}>
            • {line}
          </Text>
        ))}
      </Card>

      <Text style={[styles.footer, { color: t.textSecondary }]}>
        VigilGrace is not affiliated with, endorsed by, or operated by any government, police service or helpline
        listed here. Opening the dialler does not place or confirm a call — you still choose whether to dial.
      </Text>
    </Screen>
  );
}

const styles = StyleSheet.create({
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  chip: {
    borderWidth: 1,
    borderRadius: radius.pill,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 40,
    justifyContent: 'center',
  },
  chipText: { fontSize: 13, fontWeight: '600' },
  primaryHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.xs },
  primaryBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  primaryBadgeText: { fontSize: 11, fontWeight: '700', letterSpacing: 0.2 },
  primaryTitle: { fontSize: 19, fontWeight: '800', marginBottom: spacing.xs },
  primaryRow: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center', marginTop: spacing.xs },
  primaryDial: {
    minWidth: 132,
    minHeight: 88,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  primaryNumber: { color: '#FFFFFF', fontSize: 30, fontWeight: '900', letterSpacing: 1 },
  primaryHint: { color: '#FFFFFF', fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  lineHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  dial: {
    minWidth: 96,
    minHeight: 64,
    borderRadius: radius.md,
    paddingHorizontal: 10,
    paddingVertical: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dialNumber: { color: '#FFFFFF', fontSize: 18, fontWeight: '800' },
  dialHint: { color: '#FFFFFF', fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.5 },
  lineName: { fontSize: 15, fontWeight: '700' },
  meta: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  note: { fontSize: 13, lineHeight: 19 },
  actionRow: { flexDirection: 'row', gap: spacing.xs, marginTop: spacing.xs },
  resourceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 48,
    paddingVertical: 4,
  },
  sectionTitle: { fontSize: 18, fontWeight: '700' },
  footer: { fontSize: 11, lineHeight: 16 },
});
