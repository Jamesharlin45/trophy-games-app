/**
 * Card — the base surface of the design system.
 *
 * Deep-black friendly: a vertical gradient surface, a 1px accent border at
 * 30–35% opacity and a soft accent halo drawn by an absolutely-positioned
 * View (never elevation/shadow, so Android and iOS match). The halo is
 * pointer-events:none and childless so it never affects hit-testing or layout.
 */

import { StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import type { ReactNode } from 'react';
import { LinearGradient } from 'expo-linear-gradient';
import { useTheme } from '../../context/ThemeContext';
import { glowLayerStyle, neonAccentBorder } from '../neon/tokens';

export interface CardProps {
    children: ReactNode;
    style?: StyleProp<ViewStyle>;
    /** Border radius; defaults to the compact 14px card radius. */
    radius?: number;
    /** Slightly stronger accent border for the currently selected item. */
    selected?: boolean;
    /** Set false when the child controls its own padding. */
    padded?: boolean;
    accessibilityLabel?: string;
    testID?: string;
}

export function Card({
    children,
    style,
    radius = 14,
    selected = false,
    padded = true,
    accessibilityLabel,
    testID,
}: CardProps) {
    const { themeColors, isDark } = useTheme();
    const styles = getStyles();

    return (
        <View
            testID={testID}
            style={[
                styles.card,
                {
                    borderRadius: radius,
                    borderColor: neonAccentBorder(themeColors, isDark, selected),
                },
                style,
            ]}
            accessibilityLabel={accessibilityLabel}
        >
            <View pointerEvents="none" style={glowLayerStyle(themeColors, isDark, radius)} />
            <LinearGradient
                pointerEvents="none"
                colors={isDark
                    ? [themeColors.surfaceAlt, themeColors.surface]
                    : [themeColors.surface, themeColors.surfaceAlt]}
                start={{ x: 0.5, y: 0 }}
                end={{ x: 0.5, y: 1 }}
                style={[StyleSheet.absoluteFill, { borderRadius: radius }]}
            />
            <View style={[styles.inner, padded && styles.padded]}>{children}</View>
        </View>
    );
}

function getStyles() {
    return StyleSheet.create({
        card: {
            borderWidth: 1,
            backgroundColor: 'transparent',
        },
        inner: {
            // Keeps the content above the gradient/halo layers.
            zIndex: 1,
        },
        padded: {
            paddingHorizontal: 14,
            paddingVertical: 12,
        },
    });
}
