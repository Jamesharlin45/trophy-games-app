/**
 * BottomTabBar — compact, rounded, accent-bordered tab bar.
 *
 * The bar is rendered by expo-router via the `tabBar` prop so it can be styled
 * as one rounded container with a faint accent glow layer. It never overlays
 * screen content: the navigator reserves its height, and the safe-area inset is
 * added below so Android gesture navigation stays clear.
 */

import type { ComponentType } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { BarChart3, Crown, Gem, Home, Store } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { ACCENT_BORDER_ALPHA } from './tokens';

type IconComponent = ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

const ICONS: Record<string, IconComponent> = {
    index: Home,
    paid: Gem,
    vip: Crown,
    wins: BarChart3,
    market: Store,
};

const LABEL_KEYS: Record<string, string> = {
    index: 'home',
    paid: 'paid',
    vip: 'vip',
    wins: 'analysis',
    market: 'market',
};

export interface BottomTabItemProps {
    label: string;
    focused: boolean;
    icon: IconComponent;
    onPress: () => void;
    testID?: string;
}

/** One tab: outline icon, 11px label and a glowing 3px active bar. */
export function BottomTabItem({ label, focused, icon: Icon, onPress, testID }: BottomTabItemProps) {
    const { themeColors } = useTheme();
    const color = focused ? themeColors.accent : themeColors.textSecondary;

    return (
        <TouchableOpacity
            accessibilityRole="tab"
            accessibilityState={{ selected: focused }}
            accessibilityLabel={label}
            activeOpacity={0.8}
            onPress={onPress}
            style={styles.item}
            testID={testID}
        >
            <Icon size={22} color={color} strokeWidth={focused ? 2.2 : 1.9} />
            <Text
                numberOfLines={1}
                style={[styles.label, { color, fontWeight: focused ? '700' : '500' }]}
            >
                {label}
            </Text>
            {focused ? (
                <View style={styles.activeIndicator} pointerEvents="none">
                    <View style={[styles.activeBarGlow, { backgroundColor: themeColors.accent }]} />
                    <View style={[styles.activeBar, { backgroundColor: themeColors.accent }]} />
                </View>
            ) : (
                <View style={styles.activeIndicator} />
            )}
        </TouchableOpacity>
    );
}

export function BottomTabBar({ state, descriptors, navigation }: BottomTabBarProps) {
    const { themeColors, isDark } = useTheme();
    const insets = useSafeAreaInsets();

    return (
        <View
            style={[
                styles.outer,
                {
                    paddingBottom: insets.bottom,
                    backgroundColor: themeColors.background,
                },
            ]}
        >
            <View
                testID="bottom-tab-bar"
                style={[
                    styles.bar,
                    {
                        backgroundColor: themeColors.surface,
                        borderColor: `${themeColors.accent}${alphaHex(ACCENT_BORDER_ALPHA)}`,
                    },
                ]}
            >
                <View
                    pointerEvents="none"
                    style={[
                        styles.glow,
                        {
                            backgroundColor: themeColors.accent,
                            borderRadius: 22,
                            opacity: isDark ? 0.09 : 0.04,
                        },
                    ]}
                />
                <View style={styles.row}>
                    {state.routes.map((route, index) => {
                        const focused = state.index === index;
                        const options = descriptors[route.key]?.options;
                        const rawLabel = options?.title ?? route.name;
                        const label = LABEL_KEYS[route.name]
                            ? // The title is already localized; fall back to the map key.
                              (typeof rawLabel === 'string' ? rawLabel : LABEL_KEYS[route.name])
                            : route.name;

                        const onPress = () => {
                            const event = navigation.emit({
                                type: 'tabPress',
                                target: route.key,
                                canPreventDefault: true,
                            });
                            if (!focused && !event.defaultPrevented) {
                                navigation.navigate(route.name);
                            }
                        };

                        return (
                            <BottomTabItem
                                key={route.key}
                                label={label}
                                focused={focused}
                                icon={ICONS[route.name] ?? Home}
                                onPress={onPress}
                                testID={`bottom-tab-${route.name}`}
                            />
                        );
                    })}
                </View>
            </View>
        </View>
    );
}

function alphaHex(alpha: number): string {
    return Math.round(Math.min(1, Math.max(0, alpha)) * 255)
        .toString(16)
        .padStart(2, '0');
}

const styles = StyleSheet.create({
    outer: {
        paddingHorizontal: 8,
    },
    bar: {
        minHeight: 60,
        borderTopLeftRadius: 22,
        borderTopRightRadius: 22,
        borderBottomLeftRadius: 0,
        borderBottomRightRadius: 0,
        borderTopWidth: 1,
        borderLeftWidth: 1,
        borderRightWidth: 1,
        overflow: 'hidden',
    },
    glow: {
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'stretch',
        minHeight: 60,
    },
    item: {
        flex: 1,
        minHeight: 60,
        minWidth: 44,
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: 8,
        paddingBottom: 4,
        gap: 2,
    },
    label: {
        fontSize: 11,
        letterSpacing: 0.1,
    },
    activeIndicator: {
        width: 24,
        height: 6,
        marginTop: 2,
        alignItems: 'center',
        justifyContent: 'flex-end',
    },
    activeBarGlow: {
        position: 'absolute',
        bottom: 0,
        width: 24,
        height: 6,
        borderRadius: 3,
        opacity: 0.18,
    },
    activeBar: {
        width: 18,
        height: 3,
        borderRadius: 1.5,
    },
});
