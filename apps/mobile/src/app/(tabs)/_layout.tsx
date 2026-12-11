import { Tabs } from 'expo-router';
import { useTheme } from '../../context/ThemeContext';
import i18n from '../../locales';
import { BottomTabBar } from '../../components/neon/BottomTabBar';

const TABS: { name: string; key: string }[] = [
    { name: 'index', key: 'home' },
    { name: 'paid', key: 'paid' },
    { name: 'vip', key: 'vip' },
    { name: 'wins', key: 'analysis' },
    { name: 'market', key: 'market' },
];

export default function TabLayout() {
    const { themeColors } = useTheme();

    return (
        <Tabs
            tabBar={(props) => <BottomTabBar {...props} />}
            screenOptions={{
                headerShown: false,
                sceneStyle: { backgroundColor: themeColors.background },
            }}
        >
            {TABS.map(({ name, key }) => (
                <Tabs.Screen
                    key={name}
                    name={name}
                    options={{ title: i18n.t(`tabs.${key}`) }}
                />
            ))}
        </Tabs>
    );
}
