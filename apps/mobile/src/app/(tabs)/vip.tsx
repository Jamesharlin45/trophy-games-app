import { View, Text, ScrollView, TouchableOpacity, StyleSheet, RefreshControl, TextInput, Alert, KeyboardAvoidingView, Platform } from 'react-native';
import { Crown, Key, CheckCircle2, Clock, MessageCircle } from 'lucide-react-native';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { MatchSectionList } from '../../components/neon/MatchSectionList';
import { DatePickerStrip } from '../../components/DatePickerStrip';
import { EmailRequestDialog, type EmailSubmitResult } from '../../components/EmailRequestDialog';
import { RequestSentDialog } from '../../components/RequestSentDialog';
import { SkeletonList } from '../../components/Skeleton';
import { NeonButton } from '../../components/neon/NeonButton';
import { PlanCard } from '../../components/neon/PlanCard';
import { onColor, readableAccent } from '../../components/neon/tokens';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import type { ThemeColors } from '../../theme/colors';
import { useUser } from '../../context/UserContext';
import { useDialog } from '../../context/DialogContext';
import { typography } from '../../theme/typography';
import { api } from '../../api/client';
import { useScreenQuery } from '../../hooks/useLiveQuery';
import { safeString } from '../../utils/safeData';
import { getRequestEmail, saveRequestEmail } from '../../utils/requestEmail';
import { joinTelegram } from '../../lib/telegram';
import { withErrorBoundary } from '../../components/ScreenErrorBoundary';
import { ScreenErrorState } from '../../components/ScreenErrorState';
import { useIap } from '../../hooks/useIap';
import { SUBSCRIPTION_PRODUCTS, getTierForProduct } from '@trophy-games/shared/subscriptions';
import type { PlanId } from '@trophy-games/shared/plans';
import { purchaseFlow } from '../../utils/purchaseFlow';
import { planTitleFor } from '../../utils/planTitle';
import { useRouter, useFocusEffect } from 'expo-router';
import i18n, { tArray } from '../../locales';
import { useMembership } from '../../context/MembershipContext';

type MemberStatus = 'none' | 'pending' | 'approved' | 'rejected' | 'active' | 'loading';

const toTitleCase = (str: string) =>
    str.replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());

const isAlreadyPendingReason = (reason: string | undefined): boolean =>
    typeof reason === 'string' && reason.toLowerCase().includes('already pending');

