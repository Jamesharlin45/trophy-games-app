/**
 * Analysis (history) tab: finished tips for the phone's local day.
 *
 * The deployed history endpoint accepts `tz` (getTimezoneOffset minutes) and
 * already returns only finished matches for that local day, with tier, final
 * score, pick and result. Focus refreshes, a 2-minute poll while any visible
 * row is pending, and pull-to-refresh keep the feed current.
 */

import { View, Text, ScrollView, StyleSheet, RefreshControl, TouchableOpacity } from 'react-native';
import { CheckCircle2, Trophy, TrendingUp } from 'lucide-react-native';
import { useState, useCallback, useMemo, useRef } from 'react';
import { useRouter, useFocusEffect } from 'expo-router';
import { MatchSectionList } from '../../components/neon/MatchSectionList';
import { onColor, readableAccent } from '../../components/neon/tokens';
import { DatePickerStrip } from '../../components/DatePickerStrip';
import { SkeletonList } from '../../components/Skeleton';
import { Badge, type BadgeTone } from '../../components/design/Badge';
import { isTierLocked, type BadgeTier } from '../../components/TierBadge';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import type { ThemeColors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { api } from '../../api/client';
import type { ApiMatch, HistoryResponse } from '../../api/client';
import { useScreenQuery } from '../../hooks/useLiveQuery';
import { safeString } from '../../utils/safeData';
import { localDayKey } from '../../utils/dates';
import { isMaskedPrediction, pickTextFrom } from '../../utils/matchData';
import { withErrorBoundary } from '../../components/ScreenErrorBoundary';
import { ScreenErrorState } from '../../components/ScreenErrorState';
import { useMembershipAccess } from '../../hooks/useMembershipAccess';
import i18n from '../../locales';

type HistoryMatch = HistoryResponse['matches'][number];
type ResultKind = Extract<BadgeTone, 'win' | 'lose' | 'void' | 'pending'>;
type TierFilter = 'all' | BadgeTier;

const toTitleCase = (str: string) =>
    str.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

function getDateRange(): string[] {
    const dates: string[] = [];
    for (let i = -7; i <= 0; i++) {
        const d = new Date();
        d.setDate(d.getDate() + i);
        dates.push(localDayKey(d));
    }
    return dates;
}

/** Normalise both the deployed result vocabulary and the legacy one. */
function resultOf(match: HistoryMatch | ApiMatch): ResultKind {
    const result = match.result;
    if (result === 'win' || result === 'won') return 'win';
    if (result === 'lose' || result === 'lost') return 'lose';
    if (result === 'void' || result === 'draw') return 'void';
    return 'pending';
}

function toApiMatch(match: HistoryMatch): ApiMatch {
    return { ...match, result: resultOf(match) };
}

function resultBadge(result: ResultKind): { label: string; tone: ResultKind } {
    const labels: Record<ResultKind, string> = {
        win: i18n.t('wins.resultWin'),
        lose: i18n.t('wins.resultLoss'),
        void: i18n.t('wins.resultVoid'),
        pending: i18n.t('wins.resultPending'),
    };
    return { label: labels[result], tone: result };
}

/** Pick shown under each row. Locked tiers are masked for non-members. */
function pickText(match: HistoryMatch, access: { paid: boolean; vip: boolean }): string {
    if (isTierLocked(match.matchType, access) || isMaskedPrediction(match.aiPrediction)) {
        return i18n.t('matchCard.lockedPreview');
    }
    return pickTextFrom(match.aiPrediction) ?? '—';
}

/** Strike rate for the selected chip. Void and pending are excluded. */
function strikeRateOf(matches: HistoryMatch[]): number {
    let won = 0;
    let lost = 0;
    for (const match of matches) {
        const result = resultOf(match);
        if (result === 'win') won += 1;
        else if (result === 'lose') lost += 1;
    }
    const total = won + lost;
    return total > 0 ? Math.round((won / total) * 100) : 0;
}

function tierOf(match: HistoryMatch): BadgeTier {
    return match.matchType === 'vip' || match.matchType === 'paid' ? match.matchType : 'free';
}

function WinsScreen() {
    const router = useRouter();
    const { themeColors } = useTheme();
    const styles = getStyles(themeColors);
    const insets = useSafeAreaInsets();
    const tabBarBottomPadding = 60 + insets.bottom;
    const accent = readableAccent(themeColors);
    const blue = onColor(themeColors.blue10);
    const [refreshing, setRefreshing] = useState(false);
    const [selectedLeague, setSelectedLeague] = useState('All');
    const [selectedTier, setSelectedTier] = useState<TierFilter>('all');
    const [selectedDate, setSelectedDate] = useState<string>(() => localDayKey(new Date()));
    const access = useMembershipAccess();
    const pendingRef = useRef(false);

    const {
        data: historyData,
        error,
        loading,
        refetch,
    } = useScreenQuery(
        () => api.matches.history(200, selectedDate, new Date().getTimezoneOffset()),
        [selectedDate, access.fetchedAt],
        { pollMs: 120000, pollWhen: () => pendingRef.current },
    );

    const history = historyData ?? { matches: [], strikeRate: 0, strikeRate30d: 0 };
    const dayMatches = history.matches;
    pendingRef.current = dayMatches.some((match) => resultOf(match) === 'pending');
    const dates = useMemo(() => getDateRange(), []);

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
            const res = await api.matches.dateCounts(from, to, 'finished', new Date().getTimezoneOffset());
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

    const filters = useMemo<{ id: TierFilter; label: string }[]>(() => [
        { id: 'all', label: i18n.t('common.all') },
        { id: 'free', label: i18n.t('tierBadge.free') },
        { id: 'vip', label: i18n.t('tierBadge.vip') },
        { id: 'paid', label: i18n.t('tierBadge.paid') },
    ], []);

    const uniqueLeagues = useMemo(() => {
        const counts = new Map<string, number>();
        for (const m of dayMatches) {
            const leagueName = safeString(m.league);
            counts.set(leagueName, (counts.get(leagueName) || 0) + 1);
        }
        const leagues = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
        return ['All', ...leagues];
    }, [dayMatches]);

    const filteredMatches = useMemo(() => {
        return dayMatches.filter((match) => {
            const tierMatch = selectedTier === 'all' || tierOf(match) === selectedTier;
            const leagueMatch = selectedLeague === 'All' || safeString(match.league) === selectedLeague;
            return tierMatch && leagueMatch;
        });
    }, [dayMatches, selectedLeague, selectedTier]);

    const onRefresh = useCallback(async () => {
        setRefreshing(true);
        try {
            await Promise.all([refetch(), loadDateCounts()]);
        } finally {
            setRefreshing(false);
        }
    }, [refetch, loadDateCounts]);

    const winsCount = filteredMatches.filter((m) => resultOf(m) === 'win').length;
    const totalCount = filteredMatches.length;
    const strikeRate = strikeRateOf(filteredMatches);
    const strikeRate30d = history.strikeRate30d ?? 0;

    if (error && !loading && dayMatches.length === 0) {
        return (
            <View style={[styles.container, { backgroundColor: themeColors.background }]}>
                <ScreenErrorState message={error.message} onRetry={() => void refetch()} />
            </View>
        );
    }

    return (
        <View style={[styles.container, { backgroundColor: themeColors.background }]}>
            <View style={[styles.calendarStrip, { borderBottomColor: themeColors.border }]}>
                <DatePickerStrip
                    dates={dates}
                    selectedDate={selectedDate}
                    onSelectDate={(date) => setSelectedDate(date)}
                    counts={dateCounts}
                />
            </View>

            {/* Tier chips — All / Free / VIP / Premium */}
            <View style={styles.filterSection}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tierScroll}>
                    {filters.map((filter) => {
                        const selected = selectedTier === filter.id;
                        return (
                            <TouchableOpacity
                                key={filter.id}
                                testID={`analysis-filter-${filter.id}`}
                                accessibilityRole="button"
                                accessibilityLabel={`${i18n.t('wins.filterLabel')} ${filter.label}`}
                                onPress={() => setSelectedTier(filter.id)}
                                style={[
                                    styles.tierChip,
                                    {
                                        backgroundColor: selected ? accent : themeColors.surfaceAlt,
                                        borderColor: selected ? accent : themeColors.border,
                                    },
                                ]}
                            >
                                <Text style={[
                                    styles.tierChipText,
                                    { color: selected ? themeColors.onAccent : themeColors.textSecondary },
                                ]}>
                                    {filter.label}
                                </Text>
                            </TouchableOpacity>
                        );
                    })}
                </ScrollView>
            </View>

            {/* League filter */}
            <View style={styles.filterSection}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.leaguesScroll}>
                    {uniqueLeagues.map((league) => (
                        <TouchableOpacity
                            key={league}
                            onPress={() => setSelectedLeague(league)}
                            style={[
                                styles.leagueChip,
                                {
                                    backgroundColor: selectedLeague === league
                                        ? themeColors.accent
                                        : themeColors.surfaceAlt,
                                    borderColor: selectedLeague === league ? themeColors.accent : themeColors.border,
                                },
                            ]}
                        >
                            <Text style={[
                                styles.leagueChipText,
                                { color: selectedLeague === league ? themeColors.onAccent : themeColors.textSecondary },
                            ]}>
                                {league === 'All' ? i18n.t('common.all') : toTitleCase(league)}
                            </Text>
                        </TouchableOpacity>
                    ))}
                </ScrollView>
            </View>

            {/* Strike rate follows the selected chip */}
            <View style={[styles.statsRow, { borderBottomColor: themeColors.border }]}>
                <View style={styles.statBox}>
                    <Trophy size={18} color={accent} />
                    <View>
                        <Text style={[styles.statValue, { color: themeColors.onSurface }]}>{strikeRate}%</Text>
                        <Text style={[styles.statLabel, { color: themeColors.textSecondary }]}>{i18n.t('wins.strikeRate')}</Text>
                    </View>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.statBox}>
                    <TrendingUp size={18} color={blue} />
                    <View>
                        <Text style={[styles.statValue, { color: themeColors.onSurface }]}>{strikeRate30d}%</Text>
                        <Text style={[styles.statLabel, { color: themeColors.textSecondary }]}>{i18n.t('wins.strikeRate30d')}</Text>
                    </View>
                </View>
                <View style={styles.statDivider} />
                <View style={styles.statBox}>
                    <Text style={[styles.statValue, { color: themeColors.onSurface }]}>{winsCount}/{totalCount}</Text>
                    <Text style={[styles.statLabel, { color: themeColors.textSecondary }]}>{i18n.t('wins.winsTotal')}</Text>
                </View>
            </View>

            {loading ? (
                <SkeletonList style={styles.scrollContent} />
            ) : filteredMatches.length > 0 ? (
                <MatchSectionList
                    matches={filteredMatches.map(toApiMatch)}
                    access={{ paid: access.paid, vip: access.vip }}
                    lockFinished
                    selectedDate={selectedDate}
                    style={styles.content}
                    contentContainerStyle={[styles.scrollContent, { paddingBottom: tabBarBottomPadding }]}
                    refreshControl={
                        <RefreshControl
                            refreshing={refreshing}
                            onRefresh={onRefresh}
                            tintColor={accent}
                            colors={[accent]}
                        />
                    }
                    ListHeaderComponent={
                        <View style={styles.sectionHeader}>
                            <CheckCircle2 size={14} color={accent} />
                            <Text style={[styles.sectionTitle, { color: themeColors.text }]}>{i18n.t('wins.section')}</Text>
                        </View>
                    }
                    renderFooter={(match) => {
                        const result = resultOf(match);
                        const badge = resultBadge(result);
                        const locked = isTierLocked(match.matchType, access);
                        return (
                            <View style={styles.metaRow}>
                                <View style={styles.metaContent}>
                                    <Text style={[styles.metaLabel, { color: themeColors.mutedText }]} numberOfLines={1}>
                                        {i18n.t('wins.pick')}
                                    </Text>
                                    <Text style={[styles.metaText, { color: themeColors.text }]} numberOfLines={2}>
                                        {pickText(match, access)}
                                    </Text>
                                    {locked ? (
                                        <TouchableOpacity
                                            onPress={() => router.push('/(tabs)/market')}
                                            accessibilityRole="button"
                                            accessibilityLabel={i18n.t('wins.unlock')}
                                            style={styles.unlockBtn}
                                        >
                                            <Text style={[styles.unlockText, { color: accent }]}>
                                                {i18n.t('wins.unlock')}
                                            </Text>
                                        </TouchableOpacity>
                                    ) : null}
                                </View>
                                <Badge kind={badge.tone} label={badge.label} />
                            </View>
                        );
                    }}
                />
            ) : (
                <ScrollView contentContainerStyle={[styles.emptyContainer, { paddingBottom: tabBarBottomPadding }]} refreshControl={
                    <RefreshControl
                        refreshing={refreshing}
                        onRefresh={onRefresh}
                        tintColor={accent}
                        colors={[accent]}
                    />
                }>
                    <View style={[styles.emptyIconWrapper, { backgroundColor: themeColors.surfaceElevated }]}>
                        <Trophy size={36} color={themeColors.mutedText} />
                    </View>
                    <Text style={[styles.emptyText, { color: themeColors.text }]}>{i18n.t('wins.emptyTitle')}</Text>
                    <Text style={[styles.emptySubtext, { color: themeColors.mutedText }]}>
                        {i18n.t('wins.emptySub')}
                    </Text>
                </ScrollView>
            )}
        </View>
    );
}

