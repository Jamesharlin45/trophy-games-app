/**
 * TierBadge — the single tier vocabulary for every match surface.
 *
 * The internal tier value stays `paid`; the badge label is PREMIUM. A locked
 * tier adds a lock icon for users without the matching membership. Fills come
 * from theme tokens (tierFree / tierVip / tierPaid) and the label uses
 * onColor(), which keeps contrast above the WCAG AA 4.5:1 threshold.
 */

import { StyleSheet, Text, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { Crown, Gem, Lock } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { useTheme } from '../context/ThemeContext';
import type { ThemeColors } from '../theme/colors';
import type { MatchTier } from '../api/client';
import { onColor } from './neon/tokens';
import i18n from '../locales';

export type BadgeTier = Exclude<MatchTier, 'unassigned'>;

export type TierFillToken = 'tierFree' | 'tierVip' | 'tierPaid';

export interface TierBadgeSpec {
    /** Translation key under `tierBadge` (en / fr / es). */
    labelKey: BadgeTier;
    /** Stable icon name shared with tests and accessibility labels. */
    iconName: 'none' | 'crown' | 'gem';
    Icon?: LucideIcon;
    fillToken: TierFillToken;
}

/** ONE mapping for Home, VIP, Premium, Analysis rows and match details. */
export const TIER_BADGES: Record<BadgeTier, TierBadgeSpec> = {
    free: { labelKey: 'free', iconName: 'none', fillToken: 'tierFree' },
    vip: { labelKey: 'vip', iconName: 'crown', Icon: Crown, fillToken: 'tierVip' },
    paid: { labelKey: 'paid', iconName: 'gem', Icon: Gem, fillToken: 'tierPaid' },
};

/** Unknown / legacy tiers render as the free badge rather than disappearing. */
export function tierBadgeFor(tier: MatchTier | undefined): TierBadgeSpec {
    return tier === 'vip' || tier === 'paid' ? TIER_BADGES[tier] : TIER_BADGES.free;
}

/** Lock rule used by rows and the match detail header. */
export function isTierLocked(
    tier: MatchTier | undefined,
    access: { paid: boolean; vip: boolean },
): boolean {
    if (tier === 'vip') return !access.vip;
    if (tier === 'paid') return !access.paid;
    return false;
}

export interface TierBadgeProps {
    tier?: MatchTier;
    /** True when this user cannot open the prediction for this tier. */
    locked?: boolean;
    style?: StyleProp<ViewStyle>;
}

export function TierBadge({ tier, locked = false, style }: TierBadgeProps) {
    const { themeColors } = useTheme();
    const styles = getStyles(themeColors);
    const spec = tierBadgeFor(tier);
    const fill = themeColors[spec.fillToken];
    const labelColor = onColor(fill);
    const label = i18n.t(`tierBadge.${spec.labelKey}`);
    const TierIcon = spec.Icon;

    return (
        <View
            style={[styles.badge, { backgroundColor: fill }, style]}
            accessibilityLabel={locked ? `${label} — ${i18n.t('tierBadge.locked')}` : label}
        >
            {TierIcon ? (
                <TierIcon
                    size={11}
                    color={labelColor}
                    testID={`tier-icon-${spec.iconName}`}
                />
            ) : null}
            <Text style={[styles.label, { color: labelColor }]}>{label}</Text>
            {locked ? (
                <Lock size={11} color={labelColor} testID="tier-lock-icon" />
            ) : null}
        </View>
    );
}

function getStyles(themeColors: ThemeColors) {
    return StyleSheet.create({
        badge: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 4,
            minHeight: 24,
            paddingHorizontal: 8,
            borderRadius: 12,
            borderWidth: 1,
            alignSelf: 'flex-start',
            borderColor: themeColors.border,
        },
        label: {
            fontSize: 10,
            fontWeight: '700',
            letterSpacing: 0.4,
        },
    });
}
