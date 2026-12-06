import type { SupabaseClient } from '@supabase/supabase-js';
import type { PublishReportEntry, Recommendation } from './analysis';
import { getByDate as getAnalysisByDate } from './analysis';
import { TOTAL_QUOTA, exactTierQuotas, type TierQuotaCount } from './analysis-run';
import { getByDate, getByTypeAndDate } from './matches';
import { getMembershipStatus } from './tokens';

/** Tiers counted in the publishing check. `unassigned` is an admin-only
 * bucket; the three published tiers are what the mobile app requests. */
export const CHECK_TIERS = ['unassigned', 'free', 'vip', 'paid'] as const;
export type CheckTier = (typeof CHECK_TIERS)[number];

export interface TierCounts {
    unassigned: number;
    free: number;
    vip: number;
    paid: number;
}

export interface AppVisibility {
    free: number;
    vip: number;
    paid: number;
    total: number;
}

export interface AnalysisQuotaSummary {
    status: string;
    free: TierQuotaCount;
    vip: TierQuotaCount;
    paid: TierQuotaCount;
    total: TierQuotaCount;
}

export interface PublishingCheck {
    date: string;
    /** Stored analysis split counts vs the exact tier quotas. */
    analysis?: AnalysisQuotaSummary;
    /** Rows stored for the date, grouped by tier. */
    tiers: TierCounts;
    /** Rows with a non-null ai_prediction, grouped by tier. */
    withPrediction: TierCounts;
    /** Counts returned by /api/app/matches/by-type-and-date for this date. */
    routeCounts: AppVisibility;
    /** What the app's client-side membership gate shows. The match routes
     * themselves are public by tier and do not require a device id. */
    nonMember: AppVisibility;
    member: AppVisibility;
    membership?: { deviceId: string; vip: string; paid: string };
    lastApprove?: {
        status: string;
        approvedAt?: string;
        approvedBy?: string;
        report: PublishReportEntry[];
        errors: PublishReportEntry[];
        resultError?: string;
    };
}

function emptyVisibility(): AppVisibility {
    return { free: 0, vip: 0, paid: 0, total: 0 };
}

/**
 * Diagnose a date through the same data functions the app routes call:
 * getByDate (by-date route) and getByTypeAndDate (Home / VIP / Premium).
 * Nothing here reads a secret; the optional device id is only used to report
 * the membership status the app would see for that install.
 */
export async function getPublishingCheck(
    db: SupabaseClient,
    input: { date: string; deviceId?: string; username?: string },
): Promise<PublishingCheck> {
    const stored = await getByDate(db, input.date);
    const tiers: TierCounts = { unassigned: 0, free: 0, vip: 0, paid: 0 };
    const withPrediction: TierCounts = { unassigned: 0, free: 0, vip: 0, paid: 0 };
    for (const match of stored) {
        const tier = match.matchType;
        if (tier !== 'free' && tier !== 'vip' && tier !== 'paid' && tier !== 'unassigned') continue;
        tiers[tier]++;
        if (match.aiPrediction) withPrediction[tier]++;
    }

    const apiCounts = emptyVisibility();
    for (const tier of ['free', 'vip', 'paid'] as const) {
        // Mirrors the by-type-and-date route: excludeUnpublishedPicks is only
        // set for the unassigned query, and void results are always hidden.
        const matches = await getByTypeAndDate(db, tier, input.date, 100, {
            excludeUnpublishedPicks: false,
            excludeVoid: true,
        });
        apiCounts[tier] = matches.length;
    }
    apiCounts.total = apiCounts.free + apiCounts.vip + apiCounts.paid;

    const membership: PublishingCheck['membership'] = input.deviceId
        ? {
            deviceId: input.deviceId,
            vip: (await getMembershipStatus(db, { deviceId: input.deviceId, username: input.username, type: 'vip' })).status,
            paid: (await getMembershipStatus(db, { deviceId: input.deviceId, username: input.username, type: 'paid' })).status,
        }
        : undefined;

    const analysis = await getAnalysisByDate(db, input.date);
    const report = analysis?.approveReport ?? [];
    const quotas = exactTierQuotas();
    const summarize = (recommendations: Recommendation[], tier: 'free' | 'vip' | 'paid'): TierQuotaCount => ({
        target: quotas[tier],
        actual: recommendations.length,
        forced: recommendations.filter((rec) => rec.forced === true).length,
    });
    const analysisQuota: AnalysisQuotaSummary | undefined = analysis
        ? (() => {
            const free = summarize(analysis.freeRecommendations, 'free');
            const vip = summarize(analysis.vipRecommendations, 'vip');
            const paid = summarize(analysis.paidRecommendations, 'paid');
            return {
                status: analysis.status,
                free,
                vip,
                paid,
                total: {
                    target: TOTAL_QUOTA,
                    actual: free.actual + vip.actual + paid.actual,
                    forced: free.forced + vip.forced + paid.forced,
                },
            };
        })()
        : undefined;

    return {
        date: input.date,
        ...(analysisQuota ? { analysis: analysisQuota } : {}),
        tiers,
        withPrediction,
        routeCounts: apiCounts,
        nonMember: { free: apiCounts.free, vip: 0, paid: 0, total: apiCounts.free },
        member: { ...apiCounts },
        ...(membership ? { membership } : {}),
        ...(analysis
            ? {
                lastApprove: {
                    status: analysis.status,
                    approvedAt: analysis.approvedAt,
                    approvedBy: analysis.approvedBy,
                    report,
                    errors: report.filter((entry) => entry.status === 'failed'),
                    ...(report.length === 0 && analysis.status !== 'approved'
                        ? { resultError: `No approve report yet (status: ${analysis.status})` }
                        : {}),
                },
            }
            : {}),
    };
}
