import { View, Text, ScrollView, TouchableOpacity, StyleSheet, RefreshControl, TextInput, Alert, Platform } from 'react-native';
import { Crown, CheckCircle2, Zap, Trophy, ShieldCheck, CreditCard, Sparkles, Key, Clock, ShoppingCart, Send } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { useState, useCallback, useEffect, useRef } from 'react';
import { useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import type { ThemeColors } from '../../theme/colors';
import { useUser } from '../../context/UserContext';
import { useDialog } from '../../context/DialogContext';
import { typography } from '../../theme/typography';
import { SUBSCRIPTION_PRODUCTS, getTierForProduct } from '@trophy-games/shared/subscriptions';
import { formatPlanEndDate, getPlan } from '@trophy-games/shared/plans';
import type { PlanId } from '@trophy-games/shared/plans';
import { useIap, ProductSubscription } from '../../hooks/useIap';
import { api } from '../../api/client';
import { withErrorBoundary } from '../../components/ScreenErrorBoundary';
import { useNoConnectionDialog } from '../../hooks/useNoConnectionDialog';
import { purchaseFlow } from '../../utils/purchaseFlow';
import { planTitleFor } from '../../utils/planTitle';
import { NeonButton } from '../../components/neon/NeonButton';
import { onColor, readableAccent, withAlpha } from '../../components/neon/tokens';
import { EmailTokenModal } from '../../components/EmailTokenModal';
import i18n, { tArray } from '../../locales';
import { useMembership } from '../../context/MembershipContext';

type MemberStatus = 'none' | 'pending' | 'approved' | 'active' | 'loading';

function MembershipStoreScreen() {
    const { themeColors, isDark } = useTheme();
    const styles = getStyles(themeColors);
    const insets = useSafeAreaInsets();
    const tabBarBottomPadding = 60 + insets.bottom;
    const accent = readableAccent(themeColors);
    // VIP / Premium plan cards use the brand gold, independent of the accent.
    const gold = themeColors.gold;
    const planBorder = withAlpha(gold, isDark ? 0.3 : 0.45);
    const [refreshing, setRefreshing] = useState(false);
    const [tokenInput, setTokenInput] = useState('');
    const [showTokenInput, setShowTokenInput] = useState(false);
    const [verifyingToken, setVerifyingToken] = useState(false);
    const [requesting, setRequesting] = useState<string | null>(null);
    const [purchasing, setPurchasing] = useState<string | null>(null);
    const membership = useMembership();
    const deviceId = membership.deviceId;

    const { plan } = useLocalSearchParams<{ plan?: string }>();
    const { active, showPurchaseSuccess, showPurchaseFailed, showEmailRequest, joinTelegram } = useDialog();
    const scrollRef = useRef<ScrollView>(null);
    const planOffsetsRef = useRef<Record<string, number>>({});
    const contentTopRef = useRef(0);
    const [highlightPlan, setHighlightPlan] = useState<string | null>(null);
    const purchaseRetryRef = useRef<() => void>(() => {});

    // After a successful purchase: show the "email my token" modal; if the
    // user skips it, show a banner that reopens the modal.
    const [emailModal, setEmailModal] = useState<{ deviceId: string; purchaseToken: string } | null>(null);
    const [emailPurchase, setEmailPurchase] = useState<{ deviceId: string; purchaseToken: string } | null>(null);
    const [emailBannerShown, setEmailBannerShown] = useState(false);

    const { username } = useUser();

    // ── IAP hook (Google Play Billing) ──
    const {
        products: iapProducts,
        activeSubscription: iapActiveSub,
        loading: iapLoading,
        error: iapError,
        purchase: iapPurchase,
        refresh: iapRefresh,
    } = useIap({
        deviceId,
        onPurchaseSuccess: async (_tier: 'vip' | 'paid', purchaseToken: string, productId: string) => {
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
                    let expiresAt = result.alreadyRecorded ? undefined : result.expiresAt;
                    if (result.alreadyRecorded) {
                        try {
                            const active = await api.purchases.getActiveSubscription(deviceId);
                            if (active?.productId === productId) expiresAt = active.expiresAt;
                        } catch {
                            // Optional — the dialog still works without a date.
                        }
                    }
                    showPurchaseSuccess({ tier, planTitle: planTitleFor(productId), expiresAt });
                    await membership.refresh();
                    if (deviceId) {
                        const info = { deviceId, purchaseToken };
                        setEmailPurchase(info);
                        setEmailModal(info);
                        setEmailBannerShown(false);
                    }
                } else {
                    showPurchaseFailed({ message: result.reason || i18n.t('market.purchaseActivateBody') });
                }
            } catch (e) {
                showPurchaseFailed({
                    message: e instanceof Error ? e.message : i18n.t('market.subscribeErrorBody'),
                });
            }
        },
        onPurchaseError: (msg: string) => {
            showPurchaseFailed({ message: msg, onRetry: () => purchaseRetryRef.current() });
        },
    });

    // Membership status comes from the single provider (server + cached fallback).
    const vipTokenStatus: MemberStatus = membership.status === 'loading' ? 'loading' : (membership.vipStatus as MemberStatus);
    const paidTokenStatus: MemberStatus = membership.status === 'loading' ? 'loading' : (membership.paidStatus as MemberStatus);

    // Status priority: real IAP purchase > manually granted access.
    // VIP status is shared across weekly and monthly (same tier)
    const vipStatus: MemberStatus = iapActiveSub?.tier === 'vip' ? 'active' : vipTokenStatus;
    const paidStatus: MemberStatus = iapActiveSub?.tier === 'paid' ? 'active' : paidTokenStatus;

    const retryConnection = useCallback(async (): Promise<boolean> => {
        try {
            await Promise.all([membership.refresh(), iapRefresh()]);
            return true;
        } catch {
            return false;
        }
    }, [membership, iapRefresh]);

    const connection = useNoConnectionDialog(null, retryConnection);

    const onRefresh = useCallback(async () => {
        connection.arm();
        setRefreshing(true);
        await Promise.all([membership.refresh(), iapRefresh()]);
        setRefreshing(false);
    }, [connection, membership, iapRefresh]);

    /** Submit the manual request with the address collected by the email dialog. */
    const submitManualRequest = async (type: 'vip' | 'paid', planId: PlanId, email: string) => {
        if (!deviceId) return { ok: false, error: i18n.t('market.requestFailed') };
        setRequesting(planId);
        try {
            const result = await api.tokens.requestMembership(
                deviceId,
                type,
                username || undefined,
                email,
                planId,
            );
            if (!result.success) {
                return { ok: false, error: result.reason || i18n.t('market.requestFailed') };
            }
            const planName = getPlan(planId)?.name ?? type.toUpperCase();
            Alert.alert(
                i18n.t('market.requestSuccessTitle'),
                i18n.t('market.requestSuccessBody', { type: planName }),
            );
            return { ok: true };
        } catch {
            return { ok: false, error: i18n.t('market.requestErrorBody') };
        } finally {
            setRequesting(null);
        }
    };

    const askForEmail = (type: 'vip' | 'paid', planId: PlanId) => {
        if (!deviceId) return;
        showEmailRequest({
            title: i18n.t('emailRequest.manualTitle'),
            subtitle: i18n.t('emailRequest.manualBody'),
            note: i18n.t('emailRequest.manualNote'),
            submitLabel: i18n.t('market.requestTokenBtn'),
            onSubmit: (email: string) => submitManualRequest(type, planId, email),
        });
    };

    const handleVerifyToken = async () => {
        if (!tokenInput.trim() || !deviceId) return;
        setVerifyingToken(true);
        try {
            const result = await api.tokens.verifyToken(
                tokenInput.trim(),
                deviceId,
                username || undefined,
            );
            if (result.valid) {
                Alert.alert(i18n.t('market.verifySuccessTitle'), i18n.t('market.verifySuccessBody'));
                setShowTokenInput(false);
                setTokenInput('');
                await membership.refresh();
            } else {
                Alert.alert(i18n.t('market.verifyInvalidTitle'), result.reason || i18n.t('market.verifyInvalidBody'));
            }
        } catch {
            Alert.alert(i18n.t('market.verifyErrorTitle'), i18n.t('market.verifyErrorBody'));
        }
        setVerifyingToken(false);
    };

    /** Handle Google Play subscription purchase */
    const handleSubscribe = async (productId: string, _tier: 'vip' | 'paid') => {
        if (!deviceId) return;
        purchaseRetryRef.current = () => void handleSubscribe(productId, _tier);
        purchaseFlow.setBusy(true);
        setPurchasing(productId);
        try {
            const result = await iapPurchase(productId);
            if (!result.success && result.reason) {
                if (!result.reason.toLowerCase().includes('cancel')) {
                    showPurchaseFailed({
                        message: result.reason,
                        onRetry: () => purchaseRetryRef.current(),
                    });
                }
            }
            // On success, the onPurchaseSuccess callback above records the purchase.
        } catch (e) {
            const message = e instanceof Error ? e.message : i18n.t('market.subscribeErrorBody');
            showPurchaseFailed({ message, onRetry: () => purchaseRetryRef.current() });
        } finally {
            purchaseFlow.setBusy(false);
            setPurchasing(null);
        }
    };

    /** Find a Google Play product by exact product ID */
    const getProduct = (productId: string) =>
        iapProducts.find(p => p.id === productId);

    /** Format price string from v15 ProductSubscription */
    const formatPrice = (product: ProductSubscription | undefined): string | null => {
        if (!product) return null;
        return product.displayPrice || product.price || null;
    };

    // Individual product lookups — each card gets its own product
    const vipWeeklyProduct  = getProduct(SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId);
    const vipMonthlyProduct = getProduct(SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId);
    const paidMonthlyProduct = getProduct(SUBSCRIPTION_PRODUCTS.PAID_MONTHLY.productId);

    // Active IAP product IDs for border highlighting
    const activeProductId = iapActiveSub?.productId ?? null;

    // When the subscription dialog sends us here with a plan, scroll to and
    // highlight that card.
    const scrollToPlan = useCallback((productId: string) => {
        const offset = contentTopRef.current + (planOffsetsRef.current[productId] ?? 0) - 24;
        scrollRef.current?.scrollTo({ y: Math.max(0, offset), animated: true });
    }, []);

    useEffect(() => {
        if (!plan) return;
        setHighlightPlan(plan);
        const timer = setTimeout(() => scrollToPlan(plan), 350);
        return () => clearTimeout(timer);
    }, [plan, scrollToPlan]);

    const StatusBadge = ({ status, iapActive }: { status: MemberStatus; iapActive: boolean }) => {
        if (status === 'none' || status === 'loading') return null;

        const config = iapActive
            ? { color: themeColors.success, icon: ShoppingCart, label: i18n.t('market.statusSubscribed') }
            : {
                pending: { color: themeColors.warning, icon: Clock, label: i18n.t('market.statusPending') },
                approved: { color: themeColors.success, icon: CheckCircle2, label: i18n.t('market.statusApproved') },
                active: { color: themeColors.accent, icon: Crown, label: i18n.t('market.statusActive') },
            }[status as 'pending' | 'approved' | 'active'];

        if (!config) return null;
        const displayColor = onColor(config.color);

        return (
            <View style={[styles.statusPill, { backgroundColor: themeColors.glass, borderColor: themeColors.accent }]}>
                <config.icon size={10} color={displayColor} />
                <Text style={[styles.statusText, { color: displayColor }]}>{config.label}</Text>
            </View>
        );
    };

    const membershipTimedOutRef = useRef(false);
    const [membershipTimedOut, setMembershipTimedOut] = useState(false);
    useEffect(() => {
        if (membership.status !== 'loading') {
            membershipTimedOutRef.current = false;
            setMembershipTimedOut(false);
            return;
        }
        const timer = setTimeout(() => {
            membershipTimedOutRef.current = true;
            setMembershipTimedOut(true);
        }, 8000);
        return () => clearTimeout(timer);
    }, [membership.status]);

    const isLoading = membership.status === 'loading' && !membershipTimedOut;
    const showMembershipRetry = (membership.status === 'error' || membershipTimedOut) && membership.status !== 'active';

    // Helper: renders the action area for a subscription card
    const renderCardActions = (
        productId: string,
        planId: PlanId,
        product: ProductSubscription | undefined,
        status: MemberStatus,
        tier: 'vip' | 'paid',
        priceSuffix: string,
    ) => {
        if (isLoading) {
            return (
                <View style={styles.loadingRow}>
                    <View style={[styles.emptyBar, { backgroundColor: themeColors.surfaceElevated }]} />
                    <Text style={[styles.loadingText, { color: themeColors.mutedText }]}>{i18n.t('common.checking')}</Text>
                </View>
            );
        }
        if (showMembershipRetry && status !== 'active' && status !== 'approved' && status !== 'pending') {
            return (
                <View style={styles.actionGroup}>
                    <NeonButton
                        style={styles.subscribeBtn}
                        onPress={() => { setMembershipTimedOut(false); void membership.refresh(); void iapRefresh(); }}
                        accessibilityRole="button"
                    >
                        <Text style={[styles.subscribeBtnText, { color: themeColors.accentText }]}>{i18n.t('common.retry')}</Text>
                    </NeonButton>
                </View>
            );
        }
        if (status === 'none') {
            return (
                <View style={styles.actionGroup}>
                    <NeonButton
                        style={styles.subscribeBtn}
                        onPress={() => handleSubscribe(productId, tier)}
                        disabled={purchasing !== null || iapLoading}
                        accessibilityRole="button"
                    >
                        <ShoppingCart size={16} color={themeColors.accentText} />
                        <Text style={[styles.subscribeBtnText, { color: themeColors.accentText }]}>
                            {formatPrice(product)
                                ? `${formatPrice(product)}${priceSuffix}`
                                : i18n.t('market.subscribeBtn')}
                        </Text>
                    </NeonButton>
                    <TouchableOpacity
                        style={styles.textBtn}
                        onPress={() => askForEmail(tier, planId)}
                        disabled={requesting === planId}
                        accessibilityRole="button"
                    >
                        <Text style={[styles.textBtnLabel, { color: themeColors.mutedText }]}>{i18n.t('market.requestTokenBtn')}</Text>
                    </TouchableOpacity>
                </View>
            );
        }
        if (status === 'pending') {
            return (
                <View style={[styles.pendingInfo, { backgroundColor: themeColors.surfaceElevated }]}>
                    <Clock size={16} color={themeColors.mutedText} />
                    <Text style={[styles.pendingText, { color: themeColors.mutedText }]}>{i18n.t('market.reviewingBody')}</Text>
                </View>
            );
        }
        // active / approved
        const activePlanId = tier === 'vip' ? membership.vipPlanId : membership.paidPlanId;
        const activeExpiresAt = tier === 'vip' ? membership.vipExpiresAt : membership.paidExpiresAt;
        const plan = getPlan(planId);
        const isThisPlan = activePlanId === planId;
        const planDate = formatPlanEndDate(activeExpiresAt);
        return (
            <View style={[styles.activeInfo, { backgroundColor: themeColors.glass }]}>
                <CheckCircle2 size={16} color={accent} />
                <Text style={[styles.activeInfoText, { color: accent }]}>
                    {isThisPlan && planDate !== 'unknown'
                        ? i18n.t('market.planActiveUntil', {
                            plan: plan?.name ?? tier.toUpperCase(),
                            date: planDate,
                        })
                        : activeProductId === productId && iapActiveSub?.expiresAt
                            ? i18n.t('market.subscribedExpires', { date: new Date(iapActiveSub.expiresAt).toLocaleDateString() })
                            : i18n.t('market.accessActive')}
                </Text>
            </View>
        );
    };

    return (
        <View style={[styles.container, { backgroundColor: themeColors.background }]}>
            <ScrollView
                ref={scrollRef}
                showsVerticalScrollIndicator={false}
                contentContainerStyle={{ paddingBottom: tabBarBottomPadding }}
                refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={accent} />}
            >
                {/* Email banner: shown after the user skips the post-purchase modal */}
                {emailBannerShown && emailPurchase ? (
                    <View style={styles.emailBanner}>
                        <TouchableOpacity style={styles.emailBannerMain} onPress={() => setEmailModal(emailPurchase)} accessibilityRole="button">
                            <Text style={[styles.emailBannerText, { color: themeColors.text }]}>
                                {i18n.t('market.emailBanner')}
                            </Text>
                            <Key size={16} color={accent} />
                        </TouchableOpacity>
                    </View>
                ) : null}

                {/* Hero section */}
                <View style={[styles.hero, { backgroundColor: themeColors.surface, borderColor: themeColors.border, borderWidth: 1 }]}>
                    <View style={styles.heroContent}>
                        <View style={[styles.heroBadge, { backgroundColor: themeColors.glass }]}>
                            <Sparkles size={14} color={accent} />
                            <Text style={[styles.heroBadgeText, { color: accent }]}>{i18n.t('market.heroBadge')}</Text>
                        </View>
                        <Text style={[styles.heroTitle, { color: themeColors.text }]}>{i18n.t('market.heroTitle')}</Text>
                        <Text style={[styles.heroSubtitle, { color: themeColors.mutedText }]}>
                            {i18n.t('market.heroSubtitle')}
                        </Text>
                    </View>
                </View>

                <View
                    style={styles.content}
                    onLayout={(event) => {
                        contentTopRef.current = event.nativeEvent.layout.y;
                    }}
                >
                    {/* Token Input Section (if approved) */}
                    {(vipTokenStatus === 'approved' || paidTokenStatus === 'approved' || showTokenInput) && (
                        <View style={[styles.card, { backgroundColor: themeColors.surface, borderColor: themeColors.accent, borderWidth: 2 }]}>
                            <View style={styles.cardHeader}>
                                <Key size={20} color={accent} />
                                <Text style={[styles.cardTitle, { color: themeColors.text }]}>{i18n.t('market.tokenTitle')}</Text>
                            </View>
                            <TextInput
                                style={[styles.input, { backgroundColor: themeColors.surfaceElevated, color: themeColors.text, borderColor: themeColors.border }]}
                                placeholder={i18n.t('market.tokenPlaceholder')}
                                placeholderTextColor={themeColors.mutedText}
                                value={tokenInput}
                                onChangeText={setTokenInput}
                                autoCapitalize="characters"
                            />
                            <NeonButton
                                style={styles.actionBtn}
                                onPress={handleVerifyToken}
                                disabled={verifyingToken || !tokenInput.trim()}
                                accessibilityRole="button"
                            >
                                <Text style={[styles.actionBtnText, { color: themeColors.accentText }]}>{i18n.t('market.activateBtn')}</Text>
                            </NeonButton>
                        </View>
                    )}

                    {/* IAP status banner */}
                    {iapError && Platform.OS === 'android' && !iapLoading && (
                        <View style={[styles.iapNotice, { backgroundColor: themeColors.surfaceElevated, borderColor: themeColors.border }]}>
                            <Text style={[styles.iapNoticeText, { color: themeColors.mutedText }]}>
                                {i18n.t('market.iapNotice', { error: iapError.includes('not available') ? i18n.t('market.iapNoticeUnavailable') : iapError })}
                            </Text>
                        </View>
                    )}

                    {/* MEMBERSHIP PLANS */}
                    <Text style={[styles.sectionTitle, { color: themeColors.text }]}>{i18n.t('market.sectionTitle')}</Text>

                    {/* ── VIP WEEKLY CARD ── */}
                    <View
                        testID="store-plan-vip-weekly"
                        style={[
                            styles.card,
                            { borderColor: activeProductId === SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId || membership.vipPlanId === 'vip_weekly' ? gold : planBorder },
                            highlightPlan === SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId && styles.highlightedCard,
                        ]}
                        onLayout={(event) => {
                            planOffsetsRef.current[SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId] = event.nativeEvent.layout.y;
                        }}
                    >
                        <View style={styles.cardTop}>
                            <View style={styles.cardHeader}>
                                <Crown size={20} color={gold} />
                                <View>
                                    <Text style={[styles.planTitle, { color: themeColors.text }]}>{i18n.t('market.vipWeeklyTitle')}</Text>
                                    <Text style={[styles.planSubtitle, { color: themeColors.mutedText }]}>{i18n.t('market.vipWeeklySubtitle')}</Text>
                                </View>
                            </View>
                            <StatusBadge
                                status={vipStatus}
                                iapActive={activeProductId === SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId}
                            />
                        </View>
                        <View style={styles.features}>
                            {tArray('market.vipWeeklyFeatures').map((f, i) => (
                                <View key={i} style={styles.featureLine}>
                                    <ShieldCheck size={13} color={gold} />
                                    <Text style={[styles.featureText, { color: themeColors.text }]}>{f}</Text>
                                </View>
                            ))}
                        </View>
                        {renderCardActions(
                            SUBSCRIPTION_PRODUCTS.VIP_WEEKLY.productId,
                            'vip_weekly',
                            vipWeeklyProduct,
                            vipStatus,
                            'vip',
                            '/week',
                        )}
                    </View>

                    {/* ── VIP MONTHLY CARD ── */}
                    <View
                        testID="store-plan-vip-monthly"
                        style={[
                            styles.card,
                            { borderColor: activeProductId === SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId || membership.vipPlanId === 'vip_monthly' ? gold : planBorder },
                            highlightPlan === SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId && styles.highlightedCard,
                        ]}
                        onLayout={(event) => {
                            planOffsetsRef.current[SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId] = event.nativeEvent.layout.y;
                        }}
                    >
                        <View style={styles.cardTop}>
                            <View style={styles.cardHeader}>
                                <Crown size={20} color={gold} />
                                <View>
                                    <Text style={[styles.planTitle, { color: themeColors.text }]}>{i18n.t('market.vipMonthlyTitle')}</Text>
                                    <Text style={[styles.planSubtitle, { color: themeColors.mutedText }]}>{i18n.t('market.vipMonthlySubtitle')}</Text>
                                </View>
                            </View>
                            <StatusBadge
                                status={vipStatus}
                                iapActive={activeProductId === SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId}
                            />
                        </View>
                        <View style={styles.features}>
                            {tArray('market.vipMonthlyFeatures').map((f, i) => (
                                <View key={i} style={styles.featureLine}>
                                    <ShieldCheck size={13} color={gold} />
                                    <Text style={[styles.featureText, { color: themeColors.text }]}>{f}</Text>
                                </View>
                            ))}
                        </View>
                        {/* Best value badge */}
                        <View style={[styles.savingsBadge, { backgroundColor: withAlpha(gold, 0.1), borderColor: withAlpha(gold, 0.4) }]}>
                            <Zap size={10} color={gold} />
                            <Text style={[styles.savingsText, { color: gold }]}>{i18n.t('market.bestValue')}</Text>
                        </View>
                        {renderCardActions(
                            SUBSCRIPTION_PRODUCTS.VIP_MONTHLY.productId,
                            'vip_monthly',
                            vipMonthlyProduct,
                            vipStatus,
                            'vip',
                            '/month',
                        )}
                    </View>

                    {/* ── PAID MONTHLY CARD ── */}
                    <View
                        testID="store-plan-paid-monthly"
                        style={[
                            styles.card,
                            { borderColor: activeProductId === SUBSCRIPTION_PRODUCTS.PAID_MONTHLY.productId || membership.paidPlanId === 'paid_monthly' ? gold : planBorder },
                            highlightPlan === SUBSCRIPTION_PRODUCTS.PAID_MONTHLY.productId && styles.highlightedCard,
                        ]}
                        onLayout={(event) => {
                            planOffsetsRef.current[SUBSCRIPTION_PRODUCTS.PAID_MONTHLY.productId] = event.nativeEvent.layout.y;
                        }}
                    >
                        <View style={styles.cardTop}>
                            <View style={styles.cardHeader}>
                                <Trophy size={20} color={gold} />
                                <View>
                                    <Text style={[styles.planTitle, { color: themeColors.text }]}>{i18n.t('market.paidMonthlyTitle')}</Text>
                                    <Text style={[styles.planSubtitle, { color: themeColors.mutedText }]}>{i18n.t('market.paidMonthlySubtitle')}</Text>
                                </View>
                            </View>
                            <StatusBadge
                                status={paidStatus}
                                iapActive={activeProductId === SUBSCRIPTION_PRODUCTS.PAID_MONTHLY.productId}
                            />
                        </View>
                        <View style={styles.features}>
                            {tArray('market.paidMonthlyFeatures').map((f, i) => (
                                <View key={i} style={styles.featureLine}>
                                    <ShieldCheck size={13} color={gold} />
                                    <Text style={[styles.featureText, { color: themeColors.text }]}>{f}</Text>
                                </View>
                            ))}
                        </View>
                        {renderCardActions(
                            SUBSCRIPTION_PRODUCTS.PAID_MONTHLY.productId,
                            'paid_monthly',
                            paidMonthlyProduct,
                            paidStatus,
                            'paid',
                            '/month',
                        )}
                    </View>

                    {/* Support / Info */}
                    <View style={[styles.footer, { backgroundColor: themeColors.surfaceElevated }]}>
                        <InfoSection icon={ShieldCheck} title={i18n.t('market.infoTitle1')} desc={i18n.t('market.infoDesc1')} />
                        <View style={styles.divider} />
                        <InfoSection icon={CreditCard} title={i18n.t('market.infoTitle2')} desc={i18n.t('market.infoDesc2')} />
                    </View>

                    {/* Telegram invite */}
                    <TouchableOpacity
                        style={styles.telegramRow}
                        onPress={() => void joinTelegram()}
                        accessibilityRole="link"
                        accessibilityLabel={i18n.t('market.telegramRow')}
                        activeOpacity={0.7}
                    >
                        <Send size={15} color={accent} />
                        <Text style={[styles.telegramText, { color: themeColors.mutedText }]}>
                            {i18n.t('market.telegramRow')}
                        </Text>
                    </TouchableOpacity>
                </View>
            </ScrollView>

            {/* Post-purchase email modal (backup copy of your token) */}
            <EmailTokenModal
                visible={emailModal !== null && active === null}
                deviceId={emailModal?.deviceId ?? ''}
                purchaseToken={emailModal?.purchaseToken ?? ''}
                onClose={() => setEmailModal(null)}
                onSkipped={() => {
                    setEmailModal(null);
                    setEmailBannerShown(true);
                }}
                onSubmitted={() => setEmailBannerShown(false)}
            />
        </View>
    );
}

