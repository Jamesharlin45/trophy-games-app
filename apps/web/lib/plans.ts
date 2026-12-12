/**
 * Server-side helpers for the shared plan table.
 *
 * Everything the web app needs to turn a request / token row (including
 * legacy rows written before plans existed) into a concrete fixed plan lives
 * here. The definitions themselves are in `@trophy-games/shared/plans`.
 */

import {
    PLANS,
    defaultPlanForTier,
    getPlan,
    getPlanTier,
    isPlanId,
    planExpiryIso,
    resolvePlanId,
    type PlanId,
    type PlanTier,
} from '@trophy-games/shared/plans';

export {
    ALL_PLANS,
    PLAN_IDS,
    PLANS,
    addPlanDuration,
    defaultPlanForTier,
    formatPlanEndDate,
    getPlan,
    getPlanByProductId,
    getPlanTier,
    getPlansForTier,
    isPlanId,
    planDisplayName,
    planExpiryIso,
    resolvePlanId,
} from '@trophy-games/shared/plans';
export type { PlanDefinition, PlanId, PlanTier } from '@trophy-games/shared/plans';

export interface PlanRowLike {
    plan_id?: string | null;
    type?: string | null;
    duration_days?: number | null;
    product_id?: string | null;
    created_at?: string | null;
    expires_at?: string | null;
}

function isTier(value: string | null | undefined): value is PlanTier {
    return value === 'vip' || value === 'paid';
}

function durationMsBetween(row: PlanRowLike): number | null {
    if (!row.created_at || !row.expires_at) return null;
    const start = new Date(row.created_at).getTime();
    const end = new Date(row.expires_at).getTime();
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return null;
    return end - start;
}

/**
 * Effective plan for an access token. A stored plan id always wins; otherwise
 * we map the legacy tier (+ duration when available) — paid is unambiguous,
 * VIP only when it is ~7d or ~30d.
 */
export function resolveTokenPlan(row: PlanRowLike): PlanId | null {
    return resolvePlanId({
        planId: row.plan_id,
        productId: row.product_id,
        tier: isTier(row.type) ? row.type : null,
        durationDays: typeof row.duration_days === 'number' ? row.duration_days : null,
        durationMs: durationMsBetween(row),
    });
}

/**
 * Effective plan for a membership request. Requests carry no duration, so a
 * legacy VIP request is ambiguous and stays "legacy" until an admin picks.
 */
export function resolveRequestPlan(row: PlanRowLike): PlanId | null {
    return resolvePlanId({
        planId: row.plan_id,
        tier: isTier(row.type) ? row.type : null,
    });
}

/** True when a plan exists and its tier matches the requested access type. */
export function planMatchesTier(planId: string | null | undefined, tier: PlanTier): boolean {
    return isPlanId(planId) && PLANS[planId].tier === tier;
}

/** Human-readable plan name; null when the row is genuinely legacy. */
export function planNameOrLegacy(planId: string | null | undefined): string | null {
    return isPlanId(planId) ? PLANS[planId].name : null;
}

/**
 * The plan an approval will grant.
 *
 * - An explicit admin override wins, but it must be a real plan of the same
 *   tier as the request (otherwise it would silently change access).
 * - Otherwise use the plan stored on the request.
 * - Legacy rows (no plan_id) fall back to the tier default so the grant is
 *   still a real, fixed plan with a deterministic expiry.
 */
export function resolveGrantPlan(input: {
    requestType: PlanTier;
    requestPlanId?: string | null;
    overridePlanId?: string | null;
}): { planId: PlanId; overridden: boolean } {
    if (input.overridePlanId !== undefined && input.overridePlanId !== null && input.overridePlanId !== '') {
        if (!isPlanId(input.overridePlanId)) {
            throw new Error('Unknown plan');
        }
        if (PLANS[input.overridePlanId].tier !== input.requestType) {
            throw new Error('Plan does not match the request tier');
        }
        return {
            planId: input.overridePlanId,
            overridden: input.overridePlanId !== (input.requestPlanId ?? null),
        };
    }

    const stored = isPlanId(input.requestPlanId) ? input.requestPlanId : null;
    const planId = stored ?? defaultPlanForTier(input.requestType);
    return { planId, overridden: false };
}

/** Expiry for a grant, computed from the plan. */
export function expiryForPlan(planId: PlanId, from: Date = new Date()): string {
    const expiry = planExpiryIso(planId, from);
    if (!expiry) throw new Error('Unknown plan');
    return expiry;
}

/** Token insert columns that describe the grant. */
export function tokenPlanColumns(input: {
    planId: PlanId;
    requestedPlanId?: string | null;
    grantedBy: string;
}): {
    plan_id: PlanId;
    tier: PlanTier;
    duration_days: number;
    requested_plan_id: PlanId | null;
    granted_by: string;
} {
    const plan = getPlan(input.planId);
    if (!plan) throw new Error('Unknown plan');
    const requested =
        isPlanId(input.requestedPlanId) ? input.requestedPlanId : null;
    return {
        plan_id: plan.id,
        tier: plan.tier,
        duration_days: plan.durationDays,
        requested_plan_id: requested,
        granted_by: input.grantedBy,
    };
}

/** Tier that a request row specifies, if it is a real tier. */
export function requestTier(type: string | null | undefined): PlanTier | null {
    return isTier(type) ? type : null;
}

/** Tier for a plan id (null for unknown). */
export function tierForPlan(planId: string | null | undefined): PlanTier | null {
    return getPlanTier(planId);
}
