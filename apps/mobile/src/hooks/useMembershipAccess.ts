import { useMembership, canViewTier, isLockedForTier } from '../context/MembershipContext';
import type { TierInput } from '../context/MembershipContext';

export interface MembershipAccess {
    paid: boolean;
    vip: boolean;
    loading: boolean;
    deviceId: string;
    status: 'loading' | 'active' | 'none' | 'error';
    source: 'server' | 'cached';
    plan: 'vip' | 'paid' | 'both' | 'none';
    expiresAt: string | null;
    /** Timestamp of the last successful server refresh (drives list refetches). */
    fetchedAt: number;
    refresh: () => Promise<void>;
    canView: (tier: TierInput) => boolean;
    isLockedFor: (tier: TierInput) => boolean;
}

/**
 * Compatibility wrapper over the single MembershipProvider.
 * All screens must read membership through this or useMembership().
 */
export function useMembershipAccess(): MembershipAccess {
    const membership = useMembership();
    return {
        paid: membership.paidActive,
        vip: membership.vipActive,
        loading: membership.status === 'loading',
        deviceId: membership.deviceId,
        status: membership.status,
        source: membership.source,
        plan: membership.plan,
        expiresAt: membership.expiresAt,
        fetchedAt: membership.fetchedAt,
        refresh: membership.refresh,
        canView: (tier: TierInput) => canViewTier(tier, membership),
        isLockedFor: (tier: TierInput) => isLockedForTier(tier, membership),
    };
}
