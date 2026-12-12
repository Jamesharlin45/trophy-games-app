/**
 * Google Play Billing subscription product IDs and configuration.
 *
 * These product IDs must match EXACTLY what you create in Google Play Console:
 *   Play Console → Monetize → Products → Subscriptions
 *
 * The plan data itself lives in `./plans` so the Store, admin, server and
 * billing code can never drift apart. This module is the billing-shaped view
 * of those same plans.
 */

import { PLANS, type PlanId } from './plans';

function productFor(planId: PlanId) {
    const plan = PLANS[planId];
    return {
        productId: plan.productId,
        tier: plan.tier,
        label: plan.label,
        duration: plan.durationLabel,
        priceLocalized: plan.priceLocalized,
    } as const;
}

export const SUBSCRIPTION_PRODUCTS = {
    /** VIP Weekly — 7 days auto-renewing */
    VIP_WEEKLY: productFor('vip_weekly'),
    /** VIP Monthly — 30 days auto-renewing */
    VIP_MONTHLY: productFor('vip_monthly'),
    /** Paid Tips Monthly — 30 days auto-renewing */
    PAID_MONTHLY: productFor('paid_monthly'),
} as const;

export type SubscriptionProductId =
    (typeof SUBSCRIPTION_PRODUCTS)[keyof typeof SUBSCRIPTION_PRODUCTS]['productId'];

/** Tier the product maps to (used to create the correct access token type) */
export type SubscriptionTier = 'vip' | 'paid';

/** Quick lookup: productId → tier */
export function getTierForProduct(productId: string): SubscriptionTier | null {
    for (const product of Object.values(SUBSCRIPTION_PRODUCTS)) {
        if (product.productId === productId) return product.tier;
    }
    return null;
}

/** All product IDs as a flat array (used by IAP initialization) */
export const ALL_PRODUCT_IDS: string[] = Object.values(SUBSCRIPTION_PRODUCTS).map(
    (p) => p.productId,
);