function VIPTipsScreen() {
    const { themeColors } = useTheme();
    const styles = getStyles(themeColors);
    const insets = useSafeAreaInsets();
    const tabBarBottomPadding = 60 + insets.bottom;
    const accent = readableAccent(themeColors);
    const router = useRouter();
    const [selectedDate, setSelectedDate] = useState(new Date().toISOString().split('T')[0]);
    const [selectedLeague, setSelectedLeague] = useState('All');
    const [tokenInput, setTokenInput] = useState('');
    const [enteringToken, setEnteringToken] = useState(false);
    const [verifyingToken, setVerifyingToken] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [requesting, setRequesting] = useState(false);
    const [emailDialogVisible, setEmailDialogVisible] = useState(false);
    const [sentDialogVisible, setSentDialogVisible] = useState(false);
    const [savedEmail, setSavedEmail] = useState('');
    const [purchasing, setPurchasing] = useState<string | null>(null);
    const purchaseRetryRef = useRef<() => void>(() => {});
    const { username } = useUser();
    const { showEmailRequest, showPurchaseSuccess, showPurchaseFailed } = useDialog();
    const membership = useMembership();
    const deviceId = membership.deviceId;
    const memberStatus: MemberStatus = membership.status === 'loading'
        ? 'loading'
        : (membership.vipStatus as MemberStatus);
    const membershipError = membership.status === 'error' && membership.source !== 'cached'
        ? new Error('Membership status unavailable')
        : null;

    useEffect(() => {
        let cancelled = false;
        void getRequestEmail().then((email) => { if (!cancelled) setSavedEmail(email); }).catch(() => {});
        return () => { cancelled = true; };
    }, []);

    // ── Google Play Billing (optional — manual access still works) ──
    const {
        products: iapProducts,
        activeSubscription: iapActiveSub,
        loading: iapLoading,
        error: iapError,
        purchase: iapPurchase,
    } = useIap({
        deviceId,
        onPurchaseSuccess: async (_tier, purchaseToken, productId) => {
            try {
                const result = await api.purchases.recordPurchase({
                    deviceId,
                    productId,
                    purchaseToken,
                });
                if (result.success) {
                    const tier = result.alreadyRecorded
                        ? (getTierForProduct(productId) ?? _tier)
                        : result.tier;
                    showPurchaseSuccess({
                        tier,
                        planTitle: planTitleFor(productId),
                        expiresAt: result.alreadyRecorded ? undefined : result.expiresAt,
                    });
                    await Promise.all([membership.refresh(), refetchMatches()]);
                } else {
                    showPurchaseFailed({
                        message: result.reason || i18n.t('market.purchaseActivateBody'),
                    });
                }
            } catch (e) {
                showPurchaseFailed({
                    message: e instanceof Error ? e.message : i18n.t('market.subscribeErrorBody'),
                });
            }
        },
        onPurchaseError: (message) => {
            showPurchaseFailed({ message, onRetry: () => purchaseRetryRef.current() });
        },
    });

    const vipWeeklyProduct = iapProducts.find(
        (product) => product.id === SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId,
    );
    const vipMonthlyProduct = iapProducts.find(
        (product) => product.id === SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId,
    );

    const handleSubscribe = async (productId: string, tier: 'vip' | 'paid') => {
        if (!deviceId) return;
        purchaseRetryRef.current = () => void handleSubscribe(productId, tier);
        purchaseFlow.setBusy(true);
        setPurchasing(productId);
        try {
            const result = await iapPurchase(productId);
            if (!result.success && result.reason && !result.reason.toLowerCase().includes('cancel')) {
                showPurchaseFailed({
                    message: result.reason,
                    onRetry: () => purchaseRetryRef.current(),
                });
            }
        } catch (e) {
            showPurchaseFailed({
                message: e instanceof Error ? e.message : i18n.t('market.subscribeErrorBody'),
                onRetry: () => purchaseRetryRef.current(),
            });
        } finally {
            purchaseFlow.setBusy(false);
            setPurchasing(null);
        }
    };

    const {
        data: matchesData,
        error: matchesError,
        loading: matchesLoading,
        refetch: refetchMatches,
    } = useScreenQuery(
        () => api.matches.byTypeAndDate('vip', selectedDate, 100),
        [selectedDate, memberStatus, membership.fetchedAt],
        { enabled: memberStatus === 'active', pollMs: 60000 },
    );

    const matches = useMemo(() => matchesData ?? [], [matchesData]);
    const loading = matchesLoading && memberStatus === 'active';

    const dates = useMemo(() => {
        const d = [];
        for (let i = 0; i < 7; i++) {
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
            const res = await api.matches.dateCounts(from, to, 'vip');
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

    const uniqueLeagues = useMemo(() => {
        const leagues = Array.from(new Set(matches.map(m => safeString(m.league)))).sort();
        return ['All', ...leagues];
    }, [matches]);

    const filteredMatches = useMemo(() => {
        return matches.filter(match => {
            const league = safeString(match.league);
            const leagueMatch = selectedLeague === 'All' || league === selectedLeague;
            return leagueMatch;
        });
    }, [matches, selectedLeague]);

    const onRefresh = useCallback(async () => {
        setRefreshing(true);
        await Promise.all([membership.refresh(), refetchMatches(), loadDateCounts()]);
        setRefreshing(false);
    }, [membership, refetchMatches, loadDateCounts]);

    const handleEmailSubmit = async (email: string): Promise<EmailSubmitResult> => {
        if (!deviceId) {
            return { ok: false, error: 'Device not ready. Please try again.' };
        }
        try {
            const result = await api.tokens.createMembershipRequest(deviceId, 'vip', username || undefined, email, 'vip_monthly');
            if (result.success) {
                await saveRequestEmail(email);
                setEmailDialogVisible(false);
                setSentDialogVisible(true);
                await membership.refresh();
                return { ok: true };
            }
            const reason = safeString(result.reason);
            if (isAlreadyPendingReason(reason || undefined)) {
                return { ok: false, error: 'You already have a VIP request pending.' };
            }
            return { ok: false, error: reason || 'Failed to send request. Please try again.' };
        } catch (e) {
            const message = e instanceof Error && e.message ? e.message : 'Failed to send request. Please try again.';
            return { ok: false, error: message };
        }
    };

    /** Submit the request with the address collected by the email dialog. */
    const submitMembershipRequest = async (email: string, planId: PlanId) => {
        if (!deviceId) return { ok: false, error: i18n.t('vip.error') };
        setRequesting(true);
        try {
            const result = await api.tokens.createMembershipRequest(
                deviceId,
                'vip',
                username || undefined,
                email,
                planId,
            );
            if (!result.success) {
                return { ok: false, error: result.reason || i18n.t('vip.requestFailed') };
            }
            Alert.alert(i18n.t('vip.requestSentTitle'), i18n.t('vip.requestSentBody'));
            await membership.refresh();
            return { ok: true };
        } catch {
            return { ok: false, error: i18n.t('vip.requestFailed') };
        } finally {
            setRequesting(false);
        }
    };

    const askForEmail = (planId: PlanId) => {
        if (!deviceId) return;
        showEmailRequest({
            title: i18n.t('emailRequest.manualTitle'),
            subtitle: i18n.t('emailRequest.manualBody'),
            note: i18n.t('emailRequest.manualNote'),
            submitLabel: i18n.t('vip.requestBtn'),
            onSubmit: (email: string) => submitMembershipRequest(email, planId),
        });
    };

    const verifyToken = async () => {
        if (!tokenInput.trim() || !deviceId) return;
        setVerifyingToken(true);
        try {
            const result = await api.tokens.claimToken(
                tokenInput.trim(),
                deviceId,
                username || undefined,
            );
            if (result.success) {
                setEnteringToken(false);
                setTokenInput('');
                Alert.alert(i18n.t('vip.accessGranted'), i18n.t('vip.welcomeVip'));
                await Promise.all([membership.refresh(), refetchMatches()]);
            } else {
                Alert.alert(i18n.t('vip.invalidToken'), result.reason || i18n.t('vip.tokenInvalidMsg'));
            }
        } catch {
            Alert.alert(i18n.t('vip.error'), i18n.t('vip.tokenFailed'));
        }
        setVerifyingToken(false);
    };

    // ---- Gate: membership request failed (or timed out) ----
    if (membershipError) {
        return (
            <View style={[styles.container, { backgroundColor: themeColors.background }]}>
                <ScreenErrorState
                    message={membershipError.message}
                    onRetry={() => void membership.refresh()}
                />
            </View>
        );
    }

    // ---- Gate: loading membership ----
    if (memberStatus === 'loading') {
        return (
            <View style={[styles.container, { backgroundColor: themeColors.background, justifyContent: 'center' }]}>
                <SkeletonList style={styles.skeletonList} />
            </View>
        );
    }

    // ---- Gate: not a member ----
    if (memberStatus === 'none' || memberStatus === 'pending' || memberStatus === 'approved' || memberStatus === 'rejected') {
        return (
            <>
            <KeyboardAvoidingView
                style={[styles.container, { backgroundColor: themeColors.background }]}
                behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            >
                <ScrollView
                    contentContainerStyle={[styles.gateContainer, { paddingBottom: tabBarBottomPadding }]}
                    keyboardShouldPersistTaps='handled'
                    showsVerticalScrollIndicator={false}
                >
                    <View style={[styles.gateBadge, { backgroundColor: themeColors.gold }]}>
                        <Crown size={14} color={onColor(themeColors.gold)} />
                        <Text style={[styles.gateBadgeText, { color: onColor(themeColors.gold) }]}>{i18n.t('vip.gateBadge')}</Text>
                    </View>

                    <Text style={[styles.gateTitle, { color: themeColors.text }]}>{i18n.t('vip.title')}</Text>
                    <Text style={[styles.gateSubtitle, { color: themeColors.mutedText }]}>
                        {i18n.t('vip.subtitle')}
                    </Text>

                    {(memberStatus === 'none' || memberStatus === 'rejected') ? (
                        <>
                            <PlanCard
                                tier="vip"
                                title={i18n.t('market.vipWeeklyTitle')}
                                subtitle={i18n.t('market.vipWeeklySubtitle')}
                                features={tArray('vip.features')}
                                product={vipWeeklyProduct}
                                status={memberStatus}
                                isActiveProduct={iapActiveSub?.productId === SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId}
                                priceSuffix="/week"
                                isLoading={iapLoading}
                                purchasing={purchasing === SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId}
                                requesting={requesting}
                                onSubscribe={() => void handleSubscribe(SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId, 'vip')}
                                onRequest={() => askForEmail('vip_weekly')}
                                billingError={iapError}
                            />
                            <PlanCard
                                tier="vip"
                                title={i18n.t('market.vipMonthlyTitle')}
                                subtitle={i18n.t('market.vipMonthlySubtitle')}
                                features={tArray('vip.features')}
                                product={vipMonthlyProduct}
                                status={memberStatus}
                                isActiveProduct={iapActiveSub?.productId === SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId}
                                priceSuffix="/month"
                                savingsLabel={i18n.t('market.bestValue')}
                                isLoading={iapLoading}
                                purchasing={purchasing === SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId}
                                requesting={requesting}
                                onSubscribe={() => void handleSubscribe(SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId, 'vip')}
                                onRequest={() => askForEmail('vip_monthly')}
                                billingError={iapError}
                            />
                        </>
                    ) : (
                        tArray('vip.features').map((f, i) => (
                            <View key={i} style={styles.featureRow}>
                                <CheckCircle2 size={14} color={accent} />
                                <Text style={[styles.featureText, { color: themeColors.text }]}>{f}</Text>
                            </View>
                        ))
                    )}

                    {memberStatus === 'pending' && !enteringToken && (
                        <View style={[styles.pendingCard, { backgroundColor: themeColors.surface, borderColor: themeColors.accent }]}>
                            <Clock size={20} color={accent} />
                            <Text style={[styles.pendingTitle, { color: themeColors.text }]}>{i18n.t('vip.pendingTitle')}</Text>
                            <Text style={[styles.pendingText, { color: themeColors.mutedText }]}>
                                {i18n.t('vip.pendingBody')}
                            </Text>
                        </View>
                    )}

                    {memberStatus === 'approved' && !enteringToken && (
                        <View style={[styles.pendingCard, { backgroundColor: themeColors.surface, borderColor: themeColors.success }]}>
                            <CheckCircle2 size={20} color={themeColors.success} />
                            <Text style={[styles.pendingTitle, { color: themeColors.text }]}>{i18n.t('vip.approvedTitle')}</Text>
                            <Text style={[styles.pendingText, { color: themeColors.mutedText }]}>
                                {i18n.t('vip.approvedBody')}
                            </Text>
                        </View>
                    )}

                    {/* Get VIP access - navigate to Store tab */}
                    <NeonButton style={styles.primaryBtn} onPress={() => router.push('/market')} accessibilityRole="button">
                        <Text style={styles.primaryBtnText}>{i18n.t('vip.getAccess')}</Text>
                    </NeonButton>

                    {/* Enter token */}
                    {!enteringToken ? (
                        <View style={styles.tokenRow}>
                            <TouchableOpacity
                                style={[styles.secondaryBtn, { borderColor: themeColors.border, flex: 1 }]}
                                onPress={() => setEnteringToken(true)}
                            >
                                <Key size={14} color={themeColors.textMuted} />
                                <Text style={[styles.secondaryBtnText, { color: themeColors.textMuted }]}>I HAVE A TOKEN</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[styles.telegramBtn, { borderColor: themeColors.border }]}
                                onPress={() => { void joinTelegram(); }}
                                accessibilityRole="button"
                            >
                                <MessageCircle size={14} color={themeColors.textMuted} />
                                <Text style={[styles.telegramText, { color: themeColors.textMuted }]}>TELEGRAM</Text>
                            </TouchableOpacity>
                        </View>
                    ) : (
                        <View style={[styles.tokenInputCard, { backgroundColor: themeColors.surface, borderColor: themeColors.border }]}>
                            <Text style={[styles.tokenInputLabel, { color: themeColors.mutedText }]}>{i18n.t('vip.tokenLabel')}</Text>
                            <TextInput
                                value={tokenInput}
                                onChangeText={setTokenInput}
                                placeholder={i18n.t('vip.tokenPlaceholder')}
                                placeholderTextColor={themeColors.mutedText}
                                style={[styles.tokenInput, { color: themeColors.text, borderColor: themeColors.border, backgroundColor: themeColors.surfaceElevated }]}
                                autoCapitalize="characters"
                                autoCorrect={false}
                            />
                            <View style={styles.tokenBtnRow}>
                                <NeonButton
                                    style={[styles.primaryBtn, styles.tokenActionBtn]}
                                    onPress={verifyToken}
                                    disabled={verifyingToken || !tokenInput.trim()}
                                    accessibilityRole="button"
                                >
                                    {verifyingToken
                                        ? <Text style={styles.primaryBtnText}>{i18n.t('common.verifying')}</Text>
                                        : <Text style={styles.primaryBtnText}>{i18n.t('vip.verifyBtn')}</Text>
                                    }
                                </NeonButton>
                                <TouchableOpacity
                                    style={[styles.cancelBtn, { backgroundColor: themeColors.surfaceElevated }]}
                                    onPress={() => { setEnteringToken(false); setTokenInput(''); }}
                                    accessibilityRole="button"
                                >
                                    <Text style={[styles.cancelBtnText, { color: themeColors.mutedText }]}>{i18n.t('common.cancel')}</Text>
                                </TouchableOpacity>
                            </View>
                        </View>
                    )}
                </ScrollView>
            </KeyboardAvoidingView>
            <EmailRequestDialog
                visible={emailDialogVisible}
                title="VIP Membership Request"
                note="We will email your VIP code when the request is approved."
                submitLabel="Send Request"
                prefillEmail={savedEmail}
                onSubmit={handleEmailSubmit}
                onClose={() => setEmailDialogVisible(false)}
            />
            <RequestSentDialog visible={sentDialogVisible} onClose={() => setSentDialogVisible(false)} />
            </>
        );
    }

    if (matchesError) {
        return (
            <View style={[styles.container, { backgroundColor: themeColors.background }]}>
                <ScreenErrorState message={matchesError.message} onRetry={() => void refetchMatches()} />
            </View>
        );
    }

    // ---- Approved member: show matches ----
    return (
        <View style={[styles.container, { backgroundColor: themeColors.background }]}>
            {/* Calendar strip */}
            <View style={[styles.calendarStrip, { borderBottomColor: themeColors.border }]}>
                <DatePickerStrip
                    dates={dates}
                    selectedDate={selectedDate}
                    onSelectDate={(date) => setSelectedDate(date)}
                    counts={dateCounts}
                />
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
                                { backgroundColor: selectedLeague === league ? themeColors.accent : themeColors.surfaceElevated },
                            ]}
                        >
                            <Text style={[styles.leagueChipText, { color: selectedLeague === league ? themeColors.accentText : themeColors.mutedText }]}>
                                {league === 'All' ? i18n.t('common.all') : toTitleCase(league)}
                            </Text>
                        </TouchableOpacity>
                    ))}
                </ScrollView>
            </View>

            {/* VIP active badge */}
            <View style={[styles.activeBanner, { backgroundColor: themeColors.glass, borderColor: themeColors.accent }]}>
                <Crown size={14} color={accent} />
                <Text style={[styles.activeBannerText, { color: accent }]}>{i18n.t('vip.activeBanner')}</Text>
            </View>

            {loading ? (
                <SkeletonList style={styles.scrollContent} />
            ) : filteredMatches.length > 0 ? (
                <MatchSectionList
                    matches={filteredMatches}
                    access={{ paid: false, vip: memberStatus === 'active' }}
                    selectedDate={selectedDate}
                    style={styles.content}
                    contentContainerStyle={[styles.scrollContent, { paddingBottom: tabBarBottomPadding }]}
                    refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent} colors={[accent]} />}
                    ListHeaderComponent={
                        <View style={styles.sectionHeader}>
                            <Crown size={14} color={accent} />
                            <Text style={[styles.sectionTitle, { color: themeColors.text }]}>{i18n.t('vip.sectionTitle')}</Text>
                        </View>
                    }
                />
            ) : (
                <ScrollView contentContainerStyle={[styles.emptyContainer, { paddingBottom: tabBarBottomPadding }]}>
                    <View style={[styles.emptyIconWrapper, { backgroundColor: themeColors.surfaceElevated }]}>
                        <Crown size={36} color={themeColors.mutedText} />
                    </View>
                    <Text style={[styles.emptyText, { color: themeColors.text }]}>{i18n.t('vip.emptyTitle')}</Text>
                    <Text style={[styles.emptySubtext, { color: themeColors.mutedText }]}>
                        {i18n.t('vip.emptySub')}
                    </Text>
                </ScrollView>
            )}
        </View>
    );
}

