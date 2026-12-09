/**
 * Shared UI primitives — refined Apple-inspired, accessible, large-target, safety-focused.
 * Theme-aware via `useTokens` and `useTheme`.
 */

import { useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { useTheme } from './theme-context';
import { radius, spacing } from './theme';
import { haptic } from './vigil/haptics';
import { Icon, type IconName } from './vigil/Icon';
import { StatusChip } from './vigil/StatusChip';
import { useTokens } from './vigil/use-tokens';

export function Screen({
  title,
  subtitle,
  children,
  scroll = true,
  footer,
  style,
}: {
  title?: string;
  subtitle?: string;
  children: ReactNode;
  scroll?: boolean;
  footer?: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTokens();

  const header = title ? (
    <View style={styles.headerBlock}>
      <Text style={[styles.screenTitle, { color: t.textPrimary }]} accessibilityRole="header">
        {title}
      </Text>
      {subtitle ? <Text style={[styles.screenSubtitle, { color: t.textSecondary }]}>{subtitle}</Text> : null}
    </View>
  ) : null;

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: t.bg }, style]} edges={['top', 'left', 'right']}>
      {scroll ? (
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {header}
          {children}
        </ScrollView>
      ) : (
        <View style={[styles.scrollContent, { flex: 1 }]}>
          {header}
          {children}
        </View>
      )}
      {footer ? (
        <View style={[styles.footer, { borderTopColor: t.separator, backgroundColor: t.surface }]}>
          {footer}
        </View>
      ) : null}
    </SafeAreaView>
  );
}

export function Card({
  children,
  elevated,
  style,
}: {
  children: ReactNode;
  elevated?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTokens();
  const { theme } = useTheme();

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: elevated ? t.surfaceElevated : t.surface,
          borderColor: t.separator,
        },
        elevated && {
          shadowColor: theme.effects.shadowColor,
          shadowOpacity: theme.effects.shadowOpacity,
          shadowRadius: theme.effects.shadowRadius,
          shadowOffset: theme.effects.shadowOffset,
          elevation: 3,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function AppButton({
  label,
  onPress,
  variant = 'primary',
  disabled,
  loading,
  large,
  icon,
  style,
}: {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost' | 'success';
  disabled?: boolean;
  loading?: boolean;
  large?: boolean;
  icon?: ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTokens();
  const reduce = useReducedMotion();
  const scale = useSharedValue(1);

  const anim = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  const bg =
    variant === 'primary'
      ? t.accent
      : variant === 'danger'
        ? t.emergency
        : variant === 'success'
          ? t.success
          : variant === 'secondary'
            ? t.surfaceSunken
            : 'transparent';

  const fg =
    variant === 'primary'
      ? t.textOnAccent
      : variant === 'danger'
        ? t.textOnEmergency
        : variant === 'success'
          ? '#FFFFFF'
          : variant === 'secondary'
            ? t.textPrimary
            : t.accent;

  const inactive = !!disabled || !!loading;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: inactive, busy: !!loading }}
      disabled={inactive}
      onPressIn={() => {
        if (!reduce) scale.set(withTiming(0.98, { duration: 90 }));
      }}
      onPressOut={() => {
        if (!reduce) scale.set(withTiming(1, { duration: 140 }));
      }}
      onPress={() => {
        haptic(variant === 'danger' ? 'sos' : 'tap');
        onPress();
      }}
      style={{ flexShrink: 0 }}
    >
      <Animated.View
        style={[
          styles.button,
          large && styles.buttonLarge,
          {
            backgroundColor: bg,
            opacity: disabled ? 0.45 : 1,
            borderColor: variant === 'ghost' ? t.separator : 'transparent',
            borderWidth: variant === 'ghost' ? 1 : 0,
          },
          anim,
          style,
        ]}
      >
        {loading ? (
          <ActivityIndicator color={fg} size="small" />
        ) : (
          <View style={styles.buttonContent}>
            {icon}
            <Text
              style={[
                styles.buttonText,
                large && styles.buttonTextLarge,
                { color: fg },
              ]}
            >
              {label}
            </Text>
          </View>
        )}
      </Animated.View>
    </Pressable>
  );
}

