/**
 * Emergency Contacts Management — Apple-inspired executive contacts suite.
 * Features:
 * - Refined contact cards with verification badges and phone masking
 * - Direct SMS verification modal with devCode support
 * - Add/Edit sheet with E.164 and local phone validation
 * - Delete confirmation guard
 * - Empty and loading states with honest disclosures
 */

import { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect } from 'expo-router';

import type { EmergencyContact } from '@/core/types';
import { validateName, validatePhone } from '@/core/contacts/contacts';
import { useAuthStore } from '@/state/auth-store';
import { useContactsStore } from '@/state/contacts-store';
import { AppButton, Banner, Card, EmptyState, Field, Screen } from '@/ui/components';
import { radius, spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { StatusChip } from '@/ui/vigil/StatusChip';
import { ConnectionBanner } from '@/ui/vigil/ConnectionBanner';
import { useTokens } from '@/ui/vigil/use-tokens';

export default function ContactsScreen() {
  const t = useTokens();
  const token = useAuthStore((s) => s.token);
  const {
    contacts,
    loading,
    error,
    stale,
    refresh,
    add,
    edit,
    remove,
    move,
    sendVerification,
    confirmVerification,
    pendingVerify,
    clearPendingVerify,
  } = useContactsStore();

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<EmergencyContact | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [relation, setRelation] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [verifyCode, setVerifyCode] = useState('');
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const refreshContacts = useCallback(() => {
    if (token) void refresh(token);
  }, [refresh, token]);
  useFocusEffect(refreshContacts);

  const openAdd = () => {
    haptic('tap');
    setEditing(null);
    setName('');
    setPhone('');
    setRelation('');
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (contact: EmergencyContact) => {
    haptic('tap');
    setEditing(contact);
    setName(contact.name);
    setPhone(contact.phone);
    setRelation(contact.relation ?? '');
    setFormError(null);
    setFormOpen(true);
  };

  const submitForm = async () => {
    if (!token) return;
    const nameCheck = validateName(name);
    const phoneCheck = validatePhone(phone);
    if (!nameCheck.valid || !phoneCheck.valid) {
      setFormError(nameCheck.error ?? phoneCheck.error ?? 'Invalid contact details');
      return;
    }
    setBusy(true);
    try {
      if (editing) {
        await edit(token, editing.id, {
          name: name.trim(),
          phone: phoneCheck.normalized,
          relation: relation.trim() || undefined,
        });
      } else {
        await add(token, {
          name: name.trim(),
          phone: phoneCheck.normalized,
          relation: relation.trim() || undefined,
        });
      }
      haptic('success');
      setFormOpen(false);
    } catch {
      haptic('warning');
    } finally {
      setBusy(false);
    }
  };

  const onDelete = async (contact: EmergencyContact) => {
    if (!token) return;
    setBusy(true);
    try {
      await remove(token, contact.id);
      if (pendingVerify?.contactId === contact.id) {
        clearPendingVerify();
        setVerifyCode('');
      }
      setConfirmRemoveId(null);
      haptic('success');
    } catch {
      haptic('warning');
    } finally {
      setBusy(false);
    }
  };

  const onSendVerify = useCallback(
    async (contact: EmergencyContact) => {
      if (!token) return;
      haptic('tap');
      setVerifyCode('');
      await sendVerification(token, contact.id);
    },
    [sendVerification, token],
  );

  const isAwaitingCode = (contact: EmergencyContact) =>
    !contact.verified &&
    (pendingVerify?.contactId === contact.id || Boolean(contact.verifyRequestedAt));

  const onConfirmVerify = async (contact: EmergencyContact) => {
    if (!token || !verifyCode.trim()) return;
    setBusy(true);
    try {
      await confirmVerification(token, contact.id, verifyCode);
      haptic('success');
      setVerifyCode('');
    } catch {
      haptic('warning');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title="Emergency Contacts"
      subtitle="Only verified contacts receive sealed emergency SOS alerts"
      footer={
        formOpen ? null : (
          <AppButton
            label="Add Emergency Contact"
            onPress={openAdd}
            icon={<Icon name="contacts" size={17} color={t.textOnAccent} strokeWidth={2} />}
          />
        )
      }
    >
      <ConnectionBanner />

      <Banner tone="info" title="Verification Required for Alert Delivery">
        Emergency alerts are only dispatched to contacts whose mobile numbers have been verified via SMS.
        This guarantees alerts are received by actual responders and prevents mistaken distress dispatch.
      </Banner>

      {error ? (
        <Banner tone="error" title="Contacts Error">
          {error}
        </Banner>
      ) : null}

      {stale ? (
        <Banner tone="warning" title="Showing the saved copy">
          These contacts were loaded earlier and are shown from this device because the backend is
          unreachable. Edits and verification cannot be saved until it answers again.
        </Banner>
      ) : null}

      {error && token ? (
        <View style={styles.actions}>
          <AppButton
            label="Reload contacts"
            variant="secondary"
            loading={loading}
            onPress={() => void refresh(token)}
            style={{ flex: 1 }}
          />
        </View>
      ) : null}

      {/* Add / Edit Form Modal Card */}
      {formOpen ? (
        <Card style={styles.formCard}>
          <View style={styles.formHeader}>
            <Icon name="contacts" size={20} color={t.accent} strokeWidth={2} />
            <Text style={[styles.formTitle, { color: t.textPrimary }]}>
              {editing ? 'Edit Contact' : 'New Emergency Contact'}
            </Text>
          </View>

          <Field
            label="Full Name"
            value={name}
            onChangeText={setName}
            placeholder="e.g. Maya Sharma"
            autoCapitalize="words"
          />

          <Field
            label="Phone Number"
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            placeholder="e.g. 9876543210 or +91…"
            hint="10-digit mobile number or international +<country><number>"
          />

          <Field
            label="Relationship (Optional)"
            value={relation}
            onChangeText={setRelation}
            placeholder="e.g. Sister, Partner, Mother"
          />

          {formError ? (
            <Banner tone="error" title="Invalid Input">
              {formError}
            </Banner>
          ) : null}

          <View style={styles.actions}>
            <AppButton
              label={editing ? 'Update Contact' : 'Save Contact'}
              onPress={() => void submitForm()}
              loading={busy}
              style={{ flex: 1 }}
            />
            <AppButton
              label="Cancel"
              variant="secondary"
              onPress={() => setFormOpen(false)}
              style={{ flex: 1 }}
            />
          </View>
        </Card>
      ) : null}

      {contacts.length === 0 && !loading && !formOpen ? (
        <EmptyState
          title="No Emergency Contacts Configured"
          text="Add at least one trusted contact to ensure your SOS alerts and GPS coordinates can be delivered during an emergency."
          action={<AppButton label="Add First Contact" onPress={openAdd} />}
        />
      ) : null}

      {/* Contacts List */}
      {contacts.map((contact) => (
        <Card key={contact.id}>
          <View style={styles.contactHeader}>
            <View style={styles.nameBlock}>
              <View style={styles.nameRow}>
                <Text style={[styles.contactName, { color: t.textPrimary }]}>{contact.name}</Text>
                {/* Escalation order is real behaviour, so it is shown, not hidden. */}
                <View
                  style={[styles.priorityBadge, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}
                  accessibilityLabel={`Escalation priority ${contact.priority ?? 'unknown'}`}
                >
                  <Text style={[styles.priorityText, { color: t.textSecondary }]}>
                    #{contact.priority ?? '-'}
                  </Text>
                </View>
              </View>
              {contact.relation ? (
                <View style={[styles.relationBadge, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
                  <Text style={[styles.relationText, { color: t.textSecondary }]}>
                    {contact.relation}
                  </Text>
                </View>
              ) : null}
            </View>

            <StatusChip
              status={
                contact.verified
                  ? 'verified'
                  : isAwaitingCode(contact)
                    ? 'queued'
                    : 'unverified'
              }
              label={
                contact.verified
                  ? 'Verified'
                  : isAwaitingCode(contact)
                    ? 'Code Sent'
                    : 'Not Verified'
              }
            />
          </View>

          <Text style={[styles.contactPhone, { color: t.textSecondary }]}>
            {contact.phone}
          </Text>

          {contact.verified ? (
            <Text style={[styles.noteText, { color: t.success }]}>
              ● Active responder — will receive high-priority SOS alert & GPS coordinates.
            </Text>
          ) : contact.verifyRequestedAt && pendingVerify?.contactId !== contact.id ? (
            <Text style={[styles.noteText, { color: t.textSecondary }]}>
              Verification code was previously sent. If it expired, request a fresh code.
            </Text>
          ) : (
            <Text style={[styles.noteText, { color: t.warning }]}>
              Action required: verify this phone number before SOS can be delivered.
            </Text>
          )}

          {/* Action Row */}
          <View style={styles.actions}>
            {!contact.verified ? (
              <AppButton
                label={isAwaitingCode(contact) ? 'Resend Code' : 'Send Code'}
                variant="primary"
                disabled={busy}
                onPress={() => void onSendVerify(contact)}
                style={{ flex: 2 }}
              />
            ) : null}

            <AppButton
              label="Edit"
              variant="secondary"
              onPress={() => openEdit(contact)}
              style={{ flex: 1 }}
            />

            <AppButton
              label="Delete"
              variant="ghost"
              onPress={() => setConfirmRemoveId(contact.id)}
              style={{ flex: 1 }}
            />
          </View>

          {/* Escalation order: the first contact is called first during SOS. */}
          <View style={styles.reorderRow}>
            <Text style={[styles.reorderHint, { color: t.textSecondary }]}>
              Call order {contact.priority ?? '-'} of {contacts.length}
            </Text>
            <View style={styles.reorderButtons}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Move ${contact.name} earlier in the call order`}
                disabled={busy}
                onPress={() => {
                  haptic('select');
                  if (token) void move(token, contact.id, -1);
                }}
                style={[styles.reorderBtn, { borderColor: t.separator }]}
              >
                <Text style={[styles.reorderBtnText, { color: t.accent }]}>Move up</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Move ${contact.name} later in the call order`}
                disabled={busy}
                onPress={() => {
                  haptic('select');
                  if (token) void move(token, contact.id, 1);
                }}
                style={[styles.reorderBtn, { borderColor: t.separator }]}
              >
                <Text style={[styles.reorderBtnText, { color: t.accent }]}>Move down</Text>
              </Pressable>
            </View>
          </View>

          {/* Remove Confirmation Guard */}
          {confirmRemoveId === contact.id ? (
            <View style={[styles.confirmCard, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
              <Text style={[styles.confirmTitle, { color: t.dangerText }]}>
                Remove {contact.name}?
              </Text>
              <Text style={[styles.confirmBody, { color: t.textSecondary }]}>
                This contact will immediately stop receiving your emergency alerts.
              </Text>
              <View style={styles.actions}>
                <AppButton
                  label="Confirm Delete"
                  variant="danger"
                  loading={busy}
                  onPress={() => void onDelete(contact)}
                  style={{ flex: 1 }}
                />
                <AppButton
                  label="Keep"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => setConfirmRemoveId(null)}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : null}

          {/* Verification Code Prompt */}
          {pendingVerify?.contactId === contact.id ? (
            <View style={[styles.verifyBox, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
              <Text style={[styles.verifyTitle, { color: t.textPrimary }]}>
                Enter 6-Digit SMS Verification Code
              </Text>

              {pendingVerify.devCode ? (
                <Banner tone="warning" title="Dev Test Simulation">
                  Backend running in mock mode. Simulated OTP code is: {pendingVerify.devCode}
                </Banner>
              ) : (
                <Text style={[styles.verifyHint, { color: t.textSecondary }]}>
                  Delivery mode: {pendingVerify.delivery}. Enter the code your contact received.
                </Text>
              )}

              <Field
                label="Verification Code"
                value={verifyCode}
                onChangeText={setVerifyCode}
                keyboardType="number-pad"
                maxLength={6}
                placeholder="123456"
              />

              <View style={styles.actions}>
                <AppButton
                  label="Confirm & Verify"
                  onPress={() => void onConfirmVerify(contact)}
                  loading={busy}
                  disabled={verifyCode.length < 4}
                  style={{ flex: 1 }}
                />
                <AppButton
                  label="Cancel"
                  variant="secondary"
                  onPress={() => {
                    clearPendingVerify();
                    setVerifyCode('');
                  }}
                  style={{ flex: 1 }}
                />
              </View>
            </View>
          ) : null}
        </Card>
      ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  formCard: {
    gap: spacing.sm,
  },
  formHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  formTitle: {
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  contactHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  nameBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  priorityBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  priorityText: {
    fontSize: 11,
    fontWeight: '700',
  },
  reorderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: spacing.xs,
  },
  reorderHint: {
    fontSize: 12,
  },
  reorderButtons: {
    flexDirection: 'row',
    gap: spacing.xs,
  },
  reorderBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  reorderBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  contactName: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  relationBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  relationText: {
    fontSize: 11,
    fontWeight: '600',
  },
  contactPhone: {
    fontSize: 14,
    fontWeight: '500',
  },
  noteText: {
    fontSize: 12,
    lineHeight: 16,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  confirmCard: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: 6,
    marginTop: spacing.sm,
  },
  confirmTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  confirmBody: {
    fontSize: 13,
    lineHeight: 18,
  },
  verifyBox: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  verifyTitle: {
    fontSize: 14,
    fontWeight: '700',
  },
  verifyHint: {
    fontSize: 12,
    lineHeight: 17,
  },
});
