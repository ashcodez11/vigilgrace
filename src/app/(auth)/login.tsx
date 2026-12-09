/**
 * Sign In Screen — Apple-inspired executive security authentication.
 * Features:
 * - VigilGrace shield emblem
 * - End-to-end post-quantum cryptographic identity disclosure
 * - Password visibility toggle
 * - Clean validation and auth state management
 */

import { useState } from 'react';
import { Link, router } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useAuthStore } from '@/state/auth-store';
import { AppButton, Banner, Card, Field, Screen } from '@/ui/components';
import { spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { useTokens } from '@/ui/vigil/use-tokens';

export default function LoginScreen() {
  const t = useTokens();
  const login = useAuthStore((s) => s.login);
  const busy = useAuthStore((s) => s.busy);
  const error = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const onSubmit = () => {
    haptic('tap');
    clearError();
    void login(email.trim(), password).catch(() => {
      haptic('warning');
    });
  };

  return (
    <Screen>
      {/* Brand Header & Shield Emblem */}
      <View style={styles.brandHero}>
        <View style={[styles.emblemWrap, { backgroundColor: t.surface, borderColor: t.separator }]}>
          <Icon name="shield-alert" size={36} color={t.accent} strokeWidth={1.8} />
        </View>
        <Text style={[styles.brandTitle, { color: t.textPrimary }]}>VigilGrace</Text>
        <Text style={[styles.brandSubtitle, { color: t.textSecondary }]}>
          Post-quantum secured women safety companion
        </Text>
      </View>

      <Banner tone="info" title="Encrypted on Device">
        Emergency alerts are sealed with ML-KEM-768 + AES-256-GCM and signed with ML-DSA-65 before
        ever leaving this device.
      </Banner>

      <Card>
        <Field
          label="Email Address"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          placeholder="you@example.com"
        />

        <View style={styles.passwordFieldWrap}>
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry={!showPassword}
            autoComplete="password"
            placeholder="••••••••"
          />
          <Pressable
            onPress={() => {
              haptic('select');
              setShowPassword(!showPassword);
            }}
            accessibilityRole="button"
            accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
            style={styles.eyeToggle}
          >
            <Icon
              name={showPassword ? 'eye-off' : 'eye'}
              size={18}
              color={t.textSecondary}
              strokeWidth={1.8}
            />
          </Pressable>
        </View>

        {error ? (
          <Banner tone="error" title="Sign-In Error">
            {error}
          </Banner>
        ) : null}

        <AppButton
          label="Sign In"
          onPress={onSubmit}
          loading={busy}
          disabled={!email || !password}
          style={{ marginTop: spacing.xs }}
        />
      </Card>

      <View style={styles.footerRow}>
        <Text style={{ color: t.textSecondary, fontSize: 14 }}>New to VigilGrace?</Text>
        <Link href="/(auth)/register" style={{ color: t.accent, fontWeight: '700', fontSize: 14 }}>
          Create an account
        </Link>
      </View>

      {/*
       * Emergency help must never require an account. This is the way in for
       * someone who has not signed up — the screen itself is public.
       */}
      <Pressable
        onPress={() => {
          haptic('tap');
          router.push('/(app)/support');
        }}
        accessibilityRole="link"
        accessibilityLabel="Open Emergency Help — official helplines including 112"
        accessibilityHint="Works without an account or a connection."
        style={[styles.helpLink, { borderColor: t.separator, backgroundColor: t.surface }]}
      >
        <Icon name="phone" size={16} color={t.emergency} />
        <Text style={{ color: t.textPrimary, fontSize: 14, fontWeight: '600' }}>
          Emergency help — call 112
        </Text>
        <Icon name="external-link" size={14} color={t.textSecondary} />
      </Pressable>
    </Screen>
  );
}

const styles = StyleSheet.create({
  brandHero: {
    alignItems: 'center',
    paddingVertical: spacing.lg,
    gap: spacing.xs,
  },
  emblemWrap: {
    width: 72,
    height: 72,
    borderRadius: 36,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.xs,
  },
  brandTitle: {
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: -0.6,
  },
  brandSubtitle: {
    fontSize: 14,
    textAlign: 'center',
  },
  passwordFieldWrap: {
    position: 'relative',
  },
  eyeToggle: {
    position: 'absolute',
    right: 14,
    top: 36,
    padding: 6,
  },
  footerRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: spacing.md,
  },
  helpLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: spacing.sm,
    minHeight: 48,
  },
});
