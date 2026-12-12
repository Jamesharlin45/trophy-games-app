/**
 * The single source of truth for the plans a user can buy or request.
 *
 * The same three plans are used by:
 *   - the mobile Store / subscription dialog (plan cards + manual requests),
 *   - the web admin (approve / token forms + lists),
 *   - the server (request validation, token storage, expiry, email copy),
 *   - Google Play Billing (product IDs / restore).
 *
 * Plans are fixed. A server must reject any other id (for example a
 * "paid_weekly" plan that does not exist). Keep this list deliberately small:
 * every plan has an explicit tier and an explicit number of days; expiry is
 * always computed from the plan, never guessed from the tier.
 */

export const PLAN_IDS = ['paid_monthly', 'vip_weekly', 'vip_monthly'] as const;

export type PlanId = (typeof PLAN_IDS)[number];

/** Access tier. Tiers are independent: VIP does not unlock Paid and vice versa. */
export type PlanTier = 'vip' | 'paid';

export interface PlanDefinition {
    /** Stable id stored in the database and sent by the app. */
    id: PlanId;
    /** Access tier granted by this plan. */
    tier: PlanTier;
    /** Exact length of the grant in days. Expiry = start + durationDays. */
    durationDays: number;
    /** Short human label for the duration, e.g. "7 Days". */
    durationLabel: string;
    /** Google Play subscription product id (must match Play Console). */
    productId: string;
    /** Human plan name, e.g. "VIP Weekly". Used in emails and admin lists. */
    name: string;
    /** Upper-case label used on plan cards. */
    label: string;
    /** Fallback price when the Play store price is not loaded. */
    priceLocalized: string;
}

export const PLANS: Readonly<Record<PlanId, PlanDefinition>> = {
    paid_monthly: {
        id: 'paid_monthly',
        tier: 'paid',
        durationDays: 30,
        durationLabel: '30 Days',
        productId: 'com.khanblair.trophygames.paid.monthly',
        name: 'Paid Monthly',
        label: 'PAID MONTHLY',
        priceLocalized: 'KSh 300/month',
    },
    vip_weekly: {
        id: 'vip_weekly',
        tier: 'vip',
        durationDays: 7,
        durationLabel: '7 Days',
        productId: 'com.khanblair.trophygames.vip.weekly',
        name: 'VIP Weekly',
        label: 'VIP WEEKLY',
        priceLocalized: 'KSh 200/week',
    },
    vip_monthly: {
        id: 'vip_monthly',
        tier: 'vip',
        durationDays: 30,
        durationLabel: '30 Days',
        productId: 'com.khanblair.trophygames.vip.monthly',
        name: 'VIP Monthly',
        label: 'VIP MONTHLY',
        priceLocalized: 'KSh 500/month',
    },
};

/** Every plan in a stable display order (weekly before monthly). */
export const ALL_PLANS: readonly PlanDefinition[] = [
    PLANS.vip_weekly,
    PLANS.vip_monthly,
    PLANS.paid_monthly,
];

export function isPlanId(value: unknown): value is PlanId {
    return typeof value === 'string' && (PLAN_IDS as readonly string[]).includes(value);
}

/** The plan definition, or null for an unknown / legacy id. */
export function getPlan(planId: string | null | undefined): PlanDefinition | null {
    if (!isPlanId(planId)) return null;
    return PLANS[planId];
}

/** Look a plan up by its Google Play product id. */
export function getPlanByProductId(productId: string | null | undefined): PlanDefinition | null {
    if (!productId) return null;
    return ALL_PLANS.find((plan) => plan.productId === productId) ?? null;
}

/** Plans that grant a given tier. */
export function getPlansForTier(tier: PlanTier): PlanDefinition[] {
    return ALL_PLANS.filter((plan) => plan.tier === tier);
}

/** Tier for a known plan, or null. */
export function getPlanTier(planId: string | null | undefined): PlanTier | null {
    return getPlan(planId)?.tier ?? null;
}

/** Human plan name for emails / admin lists. Unknown ids fall back to the id. */
export function planDisplayName(planId: string | null | undefined): string | null {
    return getPlan(planId)?.name ?? null;
}

/** Default plan for a tier when a legacy row has no plan id. */
export function defaultPlanForTier(tier: PlanTier): PlanId {
    return tier === 'vip' ? 'vip_monthly' : 'paid_monthly';
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Exactly `durationDays` after `from`. Day-count plans do not use setMonth. */
export function addPlanDuration(plan: PlanDefinition, from: Date = new Date()): Date {
    return new Date(from.getTime() + plan.durationDays * DAY_MS);
}

/** ISO expiry for a plan, or null when the plan id is unknown. */
export function planExpiryIso(planId: string | null | undefined, from: Date = new Date()): string | null {
    const plan = getPlan(planId);
    return plan ? addPlanDuration(plan, from).toISOString() : null;
}

const ONE_DAY_MS = DAY_MS;
const WEEK_TOLERANCE_MS = ONE_DAY_MS / 2;

/**
 * Map a legacy row (no stored plan id) to a fixed plan when it is
 * unambiguous:
 *   - paid is always the 30-day Paid Monthly plan;
 *   - vip is weekly only when the duration is ~7 days and monthly only when
 *     it is ~30 days. Anything else stays "legacy" (returns null).
 *
 * A stored, valid plan id always wins. A product id is authoritative when
 * present. Durations are accepted in days (preferred) or milliseconds.
 */
export function resolvePlanId(input: {
    planId?: string | null;
    productId?: string | null;
    tier?: PlanTier | null;
    durationDays?: number | null;
    durationMs?: number | null;
}): PlanId | null {
    if (isPlanId(input.planId)) return input.planId;

    const byProduct = getPlanByProductId(input.productId);
    if (byProduct) return byProduct.id;

    const tier = input.tier ?? null;
    if (tier === 'paid') return 'paid_monthly';

    if (tier === 'vip') {
        const durationMs =
            typeof input.durationMs === 'number'
                ? input.durationMs
                : typeof input.durationDays === 'number'
                    ? input.durationDays * ONE_DAY_MS
                    : null;
        if (durationMs === null) return null;
        if (Math.abs(durationMs - 7 * ONE_DAY_MS) <= WEEK_TOLERANCE_MS) return 'vip_weekly';
        if (Math.abs(durationMs - 30 * ONE_DAY_MS) <= WEEK_TOLERANCE_MS) return 'vip_monthly';
        return null;
    }

    return null;
}

/** Calendar-safe display of an ISO expiry (YYYY-MM-DD), or "unknown". */
export function formatPlanEndDate(iso: string | null | undefined): string {
    if (!iso) return 'unknown';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? 'unknown' : date.toISOString().slice(0, 10);
}
