import { Stack } from 'expo-router';

import { useTokens } from '@/ui/vigil/use-tokens';

export default function AppLayout() {
  const t = useTokens();

  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: t.surface },
        headerTintColor: t.textPrimary,
        headerTitleStyle: { fontWeight: '700' },
        headerShadowVisible: false,
        contentStyle: { backgroundColor: t.bg },
      }}
    >
      {/* Primary screens live in the (tabs) group, which renders the tab bar. */}
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      {/*
       * These screens render their own <Screen title subtitle> header, so the
       * navigator header carries only the back affordance. Repeating the title
       * in both places showed every heading twice.
       */}
      <Stack.Screen name="motion" options={{ title: '' }} />
      <Stack.Screen name="voice" options={{ title: '' }} />
      <Stack.Screen name="security" options={{ title: '' }} />
      <Stack.Screen name="profile" options={{ title: '' }} />
      <Stack.Screen name="design-system" options={{ title: '' }} />
      <Stack.Screen name="safe-locations" options={{ title: '' }} />
      <Stack.Screen name="safe-routes" options={{ title: '' }} />
      <Stack.Screen name="support" options={{ title: '' }} />
    </Stack>
  );
}
