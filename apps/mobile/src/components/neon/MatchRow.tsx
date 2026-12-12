/**
 * MatchRow — one compact 64px match row inside a Card.
 *
 * Layout:
 *  - Left 48px time column: kickoff time (+ date only when it differs from the
 *    selected day) or the final/live score.
 *  - Two team lines, each with a 24px crest and a 14px semibold name.
 *  - Right: the 10px tier pill and a chevron.
 *  - A 3px accent line in the tier colour runs down the left edge.
 *
 * The league name is never repeated inside a row (the LeagueHeader shows it),
 * and there is no odds/lock line — finished rows show their result badge in the
 * caller-provided footer (Analysis).
 */

import { StyleSheet, Text, View } from 'react-native';
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react-native';
import { useRouter } from 'expo-router';
import { TeamCrest } from '../TeamCrest';
import { PressScale } from '../PressScale';
import { useTheme } from '../../context/ThemeContext';
import type { ThemeColors } from '../../theme/colors';
import type { ApiMatch } from '../../api/client';
import i18n from '../../locales';
import { localDayKey } from '../../utils/dates';
import { isMatchLockedForViewer, normalizeResultKind } from '../../utils/matchData';
import { Card } from '../design/Card';
import { TierBadge, tierBadgeFor } from '../TierBadge';
import { radius, spacing, typeScale } from '../../theme/scales';

export interface MatchRowProps {
    match: ApiMatch;
    access: { paid: boolean; vip: boolean };
    /** Optional extra content under the row (result badge + pick line). */
    footer?: ReactNode;
    /** The day the list is showing; hides the per-row date when it matches. */
    selectedDate?: string;
    /** Analysis uses this to mask locked finished tips (History rule elsewhere). */
    lockFinished?: boolean;
    onOpen?: (match: ApiMatch) => void;
}

function isLiveStatus(status?: string): boolean {
    if (!status) return false;
    return status.includes('Live') || status === 'Halftime' || status === 'HT';
}

function isFinishedStatus(status?: string): boolean {
    return status === 'Finished' || status === 'FT' || status === 'AET' || status === 'PEN';
}

function isFinished(match: ApiMatch): boolean {
    const result = match.result;
    return Boolean(result && result !== 'pending') || isFinishedStatus(match.status);
}

function isPostponedStatus(status?: string): boolean {
    return status === 'PST' || status?.toLowerCase().includes('postpon') === true;
}

function kickoffParts(match: ApiMatch): { time: string; date: string; dayKey: string } {
    const kickoff = new Date(match.timestamp);
    if (Number.isNaN(kickoff.getTime())) return { time: '—', date: '', dayKey: '' };
    return {
        time: kickoff.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        date: kickoff.toLocaleDateString([], { month: 'short', day: '2-digit' }),
        dayKey: localDayKey(kickoff),
    };
}

