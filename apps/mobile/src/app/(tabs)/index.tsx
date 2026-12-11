import {
    View,
    Text,
    ScrollView,
    TouchableOpacity,
    StyleSheet,
    RefreshControl,
    TextInput,
} from 'react-native';
import { Zap, Search, ChevronRight, Crown, Send, ArrowRight } from 'lucide-react-native';
import { useState, useCallback, useMemo } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import { MatchSectionList } from '../../components/neon/MatchSectionList';
import { DatePickerStrip } from '../../components/DatePickerStrip';
import { SkeletonList } from '../../components/Skeleton';
import { Card } from '../../components/design/Card';
import { Badge } from '../../components/design/Badge';
import type { BadgeTone } from '../../components/design/Badge';
import { readableAccent } from '../../components/neon/tokens';
import { useTheme } from '../../context/ThemeContext';
import { radius, spacing, typeScale } from '../../theme/scales';
import i18n from '../../locales';
import { api } from '../../api/client';
import type { HistoryResponse } from '../../api/client';
import { useApiQuery, useScreenQuery } from '../../hooks/useLiveQuery';
import { safeString } from '../../utils/safeData';
import { isMaskedPrediction, pickTextFrom, scoreText } from '../../utils/matchData';
import { joinTelegram } from '../../lib/telegram';
import { withErrorBoundary } from '../../components/ScreenErrorBoundary';
import { ScreenErrorState } from '../../components/ScreenErrorState';
import { useNoConnectionDialog } from '../../hooks/useNoConnectionDialog';
import { useMembershipAccess } from '../../hooks/useMembershipAccess';
import { isTierLocked } from '../../components/TierBadge';

const toTitleCase = (str: string) =>
    str.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

type HistoryMatch = HistoryResponse['matches'][number];
type ResultKind = Extract<BadgeTone, 'win' | 'lose' | 'void' | 'pending'>;

function resultKindOf(result: HistoryMatch['result']): ResultKind {
    if (result === 'win' || result === 'won') return 'win';
    if (result === 'lose' || result === 'lost') return 'lose';
    if (result === 'void' || result === 'draw') return 'void';
    return 'pending';
}