export function Badge({ label, tone }: { label: string; tone?: string }) {
  const t = useTokens();
  const color = tone ?? t.textSecondary;
  return (
    <View style={[styles.badge, { borderColor: color, backgroundColor: t.surfaceSunken }]}>
      <Text style={[styles.badgeText, { color }]}>{label}</Text>
    </View>
  );
}

export function StatusBadge({ label, status }: { label?: string; status: string }) {
  return <StatusChip status={status} label={label} />;
}

export function Field({
  label,
  hint,
  error,
  style,
  onFocus,
  onBlur,
  ...inputProps
}: TextInputProps & { label: string; hint?: string; error?: string; style?: StyleProp<ViewStyle> }) {
  const t = useTokens();
  const [focused, setFocused] = useState(false);
  const borderColor = error ? t.dangerText : focused ? t.focusRing : t.separator;

  return (
    <View style={[styles.field, style]}>
      <Text style={[styles.fieldLabel, { color: t.textPrimary }]}>{label}</Text>
      <TextInput
        placeholderTextColor={t.textSecondary}
        selectionColor={t.accent}
        style={[
          styles.input,
          {
            backgroundColor: t.surfaceSunken,
            borderColor,
            borderWidth: focused || error ? 1.5 : StyleSheet.hairlineWidth,
            color: t.textPrimary,
          },
        ]}
        accessibilityLabel={label}
        onFocus={(e) => {
          setFocused(true);
          onFocus?.(e);
        }}
        onBlur={(e) => {
          setFocused(false);
          onBlur?.(e);
        }}
        {...inputProps}
      />
      {error ? (
        <Text accessibilityLiveRegion="polite" style={[styles.fieldHint, { color: t.dangerText }]}>
          {error}
        </Text>
      ) : hint ? (
        <Text style={[styles.fieldHint, { color: t.textSecondary }]}>{hint}</Text>
      ) : null}
    </View>
  );
}

export function ToggleRow({
  label,
  description,
  value,
  onValueChange,
  disabled,
}: {
  label: string;
  description?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const t = useTokens();

  return (
    <View style={styles.toggleRow}>
      <View style={styles.toggleTexts}>
        <Text style={[styles.toggleLabel, { color: t.textPrimary }]}>{label}</Text>
        {description ? <Text style={[styles.toggleDescription, { color: t.textSecondary }]}>{description}</Text> : null}
      </View>
      <Switch
        value={value}
        onValueChange={(val) => {
          haptic('select');
          onValueChange(val);
        }}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ true: t.accent, false: t.separator }}
        thumbColor={value ? t.textOnAccent : t.surfaceElevated}
      />
    </View>
  );
}

export function Row({ label, value }: { label: string; value: ReactNode }) {
  const t = useTokens();

  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: t.textSecondary }]}>{label}</Text>
      {typeof value === 'string' || typeof value === 'number' ? (
        <Text style={[styles.rowValue, { color: t.textPrimary }]}>{value}</Text>
      ) : (
        <View style={styles.rowValueContainer}>{value}</View>
      )}
    </View>
  );
}

