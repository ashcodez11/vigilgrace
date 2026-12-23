/**
 * Registration Screen — Apple-inspired executive onboarding.
 * Features:
 * - On-device post-quantum key generation notification
 * - Password visibility toggle & length validator
 * - Email format validation
 * - Clean privacy disclosure
 */

import { useState } from 'react';
import { Link } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { isValidEmail } from '@/core/contacts/contacts';
import { useAuthStore } from '@/state/auth-store';
import { AppButton, Banner, Card, Field, Screen } from '@/ui/components';
import { spacing } from '@/ui/theme';
import { haptic } from '@/ui/vigil/haptics';
import { Icon } from '@/ui/vigil/Icon';
import { useTokens } from '@/ui/vigil/use-tokens';

export default function RegisterScreen() {
  const t = useTokens();
  const register = useAuthStore((s) => s.register);
  const busy = useAuthStore((s) => s.busy);
  const error = useAuthStore((s) => s.error);
  const clearError = useAuthStore((s) => s.clearError);

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const emailOk = isValidEmail(email);
  const passwordOk = password.length >= 8;
  const ready = name.trim().length >= 2 && emailOk && passwordOk;

  const onSubmit = () => {
    haptic('tap');
    clearError();
    void register(email.trim(), password, name.trim()).catch(() => {
      haptic('warning');
    });
  };

  return (
    <Screen
      title="Create Account"
      subtitle="Your post-quantum cryptographic keys are generated locally"
    >
      <View style={styles.brandHero}>
        <View style={[styles.emblemWrap, { backgroundColor: t.surface, borderColor: t.separator }]}>
          <Icon name="lock" size={32} color={t.accent} strokeWidth={1.8} />
        </View>
      </View>

      <Card>
        <Field
          label="Full Name"
          value={name}
          onChangeText={setName}
          placeholder="e.g. Elena Rostova"
          autoCapitalize="words"
        />

        <Field
          label="Email Address"
          value={email}
          onChangeText={setEmail}
          autoCapitalize="none"
          autoComplete="email"
          keyboardType="email-address"
          placeholder="you@example.com"
          hint={email && !emailOk ? 'Please enter a valid email format' : undefined}
        />

        <View style={styles.passwordFieldWrap}>
          <Field
            label="Password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry={!showPassword}
            placeholder="At least 8 characters"
            hint={password && !passwordOk ? 'Password must be at least 8 characters' : undefined}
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
          <Banner tone="error" title="Registration Failed">
            {error}
          </Banner>
        ) : null}

        <AppButton
          label="Create Encrypted Account"
          onPress={onSubmit}
          loading={busy}
          disabled={!ready}
          style={{ marginTop: spacing.xs }}
        />
      </Card>

      <Banner tone="info" title="Zero Telemetry Identity">
        Account creation derives an ML-KEM-768 key pair and ML-DSA-65 digital signature keys directly in
        your device&apos;s hardware SecureStore. Your private keys never touch any server.
      </Banner>

      <View style={styles.footerRow}>
        <Text style={{ color: t.textSecondary, fontSize: 14 }}>Already have an account?</Text>
        <Link href="/(auth)/login" style={{ color: t.accent, fontWeight: '700', fontSize: 14 }}>
          Sign in
        </Link>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  brandHero: {
    alignItems: 'center',
    paddingVertical: spacing.sm,
  },
  emblemWrap: {
    width: 60,
    height: 60,
    borderRadius: 30,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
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
});