function expiryLabel(value: string | null): string | null {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

function FreeTipsScreen() {
    const router = useRouter();
    const [selectedLeague, setSelectedLeague] = useState(i18n.t('common.all'));
    const [selectedDate, setSelectedDate] = useState(new Date().toISOString().split('T')[0]);
    const access = useMembershipAccess();
    const { themeColors } = useTheme();
    const styles = getStyles();
    const accent = readableAccent(themeColors);
    const gold = themeColors.gold;

    const {
        data: matchesData,
        error,
        loading,
        refetch,
    } = useScreenQuery(
        () => api.matches.byTypeAndDate('free', selectedDate, 100),
        [selectedDate, access.fetchedAt],
        { pollMs: 60000 },
    );

    const retryConnection = useCallback(async (): Promise<boolean> => {
        try {
            await api.matches.byTypeAndDate('free', selectedDate, 100);
            await refetch();
            return true;
        } catch {
            return false;
        }
    }, [selectedDate, refetch]);
    const connection = useNoConnectionDialog(error, retryConnection);

    const matches = useMemo(() => matchesData ?? [], [matchesData]);

    const [refreshing, setRefreshing] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');

    const { data: historyData, refetch: refetchHistory } = useApiQuery(
        () => api.matches.history(10, selectedDate, new Date().getTimezoneOffset()),
        [selectedDate, access.fetchedAt],
    );

    const recentResults = useMemo<HistoryMatch[]>(() => {
        const rows = historyData?.matches ?? [];
        return rows
            .filter((row) => resultKindOf(row.result) !== 'pending')
            .slice(0, 3);
    }, [historyData]);

    const wins30d = historyData?.wins30d;
    const losses30d = historyData?.losses30d;
    const hasStats =
        typeof wins30d === 'number' &&
        typeof losses30d === 'number' &&
        wins30d + losses30d > 0;

    const leagueChips = useMemo(() => {
        const counts = new Map<string, number>();
        for (const m of matches) {
            const leagueName = safeString(m.league);
            counts.set(leagueName, (counts.get(leagueName) || 0) + 1);
        }
        return [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([name]) => ({ name, id: name }));
    }, [matches]);

    const filteredMatches = matches.filter((m) => {
        const league = safeString(m.league);
        const homeTeam = safeString(m.homeTeam).toLowerCase();
        const awayTeam = safeString(m.awayTeam).toLowerCase();
        const leagueName = league.toLowerCase();
        const leagueMatch = selectedLeague === i18n.t('common.all') || league === selectedLeague;
        const searchMatch = !searchQuery ||
            homeTeam.includes(searchQuery.toLowerCase()) ||
            awayTeam.includes(searchQuery.toLowerCase()) ||
            leagueName.includes(searchQuery.toLowerCase());
        return leagueMatch && searchMatch;
    });

    const dates = useMemo(() => {
        const d: string[] = [];
        for (let i = -3; i <= 3; i++) {
            const date = new Date();
            date.setDate(date.getDate() + i);
            d.push(date.toISOString().split('T')[0]);
        }
        return d;
    }, []);

    const [dateCounts, setDateCounts] = useState<Record<string, number> | undefined>(undefined);

    const loadDateCounts = useCallback(async () => {
        const from = dates[0];
        const to = dates[dates.length - 1];
        if (!from || !to) {
            setDateCounts(undefined);
            return;
        }
        setDateCounts(undefined);
        try {
            const res = await api.matches.dateCounts(from, to, 'all');
            setDateCounts(res.counts ?? {});
        } catch {
            setDateCounts(undefined);
        }
    }, [dates]);

    useFocusEffect(
        useCallback(() => {
            void loadDateCounts();
        }, [loadDateCounts]),
    );

    const onRefresh = useCallback(async () => {
        connection.arm();
        setRefreshing(true);
        await Promise.all([refetch(), loadDateCounts(), refetchHistory()]);
        setRefreshing(false);
    }, [connection, refetch, loadDateCounts, refetchHistory]);

    if (error && !loading) {
        return (
            <View style={[styles.container, { backgroundColor: themeColors.background }]}>
                <ScreenErrorState
                    message={error.message}
                    onRetry={() => { connection.arm(); void refetch(); }}
                />
            </View>
        );
    }

    const expires = expiryLabel(access.expiresAt);
    const membershipText = access.vip
        ? i18n.t('home.memberVip')
        : access.paid
            ? i18n.t('home.memberPremium')
            : i18n.t('home.memberFree');
    const membershipColor = access.vip || access.paid ? gold : themeColors.textSecondary;

    const header = (
        <View style={styles.header}>
            <Card style={styles.welcomeCard} testID="home-welcome">
                <TouchableOpacity
                    activeOpacity={0.8}
                    onPress={() => router.push('/market')}
                    style={styles.welcomePress}
                    accessibilityRole="button"
                    accessibilityLabel={i18n.t('home.welcomeOpenStore')}
                >
                    <View style={styles.welcomeBody}>
                        <Text style={[styles.welcomeKicker, { color: themeColors.textSecondary }]}>
                            {i18n.t('home.welcomeKicker')}
                        </Text>
                        <Text style={[styles.welcomeTitle, { color: themeColors.text }]} numberOfLines={1}>
                            {i18n.t('home.welcomeTitle')}
                        </Text>
                        <View style={styles.membershipRow}>
                            {access.vip || access.paid ? (
                                <Crown size={12} color={membershipColor} strokeWidth={2.2} />
                            ) : null}
                            <Text style={[styles.membershipText, { color: membershipColor }]} numberOfLines={1}>
                                {membershipText}
                            </Text>
                            {expires ? (
                                <Text style={[styles.membershipText, { color: themeColors.textSecondary }]} numberOfLines={1}>
                                    · {i18n.t('home.memberExpiry', { date: expires })}
                                </Text>
                            ) : null}
                        </View>
                    </View>
                    <ChevronRight size={16} color={themeColors.textSecondary} />
                </TouchableOpacity>
            </Card>

            {hasStats ? (
                <Card style={styles.statsCard} testID="home-stats">
                    <View style={styles.statCell}>
                        <Text style={[styles.statValue, { color: themeColors.success }]}>{wins30d}</Text>
                        <Text style={[styles.statLabel, { color: themeColors.textSecondary }]}>
                            {i18n.t('home.statsWins')}
                        </Text>
                    </View>
                    <View style={[styles.statDivider, { backgroundColor: themeColors.border }]} />
                    <View style={styles.statCell}>
                        <Text style={[styles.statValue, { color: themeColors.danger }]}>{losses30d}</Text>
                        <Text style={[styles.statLabel, { color: themeColors.textSecondary }]}>
                            {i18n.t('home.statsLosses')}
                        </Text>
                    </View>
                    <View style={[styles.statDivider, { backgroundColor: themeColors.border }]} />
                    <View style={styles.statCell}>
                        <Text style={[styles.statValue, { color: themeColors.text }]}>
                            {historyData?.strikeRate30d ?? 0}%
                        </Text>
                        <Text style={[styles.statLabel, { color: themeColors.textSecondary }]}>
                            {i18n.t('home.statsWinRate')}
                        </Text>
                    </View>
                </Card>
            ) : null}

            {!access.vip && !access.paid ? (
                <TouchableOpacity
                    testID="home-premium-banner"
                    activeOpacity={0.85}
                    onPress={() => router.push('/market')}
                    accessibilityRole="button"
                    accessibilityLabel={i18n.t('home.goPremium')}
                    style={[styles.premiumBanner, { borderColor: gold, backgroundColor: themeColors.surface }]}
                >
                    <LinearGradient
                        pointerEvents="none"
                        colors={[`${gold}26`, 'transparent']}
                        start={{ x: 0, y: 0.5 }}
                        end={{ x: 1, y: 0.5 }}
                        style={[StyleSheet.absoluteFill, { borderRadius: radius.card }]}
                    />
                    <Crown size={18} color={gold} strokeWidth={2.2} />
                    <View style={styles.premiumBody}>
                        <Text style={[styles.premiumTitle, { color: gold }]} numberOfLines={1}>
                            {i18n.t('home.goPremium')}
                        </Text>
                        <Text style={[styles.premiumSubtitle, { color: themeColors.textSecondary }]} numberOfLines={1}>
                            {i18n.t('home.goPremiumSub')}
                        </Text>
                    </View>
                    <ChevronRight size={16} color={gold} />
                </TouchableOpacity>
            ) : null}

            <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.leagueFilterContent}
            >
                {[{ name: i18n.t('common.all'), id: '__all' }, ...leagueChips].map((league) => {
                    const selected = selectedLeague === league.name;
                    return (
                        <TouchableOpacity
                            key={league.id}
                            activeOpacity={0.75}
                            style={[
                                styles.leagueChip,
                                {
                                    backgroundColor: selected ? themeColors.accent : themeColors.surfaceAlt,
                                    borderColor: selected ? themeColors.accent : themeColors.border,
                                },
                            ]}
                            onPress={() => setSelectedLeague(league.name)}
                        >
                            <Text style={[
                                styles.leagueChipText,
                                { color: selected ? themeColors.onAccent : themeColors.textSecondary },
                            ]}>
                                {league.id === '__all' ? league.name : toTitleCase(league.name)}
                            </Text>
                        </TouchableOpacity>
                    );
                })}
            </ScrollView>

            <View style={[styles.searchBar, { backgroundColor: themeColors.surfaceElevated, borderColor: themeColors.border }]}>
                <Search size={16} color={themeColors.mutedText} />
                <TextInput
                    style={[styles.searchInput, { color: themeColors.text }]}
                    placeholder={i18n.t('home.searchPlaceholder')}
                    placeholderTextColor={themeColors.mutedText}
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                />
            </View>

            <View style={styles.dateStripWrapper}>
                <DatePickerStrip
                    dates={dates}
                    selectedDate={selectedDate}
                    onSelectDate={(date) => setSelectedDate(date)}
                    counts={dateCounts}
                />
            </View>
        </View>
    );

    const footer = (
        <View style={styles.footer}>
            {recentResults.length > 0 ? (
                <View style={styles.recentSection} testID="recent-results">
                    <View style={styles.sectionHeader}>
                        <Text style={[styles.sectionTitle, { color: themeColors.text }]}>
                            {i18n.t('home.recentResults')}
                        </Text>
                        <TouchableOpacity
                            testID="recent-results-see-all"
                            onPress={() => router.push('/wins')}
                            accessibilityRole="button"
                            accessibilityLabel={i18n.t('home.seeAll')}
                            style={styles.seeAll}
                        >
                            <Text style={[styles.seeAllText, { color: accent }]}>{i18n.t('home.seeAll')}</Text>
                            <ArrowRight size={13} color={accent} />
                        </TouchableOpacity>
                    </View>

                    <Card padded={false} style={styles.recentCard}>
                        {recentResults.map((match, index) => {
                            const kind = resultKindOf(match.result);
                            const locked = isTierLocked(match.matchType, access) || isMaskedPrediction(match.aiPrediction);
                            const pick = locked
                                ? i18n.t('matchCard.lockedPreview')
                                : pickTextFrom(match.aiPrediction) ?? '—';
                            const score = scoreText(match.homeScore, match.awayScore);
                            const label = i18n.t(
                                kind === 'win'
                                    ? 'wins.resultWin'
                                    : kind === 'lose'
                                        ? 'wins.resultLoss'
                                        : 'wins.resultVoid',
                            );

                            return (
                                <TouchableOpacity
                                    key={match.id}
                                    testID={`recent-result-${match.id}`}
                                    activeOpacity={0.8}
                                    onPress={() => router.push({
                                        pathname: '/match/[id]',
                                        params: {
                                            id: match.id,
                                            matchData: encodeURIComponent(JSON.stringify(match)),
                                        },
                                    })}
                                    style={[
                                        styles.recentRow,
                                        index > 0 && { borderTopWidth: 1, borderTopColor: themeColors.border },
                                    ]}
                                    accessibilityRole="link"
                                    accessibilityLabel={`${match.homeTeam} vs ${match.awayTeam}`}
                                >
                                    <View style={styles.recentBody}>
                                        <Text style={[styles.recentTeams, { color: themeColors.onSurface }]} numberOfLines={1}>
                                            {match.homeTeam} <Text style={{ color: themeColors.textSecondary }}>vs</Text> {match.awayTeam}
                                        </Text>
                                        <Text
                                            style={[styles.recentPick, { color: locked ? themeColors.mutedText : themeColors.textSecondary }]}
                                            numberOfLines={1}
                                        >
                                            {pick}
                                        </Text>
                                    </View>
                                    {score ? (
                                        <Text style={[styles.recentScore, { color: themeColors.text }]}>{score}</Text>
                                    ) : null}
                                    <Badge label={label} kind={kind} />
                                </TouchableOpacity>
                            );
                        })}
                    </Card>
                </View>
            ) : null}

            <TouchableOpacity
                testID="home-telegram"
                activeOpacity={0.8}
                onPress={() => void joinTelegram()}
                accessibilityRole="link"
                accessibilityLabel={i18n.t('home.telegram')}
                style={[styles.telegramTile, { backgroundColor: themeColors.surface, borderColor: themeColors.border }]}
            >
                <Send size={15} color={accent} />
                <Text style={[styles.telegramText, { color: themeColors.textSecondary }]} numberOfLines={1}>
                    {i18n.t('home.telegram')}
                </Text>
                <ChevronRight size={15} color={themeColors.mutedText} />
            </TouchableOpacity>
        </View>
    );

    return (
        <View style={[styles.container, { backgroundColor: themeColors.background }]}>
            {loading ? (
                <ScrollView
                    style={styles.scroll}
                    contentContainerStyle={styles.headerScroll}
                    showsVerticalScrollIndicator={false}
                >
                    {header}
                    <SkeletonList style={styles.scrollContent} />
                </ScrollView>
            ) : filteredMatches.length > 0 ? (
                <MatchSectionList
                    matches={filteredMatches}
                    access={{ paid: access.paid, vip: access.vip }}
                    selectedDate={selectedDate}
                    style={styles.fixtureList}
                    contentContainerStyle={styles.scrollContent}
                    ListHeaderComponent={header}
                    ListFooterComponent={footer}
                    refreshControl={
                        <RefreshControl
                            refreshing={refreshing}
                            onRefresh={onRefresh}
                            tintColor={accent}
                            colors={[accent]}
                        />
                    }
                />
            ) : (
                <ScrollView
                    style={styles.scroll}
                    contentContainerStyle={styles.emptyScroll}
                    showsVerticalScrollIndicator={false}
                    refreshControl={
                        <RefreshControl
                            refreshing={refreshing}
                            onRefresh={onRefresh}
                            tintColor={accent}
                            colors={[accent]}
                        />
                    }
                >
                    {header}
                    <View style={styles.emptyContainer}>
                        <View
                            style={[
                                styles.emptyIconWrapper,
                                { backgroundColor: themeColors.surfaceElevated, borderColor: themeColors.accent },
                            ]}
                        >
                            <Zap size={32} color={accent} />
                        </View>
                        <View style={styles.emptyTextGroup}>
                            <Text style={[styles.emptyTitle, { color: themeColors.text }]}>{i18n.t('home.noMatches')}</Text>
                            <Text style={[styles.emptySubtitle, { color: themeColors.mutedText }]}>
                                {i18n.t('home.noResultsSub')}
                            </Text>
                        </View>
                    </View>
                    {footer}
                </ScrollView>
            )}
        </View>
    );
}

