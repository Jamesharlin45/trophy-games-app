/**
 * MembershipPill — compact header badge for the current membership.
 *
 * Free is a quiet outline pill; VIP / Premium use the brand gold tokens (never
 * the user-selected accent) with a crown / gem glyph, matching the plan cards.
 */

import { StyleSheet, Text, View } from 'react-native';
import { Crown, Gem } from 'lucide-react-native';
import { useTheme } from '../../context/ThemeContext';
import { useMembershipAccess } from '../../hooks/useMembershipAccess';
import i18n from '../../locales';

export function MembershipPill() {
    const { themeColors } = useTheme();
    const { vip, paid, loading } = useMembershipAccess();

    const premium = !vip && paid;
    const gold = vip || premium;
    const label = vip
        ? i18n.t('tierBadge.vip')
        : premium
            ? i18n.t('tierBadge.paid')
            : i18n.t('membershipPill.free');
    const color = gold ? themeColors.gold : themeColors.textSecondary;
    const Icon = vip ? Crown : premium ? Gem : null;

    return (
        <View
            testID="membership-pill"
            accessibilityLabel={`${i18n.t('membershipPill.label')}: ${label}`}
            style={[
                styles.pill,
                {
                    backgroundColor: gold ? themeColors.surface : themeColors.surfaceAlt,
                    borderColor: gold ? themeColors.gold : themeColors.border,
                    opacity: loading && !gold ? 0.7 : 1,
                },
            ]}
        >
            {Icon ? <Icon size={11} color={color} strokeWidth={2.4} /> : null}
            <Text
                numberOfLines={1}
                style={[styles.label, { color }]}
            >
                {label}
            </Text>
        </View>
    );
}

const styles = StyleSheet.create({
    pill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        minHeight: 24,
        paddingHorizontal: 8,
        borderRadius: 12,
        borderWidth: 1,
        marginRight: 4,
    },
    label: {
        fontSize: 10,
        fontWeight: '800',
        letterSpacing: 0.3,
        textTransform: 'uppercase',
    },
});
