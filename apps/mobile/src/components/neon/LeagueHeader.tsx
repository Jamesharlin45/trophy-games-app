/**
 * LeagueHeader — compact 36px sticky section header for grouped match lists.
 * League logo (20px) + name (14px bold) and a count pill on the right.
 */

import { Image, StyleSheet, Text, View } from 'react-native';
import { useTheme } from '../../context/ThemeContext';
import type { ThemeColors } from '../../theme/colors';
import { Pill } from '../design/Pill';
import { controlHeights, spacing, typeScale } from '../../theme/scales';

export interface LeagueHeaderProps {
    league: string;
    country?: string;
    logo?: string;
    count: number;
}

export function LeagueHeader({ league, logo, count }: LeagueHeaderProps) {
    const { themeColors } = useTheme();
    const styles = getStyles(themeColors);

    return (
        <View
            style={styles.header}
            testID="league-header"
            accessibilityLabel={league}
        >
            {logo ? (
                <Image source={{ uri: logo }} style={styles.logo} resizeMode="contain" />
            ) : null}

            <Text style={[styles.name, { color: themeColors.onSurface }]} numberOfLines={1}>
                {league}
            </Text>

            <Pill label={String(count)} tone="neutral" style={styles.count} />
        </View>
    );
}

function getStyles(themeColors: ThemeColors) {
    return StyleSheet.create({
        header: {
            height: controlHeights.leagueHeader,
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            paddingHorizontal: spacing.md,
            backgroundColor: themeColors.background,
        },
        logo: {
            width: 20,
            height: 20,
            borderRadius: 6,
        },
        name: {
            flex: 1,
            minWidth: 0,
            fontSize: typeScale.base,
            fontWeight: '700',
        },
        count: {
            minWidth: 28,
        },
    });
}