function getStyles(themeColors: ThemeColors) {
    return StyleSheet.create({
        container: { flex: 1 },
        calendarStrip: { borderBottomWidth: 1, paddingBottom: 2 },
        filterSection: { paddingHorizontal: 14, paddingTop: 8 },
        tierScroll: { paddingVertical: 4, gap: 8 },
        tierChip: {
            paddingHorizontal: 14,
            paddingVertical: 7,
            borderRadius: 14,
            borderWidth: 1,
            minHeight: 32,
        },
        tierChipText: { ...typography.chipText, fontWeight: '700' },
        leaguesScroll: { paddingVertical: 4, gap: 8 },
        leagueChip: {
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: 12,
            borderWidth: 1,
        },
        leagueChipText: { ...typography.chipText },
        statsRow: {
            flexDirection: 'row',
            paddingVertical: 14,
            paddingHorizontal: 20,
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottomWidth: 1,
        },
        statBox: { flexDirection: 'row', alignItems: 'center', gap: 10 },
        statValue: { ...typography.statValue },
        statLabel: { ...typography.statLabel, color: themeColors.textSecondary },
        statDivider: { width: 1, height: 22 },
        content: { flex: 1 },
        scrollContent: { padding: 14, paddingBottom: 40 },
        sectionHeader: {
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            marginBottom: 14,
            marginTop: 6,
        },
        sectionTitle: { ...typography.sectionTitle },
        metaRow: {
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderTopWidth: 1,
            borderTopColor: themeColors.border,
        },
        metaContent: { flex: 1, gap: 3, minWidth: 0 },
        metaLabel: { fontSize: 10, fontWeight: '600', letterSpacing: 0.3 },
        metaText: { fontSize: 12, fontWeight: '500', lineHeight: 16 },
        unlockBtn: { alignSelf: 'flex-start', paddingVertical: 2 },
        unlockText: { fontSize: 11, fontWeight: '700' },
        emptyContainer: { paddingVertical: 70, alignItems: 'center', gap: 14 },
        emptyIconWrapper: {
            width: 72,
            height: 72,
            borderRadius: 36,
            alignItems: 'center',
            justifyContent: 'center',
        },
        emptyText: { ...typography.emptyText },
        emptySubtext: { ...typography.emptySubtext, textAlign: 'center', paddingHorizontal: 36 },
    });
}

export default withErrorBoundary(WinsScreen);
