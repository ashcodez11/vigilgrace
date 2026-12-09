/**
 * Reusable Apple-inspired Image component with smooth loading transitions,
 * animated skeleton placeholder, error fallback, and accessibility support.
 */

import { useState } from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Image, type ImageContentFit, type ImageSource } from 'expo-image';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import { radius, spacing } from '../theme';
import { Icon, type IconName } from './Icon';
import { useTokens } from './use-tokens';

export interface VigilImageProps {
  source: string | ImageSource | number | null | undefined;
  aspectRatio?: number;
  width?: number | `${number}%`;
  height?: number;
  borderRadius?: number;
  contentFit?: ImageContentFit;
  accessibilityLabel: string;
  fallbackIcon?: IconName;
  fallbackLabel?: string;
  style?: StyleProp<ViewStyle>;
}

export function VigilImage({
  source,
  aspectRatio = 16 / 9,
  width = '100%',
  height,
  borderRadius = radius.md,
  contentFit = 'cover',
  accessibilityLabel,
  fallbackIcon = 'shield',
  fallbackLabel,
  style,
}: VigilImageProps) {
  const t = useTokens();
  const reduce = useReducedMotion();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const opacity = useSharedValue(0.4);

  // Smooth breathing skeleton animation during image load
  useState(() => {
    if (!reduce) {
      opacity.set(
        withRepeat(
          withSequence(
            withTiming(0.85, { duration: 900 }),
            withTiming(0.4, { duration: 900 }),
          ),
          -1,
          true,
        ),
      );
    }
    return () => cancelAnimation(opacity);
  });

  const skeletonStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  const hasSource = Boolean(
    source && (typeof source === 'number' || (typeof source === 'string' && source.trim()) || (typeof source === 'object' && 'uri' in source && source.uri)),
  );

  if (!hasSource || error) {
    return (
      <View
        accessible
        accessibilityRole="image"
        accessibilityLabel={accessibilityLabel}
        style={[
          styles.fallbackContainer,
          {
            backgroundColor: t.surfaceSunken,
            borderColor: t.separator,
            borderRadius,
            aspectRatio: height ? undefined : aspectRatio,
            width,
            height,
          },
          style,
        ]}
      >
        <Icon name={fallbackIcon} size={28} color={t.textSecondary} strokeWidth={1.5} />
        {fallbackLabel ? (
          <Text style={[styles.fallbackText, { color: t.textSecondary }]}>{fallbackLabel}</Text>
        ) : null}
      </View>
    );
  }

  return (
    <View
      style={[
        styles.container,
        {
          borderRadius,
          aspectRatio: height ? undefined : aspectRatio,
          width,
          height,
          backgroundColor: t.surfaceSunken,
          borderColor: t.separator,
        },
        style,
      ]}
    >
      {loading ? (
        <Animated.View
          style={[
            StyleSheet.absoluteFill,
            styles.skeleton,
            { backgroundColor: t.surfaceElevated },
            skeletonStyle,
          ]}
        />
      ) : null}

      <Image
        source={source as ImageSource}
        contentFit={contentFit}
        accessibilityLabel={accessibilityLabel}
        onLoadEnd={() => setLoading(false)}
        onError={() => {
          setLoading(false);
          setError(true);
        }}
        transition={200}
        style={[StyleSheet.absoluteFill, { borderRadius }]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    alignItems: 'center',
  },
  skeleton: {
    zIndex: 1,
  },
  fallbackContainer: {
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.md,
    gap: spacing.xs,
  },
  fallbackText: {
    fontSize: 12,
    fontWeight: '500',
    textAlign: 'center',
  },
});