export function Banner({
  tone = 'info',
  title,
  children,
  actions,
}: {
  tone?: 'info' | 'error' | 'warning' | 'success';
  title?: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  const t = useTokens();
  const { theme } = useTheme();

  const iconName: IconName =
    tone === 'error'
      ? 'shield-alert'
      : tone === 'warning'
        ? 'warning'
        : tone === 'success'
          ? 'check-circle'
          : 'lock';

  const accentColor =
    tone === 'error'
      ? t.dangerText
      : tone === 'warning'
        ? t.warning
        : tone === 'success'
          ? t.success
          : t.accent;

  const bgColor =
    tone === 'error'
      ? theme.colors.dangerSurface
      : tone === 'success'
        ? theme.colors.successSurface
        : t.surfaceSunken;

  return (
    <View style={[styles.banner, { borderColor: t.separator, backgroundColor: bgColor }]}>
      <View style={styles.bannerHeader}>
        <Icon name={iconName} size={18} color={accentColor} strokeWidth={2} />
        {title ? <Text style={[styles.bannerTitle, { color: accentColor }]}>{title}</Text> : null}
      </View>
      {children ? <Text style={[styles.bannerBody, { color: t.textPrimary }]}>{children}</Text> : null}
      {actions ? <View style={{ marginTop: spacing.sm }}>{actions}</View> : null}
    </View>
  );
}

export function EmptyState({
  text,
  title,
  action,
}: {
  text: string;
  title?: string;
  action?: ReactNode;
}) {
  const t = useTokens();
  return (
    <View style={styles.empty}>
      <View style={[styles.emptyIconWrap, { backgroundColor: t.surfaceSunken, borderColor: t.separator }]}>
        <Icon name="shield" size={32} color={t.textSecondary} strokeWidth={1.5} />
      </View>
      {title ? <Text style={[styles.emptyTitle, { color: t.textPrimary }]}>{title}</Text> : null}
      <Text style={[styles.emptyText, { color: t.textSecondary }]}>{text}</Text>
      {action ? <View style={{ marginTop: spacing.md }}>{action}</View> : null}
    </View>
  );
}

export function LoadingView({ text = 'Loading…' }: { text?: string }) {
  const t = useTokens();
  return (
    <View style={[styles.empty, { backgroundColor: t.bg, flex: 1 }]}>
      <ActivityIndicator size="large" color={t.accent} />
      <Text style={[styles.emptyText, { color: t.textSecondary, marginTop: spacing.md }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  scrollContent: { padding: spacing.md, paddingBottom: spacing.xl * 2, gap: spacing.md },
  headerBlock: { marginBottom: spacing.xs },
  screenTitle: { fontSize: 28, fontWeight: '700', letterSpacing: -0.4 },
  screenSubtitle: { fontSize: 14, marginTop: spacing.xs, lineHeight: 20 },
  footer: {
    padding: spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  card: {
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: spacing.sm,
  },
  button: {
    borderRadius: radius.md,
    paddingVertical: 14,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 50,
  },
  buttonLarge: { paddingVertical: 20, minHeight: 68, borderRadius: radius.lg },
  buttonContent: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  buttonText: { fontSize: 15, fontWeight: '600', letterSpacing: 0.1 },
  buttonTextLarge: { fontSize: 18, fontWeight: '700' },
  badge: {
    alignSelf: 'flex-start',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  badgeText: { fontSize: 11, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.4 },
  field: { gap: 6 },
  fieldLabel: { fontWeight: '600', fontSize: 13, letterSpacing: 0.1 },
  fieldHint: { fontSize: 12, lineHeight: 16 },
  input: {
    borderRadius: radius.md,
    paddingHorizontal: 16,
    paddingVertical: 13,
    fontSize: 16,
    minHeight: 50,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
  },
  toggleTexts: { flex: 1, gap: 2 },
  toggleLabel: { fontSize: 15, fontWeight: '600' },
  toggleDescription: { fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: spacing.md, paddingVertical: 6 },
  rowLabel: { fontSize: 14, flexShrink: 1 },
  rowValue: { fontSize: 14, fontWeight: '600', flexShrink: 2, textAlign: 'right' },
  rowValueContainer: { flexShrink: 2, alignItems: 'flex-end' },
  banner: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    gap: 6,
  },
  bannerHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs + 2 },
  bannerTitle: { fontWeight: '700', fontSize: 13, textTransform: 'uppercase', letterSpacing: 0.5 },
  bannerBody: { fontSize: 13, lineHeight: 19 },
  empty: { alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.xs },
  emptyIconWrap: {
    width: 64,
    height: 64,
    borderRadius: 32,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: spacing.xs,
  },
  emptyTitle: { fontSize: 16, fontWeight: '700' },
  emptyText: { fontSize: 14, textAlign: 'center', lineHeight: 20 },
});