function InfoSection({ icon: Icon, title, desc }: { icon: LucideIcon, title: string, desc: string }) {
    const { themeColors } = useTheme();
    const styles = getStyles(themeColors);
    return (
        <View style={styles.infoSection}>
            <View style={[styles.infoIcon, { backgroundColor: themeColors.background }]}>
                <Icon size={16} color={readableAccent(themeColors)} />
            </View>
            <View style={styles.infoContent}>
                <Text style={[styles.infoTitle, { color: themeColors.text }]}>{title}</Text>
                <Text style={[styles.infoDesc, { color: themeColors.mutedText }]}>{desc}</Text>
            </View>
        </View>
    );
}

function getStyles(themeColors: ThemeColors) {
    return StyleSheet.create({
    container: { flex: 1 },
    hero: {
        padding: 16,
        borderRadius: 14,
        marginBottom: 12,
        backgroundColor: themeColors.surface,
        borderWidth: 1,
        borderColor: themeColors.border,
    },
    heroContent: { alignItems: 'flex-start' },
    heroBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 12,
        marginBottom: 8,
        backgroundColor: themeColors.glass,
    },
    heroBadgeText: { ...typography.gateBadge },
    heroTitle: { fontSize: 20, fontWeight: '700', letterSpacing: -0.3, marginBottom: 6, lineHeight: 26 },
    heroSubtitle: { fontSize: 12, lineHeight: 17 },
    content: { paddingHorizontal: 16, gap: 12, paddingBottom: 32 },
    sectionTitle: { ...typography.cardTitle, fontSize: 15, marginBottom: -2 },
    card: {
        padding: 14,
        borderRadius: 14,
        borderWidth: 1,
        gap: 10,
    },
    highlightedCard: {
        borderWidth: 1.5,
        borderColor: themeColors.gold,
    },
    telegramRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 8,
    },
    telegramText: {
        fontSize: 12,
        fontWeight: '600',
    },
    cardHeader: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    cardTitle: { ...typography.cardTitle },
    cardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 },
    planTitle: { ...typography.planTitle, fontSize: 15 },
    planSubtitle: { fontSize: 11 },
    statusPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        paddingHorizontal: 6,
        paddingVertical: 3,
        borderRadius: 8,
        borderWidth: 1,
    },
    statusText: { ...typography.statusText },
    features: { gap: 6 },
    featureLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    featureText: { ...typography.body, fontSize: 12, lineHeight: 16 },
    description: { ...typography.body },
    // ── IAP / Subscribe ──
    subscribeBtn: {
        height: 44,
        borderRadius: 12,
    },
    subscribeBtnText: { ...typography.primaryBtn },
    actionGroup: { gap: 8 },
    textBtn: {
        minHeight: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    textBtnLabel: { fontSize: 12, fontWeight: '500', minHeight: 44, textAlign: 'center' },
    loadingRow: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 10,
    },
    loadingText: { fontSize: 12 },
    emptyBar: { height: 20, width: 160, borderRadius: 8 },
    // ── Generic ──
    actionBtn: {
        height: 44,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
    },
    actionBtnText: { ...typography.primaryBtn },
    outlineBtn: {
        height: 44,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1.5,
    },
    outlineBtnText: { ...typography.primaryBtn },
    pendingInfo: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 10,
        borderRadius: 10,
    },
    pendingText: { ...typography.medium, fontSize: 12 },
    activeInfo: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 10,
        borderRadius: 10,
    },
    activeInfoText: { ...typography.medium, fontSize: 12 },
    input: {
        height: 44,
        borderRadius: 10,
        paddingHorizontal: 12,
        fontSize: 14,
        fontWeight: '600',
        borderWidth: 1,
    },
    iapNotice: {
        padding: 10,
        borderRadius: 12,
        borderWidth: 1,
    },
    iapNoticeText: { fontSize: 11, lineHeight: 16 },
    savingsBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 8,
        borderWidth: 1,
        alignSelf: 'flex-start',
    },
    savingsText: { fontSize: 9, fontWeight: '700', letterSpacing: 0.5 },
    footer: {
        padding: 14,
        borderRadius: 14,
        gap: 12,
    },
    infoSection: { flexDirection: 'row', gap: 10 },
    infoIcon: { width: 28, height: 28, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
    infoContent: { flex: 1 },
    infoTitle: { ...typography.alertTitle, fontSize: 13 },
    infoDesc: { ...typography.caption, fontSize: 11, lineHeight: 15 },
    divider: { height: 1, backgroundColor: themeColors.border },
    // ── Email banner (post-purchase) ──
    emailBanner: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        backgroundColor: themeColors.surfaceElevated,
        borderColor: themeColors.accent,
        borderWidth: 1,
        borderRadius: 10,
        marginHorizontal: 16,
        marginTop: 10,
        padding: 10,
        paddingRight: 8,
    },
    emailBannerMain: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
    },
    emailBannerText: { ...typography.medium, fontSize: 12, letterSpacing: 0.1 },
    emailBannerClose: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    });
}

export default withErrorBoundary(MembershipStoreScreen);