export function MatchRow({ match, access, footer, selectedDate, onOpen }: MatchRowProps) {
    const router = useRouter();
    const { themeColors } = useTheme();
    const styles = getStyles(themeColors);

    const openDetail = () => {
        if (onOpen) {
            onOpen(match);
            return;
        }
        router.push({
            pathname: '/match/[id]',
            params: { id: match.id, matchData: encodeURIComponent(JSON.stringify(match)) },
        });
    };

    const live = isLiveStatus(match.status);
    const finished = isFinished(match);
    const postponed = isPostponedStatus(match.status);
    const showScore =
        (live || finished) && match.homeScore !== undefined && match.awayScore !== undefined;

    const kickoff = kickoffParts(match);
    // Only show the date when the row is not on the selected day.
    const showDate = Boolean(kickoff.date) && (!selectedDate || kickoff.dayKey !== selectedDate);

    const tierSpec = tierBadgeFor(match.matchType);
    const tierColor = themeColors[tierSpec.fillToken];
    // Settled history is open to everyone; unsettled premium stays locked.
    const tierLocked = isMatchLockedForViewer(match, access);

    const primaryLabel = live
        ? i18n.t('matchCard.live')
        : finished
            ? i18n.t('matchDetail.statusFinished')
            : postponed
                ? i18n.t('matchCard.postponed')
                : kickoff.time;

    const secondaryLabel = live
        ? 'LIVE'
        : finished
            ? i18n.t('matchDetail.statusFinished')
            : postponed
                ? 'PST'
                : showDate
                    ? kickoff.date
                    : '';

    const resultKind = normalizeResultKind(match.result);
    const resultText = resultKind === 'win'
        ? i18n.t('wins.resultWin')
        : resultKind === 'lose'
            ? i18n.t('wins.resultLoss')
            : resultKind === 'void'
                ? i18n.t('wins.resultVoid')
                : '';

    return (
        <Card style={styles.card} padded={false} testID={`match-row-${match.id}`}>
            <PressScale
                style={styles.press}
                onPress={openDetail}
                accessibilityRole="link"
                accessibilityLabel={`${match.homeTeam} vs ${match.awayTeam}`}
            >
                <View
                    pointerEvents="none"
                    style={[styles.tierLine, { backgroundColor: tierColor }]}
                />

                <View style={styles.timeCol}>
                    {showScore ? (
                        <>
                            <Text style={[styles.score, { color: themeColors.onSurface }]} numberOfLines={1}>
                                {`${match.homeScore}-${match.awayScore}`}
                            </Text>
                            <Text style={[styles.meta, { color: live ? themeColors.accent : themeColors.textSecondary }]} numberOfLines={1}>
                                {secondaryLabel}
                            </Text>
                        </>
                    ) : (
                        <>
                            <Text style={[styles.time, { color: themeColors.text }]} numberOfLines={1}>
                                {primaryLabel}
                            </Text>
                            {secondaryLabel ? (
                                <Text style={[styles.meta, { color: themeColors.textSecondary }]} numberOfLines={1}>
                                    {secondaryLabel}
                                </Text>
                            ) : null}
                        </>
                    )}
                </View>

                <View style={styles.body}>
                    <View style={styles.teamLine}>
                        <TeamCrest uri={match.homeTeamLogo} name={match.homeTeam} size={24} />
                        <Text
                            style={[styles.teamName, { color: themeColors.onSurface }]}
                            numberOfLines={1}
                        >
                            {match.homeTeam}
                        </Text>
                    </View>
                    <View style={styles.teamLine}>
                        <TeamCrest uri={match.awayTeamLogo} name={match.awayTeam} size={24} />
                        <Text
                            style={[styles.teamName, { color: themeColors.onSurface }]}
                            numberOfLines={1}
                        >
                            {match.awayTeam}
                        </Text>
                    </View>
                </View>

                <View style={styles.rightCol}>
                    {finished && resultText ? (
                        <Text style={[styles.result, {
                            color: resultKind === 'win'
                                ? themeColors.success
                                : resultKind === 'lose'
                                    ? themeColors.danger
                                    : themeColors.textSecondary,
                        }]}>
                            {resultText}
                        </Text>
                    ) : null}
                    <TierBadge tier={match.matchType} locked={tierLocked} />
                    <ChevronRight size={16} color={themeColors.textSecondary} />
                </View>
            </PressScale>

            {footer}
        </Card>
    );
}

function getStyles(themeColors: ThemeColors) {
    return StyleSheet.create({
        card: {
            marginVertical: spacing.xs,
            overflow: 'hidden',
        },
        press: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minHeight: 64,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
        },
        tierLine: {
            position: 'absolute',
            left: 0,
            top: 8,
            bottom: 8,
            width: 3,
            borderRadius: 2,
        },
        timeCol: {
            width: 48,
            alignItems: 'flex-start',
            justifyContent: 'center',
            gap: 1,
            paddingLeft: spacing.xs,
        },
        time: {
            fontSize: typeScale.secondary,
            fontWeight: '700',
            letterSpacing: 0.2,
        },
        score: {
            fontSize: typeScale.base,
            fontWeight: '800',
            letterSpacing: -0.2,
            fontVariant: ['tabular-nums'],
        },
        meta: {
            fontSize: typeScale.micro,
            fontWeight: '600',
            letterSpacing: 0.2,
        },
        body: {
            flex: 1,
            minWidth: 0,
            gap: spacing.xs,
        },
        teamLine: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minWidth: 0,
        },
        teamName: {
            flex: 1,
            minWidth: 0,
            fontSize: typeScale.base,
            fontWeight: '600',
        },
        rightCol: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xs,
        },
        result: {
            fontSize: typeScale.micro,
            fontWeight: '800',
            letterSpacing: 0.3,
        },
        // Exposed for grouped lists that need a hairline above the footer.
        footerDivider: {
            height: 1,
            backgroundColor: themeColors.border,
            marginHorizontal: spacing.md,
            borderRadius: radius.chip,
        },
    });
}
