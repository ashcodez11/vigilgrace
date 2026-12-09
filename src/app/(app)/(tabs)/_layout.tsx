import { Tabs } from 'expo-router';
import { Platform, StyleSheet } from 'react-native';

import { Icon, type IconName } from '@/ui/vigil/Icon';
import { useTokens } from '@/ui/vigil/use-tokens';
import { haptic } from '@/ui/vigil/haptics';

function TabBarIcon({ name, color }: { name: IconName; color: string }) {
  return <Icon name={name} size={22} color={color} strokeWidth={1.8} />;
}

export default function TabsLayout() {
  const t = useTokens();

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: t.surface,
          borderTopColor: t.separator,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: Platform.OS === 'ios' ? 88 : 64,
          paddingTop: 8,
          paddingBottom: Platform.OS === 'ios' ? 28 : 10,
        },
        tabBarActiveTintColor: t.accent,
        tabBarInactiveTintColor: t.textSecondary,
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: '600',
          letterSpacing: 0.1,
        },
        sceneStyle: { backgroundColor: t.bg },
      }}
      screenListeners={{
        tabPress: () => {
          haptic('select');
        },
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Safety',
          tabBarLabel: 'Safety',
          tabBarIcon: ({ color }) => <TabBarIcon name="shield-alert" color={String(color)} />,
        }}
      />
      <Tabs.Screen
        name="contacts"
        options={{
          title: 'Contacts',
          tabBarLabel: 'Contacts',
          tabBarIcon: ({ color }) => <TabBarIcon name="contacts" color={String(color)} />,
        }}
      />
      {/* Emergency helplines: always one tap away, and public (no session). */}
      <Tabs.Screen
        name="help"
        options={{
          title: 'Emergency Help',
          tabBarLabel: 'Help',
          tabBarIcon: ({ color }) => <TabBarIcon name="phone" color={String(color)} />,
        }}
      />
      <Tabs.Screen
        name="history"
        options={{
          title: 'History',
          tabBarLabel: 'History',
          tabBarIcon: ({ color }) => <TabBarIcon name="history" color={String(color)} />,
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: 'Settings',
          tabBarLabel: 'Settings',
          tabBarIcon: ({ color }) => <TabBarIcon name="sliders" color={String(color)} />,
        }}
      />
    </Tabs>
  );
}