function getStyles(themeColors: ThemeColors) {
    return StyleSheet.create({
    container: { flex: 1 },

    gateContainer: {
        padding: 16,
        paddingTop: 24,
        alignItems: 'center',
        gap: 12,
        paddingBottom: 80,
    },
    gateBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 12,
        marginBottom: 2,
    },
    gateBadgeText: { ...typography.gateBadge, color: onColor(themeColors.gold) },
    gateTitle: { ...typography.gateTitle, fontSize: 22, lineHeight: 28 },
    gateSubtitle: { ...typography.gateSubtitle, fontSize: 13, lineHeight: 18, textAlign: 'center', paddingHorizontal: 8 },
    featureRow: { flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'flex-start', width: '100%', paddingHorizontal: 4 },
    featureText: { ...typography.featureText, fontSize: 12, lineHeight: 16 },
    primaryBtn: {
        borderRadius: 12,
        width: '100%',
        marginTop: 4,
        minHeight: 44,
    },
    tokenActionBtn: {
        flex: 1,
        marginTop: 0,
    },
    primaryBtnText: { ...typography.primaryBtn, color: themeColors.accentText },
    secondaryBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingVertical: 10,
        borderRadius: 12,
        width: '100%',
        borderWidth: 1,
        minHeight: 44,
    },
    secondaryBtnText: { ...typography.secondaryBtn },
    pendingCard: {
        width: '100%',
        padding: 14,
        borderRadius: 14,
        alignItems: 'center',
        gap: 8,
        borderWidth: 1,
        borderStyle: 'dashed',
    },
    pendingTitle: { ...typography.pendingTitle, fontSize: 14 },
    pendingText: { ...typography.pendingText, fontSize: 12, lineHeight: 16, textAlign: 'center' },
    tokenInputCard: {
        width: '100%',
        padding: 14,
        borderRadius: 14,
        borderWidth: 1,
        gap: 10,
    },
    tokenInputLabel: { ...typography.tokenLabel },
    tokenInput: {
        borderWidth: 1,
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
        ...typography.tokenInput,
        fontSize: 14,
    },
    tokenBtnRow: { flexDirection: 'row', gap: 8 },
    tokenRow: { flexDirection: 'row', gap: 8 },
    telegramBtn: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 10,
        borderRadius: 12,
        borderWidth: 1,
        minHeight: 44,
    },
    telegramText: { ...typography.secondaryBtn },
    cancelBtn: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, justifyContent: 'center', minHeight: 44 },
    cancelBtnText: { ...typography.cancelBtn },

    // Active member screen
    activeBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 5,
        borderBottomWidth: 1,
    },
    activeBannerText: { ...typography.sectionLabel },
    calendarStrip: { borderBottomWidth: 1, paddingBottom: 2 },
    filterSection: { paddingHorizontal: 12, paddingTop: 6 },
    leaguesScroll: { paddingVertical: 4, gap: 8 },
    leagueChip: { paddingHorizontal: 12, minHeight: 32, justifyContent: 'center', borderRadius: 12, borderWidth: 1, borderColor: themeColors.border },
    leagueChipText: { ...typography.chipText },
    content: { flex: 1 },
    scrollContent: { padding: 12, paddingTop: 12, paddingBottom: 40 },
    sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12, marginTop: 4 },
    sectionTitle: { ...typography.sectionTitle },
    skeletonList: { padding: 8, width: '100%' },
    loadingContainer: { paddingVertical: 60, alignItems: 'center' },
    fixtureGrid: { gap: 8 },
    emptyContainer: { paddingVertical: 60, alignItems: 'center', gap: 14 },
    emptyIconWrapper: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
    emptyText: { ...typography.emptyText },
    emptySubtext: { ...typography.emptySubtext, textAlign: 'center', paddingHorizontal: 36 },
    });
}

export default withErrorBoundary(VIPTipsScreen);