function getStyles() {
    return StyleSheet.create({
        container: {
            flex: 1,
        },
        scroll: {
            flex: 1,
        },
        headerScroll: {
            paddingHorizontal: spacing.lg,
            paddingBottom: spacing.md,
        },
        header: {
            paddingTop: spacing.md,
            gap: spacing.md,
        },
        welcomeCard: {
            padding: 0,
        },
        welcomePress: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minHeight: 80,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.md,
        },
        welcomeBody: {
            flex: 1,
            minWidth: 0,
            gap: 2,
        },
        welcomeKicker: {
            fontSize: typeScale.micro,
            fontWeight: '700',
            letterSpacing: 0.7,
            textTransform: 'uppercase',
        },
        welcomeTitle: {
            fontSize: typeScale.base,
            fontWeight: '700',
        },
        membershipRow: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xs,
            minWidth: 0,
        },
        membershipText: {
            fontSize: typeScale.secondary,
            fontWeight: '600',
        },
        statsCard: {
            flexDirection: 'row',
            alignItems: 'center',
            minHeight: 60,
            paddingVertical: spacing.sm,
        },
        statCell: {
            flex: 1,
            alignItems: 'center',
            gap: 1,
        },
        statValue: {
            fontSize: typeScale.number,
            fontWeight: '800',
            fontVariant: ['tabular-nums'],
        },
        statLabel: {
            fontSize: typeScale.micro,
            fontWeight: '700',
            letterSpacing: 0.4,
            textTransform: 'uppercase',
        },
        statDivider: {
            width: 1,
            height: 28,
        },
        premiumBanner: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minHeight: 64,
            paddingHorizontal: spacing.md,
            borderRadius: radius.card,
            borderWidth: 1,
            overflow: 'hidden',
        },
        premiumBody: {
            flex: 1,
            minWidth: 0,
            gap: 1,
        },
        premiumTitle: {
            fontSize: typeScale.base,
            fontWeight: '800',
            letterSpacing: 0.2,
        },
        premiumSubtitle: {
            fontSize: typeScale.secondary,
        },
        leagueFilterContent: {
            gap: spacing.sm,
            alignItems: 'center',
        },
        leagueChip: {
            minHeight: 32,
            justifyContent: 'center',
            paddingHorizontal: spacing.md,
            borderRadius: radius.pill,
            borderWidth: 1,
        },
        leagueChipText: {
            fontSize: typeScale.secondary,
            fontWeight: '700',
            letterSpacing: 0.2,
        },
        searchBar: {
            flexDirection: 'row',
            alignItems: 'center',
            minHeight: 40,
            paddingHorizontal: spacing.md,
            borderRadius: radius.control,
            borderWidth: 1,
            gap: spacing.sm,
        },
        searchInput: {
            flex: 1,
            fontSize: typeScale.secondary + 1,
            fontWeight: '500',
            padding: 0,
        },
        dateStripWrapper: {
            marginHorizontal: -spacing.lg,
        },
        fixtureList: {
            flex: 1,
        },
        scrollContent: {
            paddingHorizontal: spacing.lg,
            paddingBottom: 32,
        },
        emptyScroll: {
            paddingHorizontal: spacing.lg,
            paddingBottom: 32,
        },
        emptyContainer: {
            paddingVertical: 32,
            alignItems: 'center',
            gap: spacing.lg,
        },
        emptyIconWrapper: {
            width: 68,
            height: 68,
            borderRadius: 34,
            alignItems: 'center',
            justifyContent: 'center',
            borderWidth: 1,
        },
        emptyTextGroup: {
            alignItems: 'center',
            gap: spacing.sm,
            paddingHorizontal: spacing.lg,
        },
        emptyTitle: {
            fontSize: typeScale.section,
            fontWeight: '700',
            letterSpacing: 0.2,
        },
        emptySubtitle: {
            fontSize: typeScale.secondary,
            textAlign: 'center',
            lineHeight: 18,
        },
        footer: {
            paddingTop: spacing.md,
            gap: spacing.md,
        },
        recentSection: {
            gap: spacing.sm,
        },
        sectionHeader: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: spacing.sm,
        },
        sectionTitle: {
            fontSize: typeScale.section,
            fontWeight: '700',
        },
        seeAll: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.xxs,
            minHeight: 24,
        },
        seeAllText: {
            fontSize: typeScale.secondary,
            fontWeight: '700',
        },
        recentCard: {
            padding: 0,
        },
        recentRow: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minHeight: 56,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
        },
        recentBody: {
            flex: 1,
            minWidth: 0,
            gap: 1,
        },
        recentTeams: {
            fontSize: typeScale.base - 1,
            fontWeight: '600',
        },
        recentPick: {
            fontSize: typeScale.secondary - 1,
        },
        recentScore: {
            fontSize: typeScale.base,
            fontWeight: '800',
            fontVariant: ['tabular-nums'],
        },
        telegramTile: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: spacing.sm,
            minHeight: 48,
            paddingHorizontal: spacing.md,
            borderRadius: radius.card,
            borderWidth: 1,
        },
        telegramText: {
            flex: 1,
            fontSize: typeScale.secondary,
            fontWeight: '600',
        },
    });
}

export default withErrorBoundary(FreeTipsScreen);
