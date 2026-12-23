import { useEffect } from 'react';
import { Stack, router } from 'expo-router';

import { useAuthStore } from '@/state/auth-store';
import { useTokens } from '@/ui/vigil/use-tokens';

export default function AuthLayout() {
  const t = useTokens();
  const status = useAuthStore((s) => s.status);

  useEffect(() => {
    if (status === 'signedIn') router.replace('/');
  }, [status]);

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: t.bg },
      }}
    />
  );
}
