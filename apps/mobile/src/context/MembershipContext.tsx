import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { AppStateStatus } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { PlanId } from '@trophy-games/shared/plans';
import { getPlan, getPlanByProductId } from '@trophy-games/shared/plans';
import { api } from '../api/client';
import { getDeviceId } from '../utils/deviceId';
import { useUser } from './UserContext';

export type MembershipStatus = 'loading' | 'active' | 'none' | 'error';
export type MembershipSource = 'server' | 'cached';

export type AccessTier = 'free' | 'paid' | 'vip' | 'unassigned';
/** Defensive input: real payloads may use "Premium"/"PAID"/mixed case. */
export type TierInput = AccessTier | 'premium' | string | null | undefined;

export type TierServerStatus = 'active' | 'none' | 'pending' | 'approved' | 'rejected';

export interface MembershipSnapshot {
    vipActive: boolean;
    paidActive: boolean;
    vipStatus: TierServerStatus;
    paidStatus: TierServerStatus;
    /** Exact plan currently granting each tier (null on legacy rows). */
    vipPlanId: PlanId | null;
    paidPlanId: PlanId | null;
    /** Exact end of each tier's grant. */
    vipExpiresAt: string | null;
    paidExpiresAt: string | null;
    expiresAt: string | null;
    fetchedAt: number;
}

export interface MembershipState extends MembershipSnapshot {
    status: MembershipStatus;
    /** 'vip' | 'paid' | 'both' | 'none' */
    plan: 'vip' | 'paid' | 'both' | 'none';
    source: MembershipSource;
    deviceId: string;
    refresh: () => Promise<void>;
}

const CACHE_KEY = '@trophy_games_membership_cache_v1';

const defaultSnapshot: MembershipSnapshot = {
    vipActive: false,
    paidActive: false,
    vipStatus: 'none',
    paidStatus: 'none',
    vipPlanId: null,
    paidPlanId: null,
    vipExpiresAt: null,
    paidExpiresAt: null,
    expiresAt: null,
    fetchedAt: 0,
};

function asPlanId(value: unknown): PlanId | null {
    return typeof value === 'string' && getPlan(value) ? (value as PlanId) : null;
}

function planFor(vipActive: boolean, paidActive: boolean): 'vip' | 'paid' | 'both' | 'none' {
    if (vipActive && paidActive) return 'both';
    if (vipActive) return 'vip';
    if (paidActive) return 'paid';
    return 'none';
}

export function normalizeTier(tier: TierInput): 'free' | 'paid' | 'vip' | 'unassigned' {
    if (typeof tier !== 'string') return 'free';
    const t = tier.trim().toLowerCase();
    if (t === 'vip') return 'vip';
    if (t === 'paid' || t === 'premium') return 'paid';
    if (t === 'unassigned') return 'unassigned';
    return 'free';
}

/**
 * Business rule (kept): access is per tier.
 * - free/unassigned: always viewable
 * - paid/premium: requires paidActive
 * - vip: requires vipActive
 * VIP does NOT unlock paid; paid does NOT unlock VIP.
 */
export function canViewTier(tier: TierInput, membership: Pick<MembershipState, 'vipActive' | 'paidActive'>): boolean {
    const normalized = normalizeTier(tier);
    if (normalized === 'free' || normalized === 'unassigned') return true;
    if (normalized === 'vip') return membership.vipActive;
    if (normalized === 'paid') return membership.paidActive;
    return true;
}

export function isLockedForTier(
    tier: TierInput,
    membership: Pick<MembershipState, 'vipActive' | 'paidActive' | 'status'>,
): boolean {
    const normalized = normalizeTier(tier);
    if (normalized === 'free' || normalized === 'unassigned') return false;
    // Never lock while loading — UI must show a skeleton.
    if (membership.status === 'loading') return false;
    return !canViewTier(tier, membership);
}

const MembershipContext = createContext<MembershipState | null>(null);

async function loadCache(): Promise<MembershipSnapshot | null> {
    try {
        const raw = await AsyncStorage.getItem(CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<MembershipSnapshot>;
        if (typeof parsed.vipActive !== 'boolean' || typeof parsed.paidActive !== 'boolean') return null;
        const vipStatus = typeof parsed.vipStatus === 'string' ? parsed.vipStatus as TierServerStatus : (parsed.vipActive ? 'active' : 'none');
        const paidStatus = typeof parsed.paidStatus === 'string' ? parsed.paidStatus as TierServerStatus : (parsed.paidActive ? 'active' : 'none');
        return {
            vipActive: parsed.vipActive,
            paidActive: parsed.paidActive,
            vipStatus,
            paidStatus,
            vipPlanId: asPlanId((parsed as Partial<MembershipSnapshot>).vipPlanId),
            paidPlanId: asPlanId((parsed as Partial<MembershipSnapshot>).paidPlanId),
            vipExpiresAt: typeof parsed.vipExpiresAt === 'string' ? parsed.vipExpiresAt : null,
            paidExpiresAt: typeof parsed.paidExpiresAt === 'string' ? parsed.paidExpiresAt : null,
            expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : null,
            fetchedAt: typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : 0,
        };
    } catch {
        return null;
    }
}

async function saveCache(snapshot: MembershipSnapshot): Promise<void> {
    try {
        await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(snapshot));
    } catch {
        // Cache is best-effort.
    }
}

function statusFromSnapshot(snapshot: MembershipSnapshot): MembershipStatus {
    return snapshot.vipActive || snapshot.paidActive ? 'active' : 'none';
}

export function MembershipProvider({ children }: { children: React.ReactNode }) {
    const { username } = useUser();
    const [deviceId, setDeviceId] = useState('');
    const [snapshot, setSnapshot] = useState<MembershipSnapshot>(defaultSnapshot);
    const [status, setStatus] = useState<MembershipStatus>('loading');
    const [source, setSource] = useState<MembershipSource>('server');
    const requestIdRef = useRef(0);
    const mountedRef = useRef(true);
    const hasResolvedRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    // Resolve device id once. This is the same id used by claim/verify/purchase.
    useEffect(() => {
        let cancelled = false;
        const timer = setTimeout(() => {
            if (!cancelled && !hasResolvedRef.current) {
                setStatus((current) => (current === 'loading' ? 'error' : current));
            }
        }, 8000);
        void getDeviceId().then((id) => {
            if (!cancelled) setDeviceId(id);
        }).catch(() => {
            if (!cancelled) {
                setStatus((current) => (hasResolvedRef.current ? current : 'error'));
            }
        });
        return () => { cancelled = true; clearTimeout(timer); };
    }, []);

    const refresh = useCallback(async () => {
        if (!deviceId) return;
        const requestId = ++requestIdRef.current;
        if (!hasResolvedRef.current) setStatus('loading');

        const withTimeout = async <T,>(promise: Promise<T>, ms: number): Promise<T> => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                return await Promise.race([
                    promise,
                    new Promise<never>((_resolve, reject) => {
                        timer = setTimeout(() => reject(new Error('Membership request timed out')), ms);
                    }),
                ]);
            } finally {
                if (timer !== undefined) clearTimeout(timer);
            }
        };

        try {
            const [vip, paid, activeSub] = await withTimeout(Promise.all([
                api.tokens.getMembershipStatus(deviceId, 'vip', username || undefined),
                api.tokens.getMembershipStatus(deviceId, 'paid', username || undefined),
                api.purchases.getActiveSubscription(deviceId).catch(() => null),
            ]), 8000);
            if (!mountedRef.current || requestId !== requestIdRef.current) return;

            const vipActive = vip?.status === 'active' || activeSub?.tier === 'vip';
            const paidActive = paid?.status === 'active' || activeSub?.tier === 'paid';
            const vipStatus = (vip?.status ?? 'none') as TierServerStatus;
            const paidStatus = (paid?.status ?? 'none') as TierServerStatus;

            const vipPlanId: PlanId | null =
                (vip?.status === 'active' ? vip.planId ?? null : null) ??
                (activeSub?.tier === 'vip'
                    ? getPlanByProductId(activeSub.productId)?.id ?? null
                    : null);
            const paidPlanId: PlanId | null =
                (paid?.status === 'active' ? paid.planId ?? null : null) ??
                (activeSub?.tier === 'paid'
                    ? getPlanByProductId(activeSub.productId)?.id ?? null
                    : null);
            const vipExpiresAt =
                (vip?.status === 'active' ? vip.expiresAt ?? null : null) ??
                (activeSub?.tier === 'vip' ? activeSub.expiresAt ?? null : null);
            const paidExpiresAt =
                (paid?.status === 'active' ? paid.expiresAt ?? null : null) ??
                (activeSub?.tier === 'paid' ? activeSub.expiresAt ?? null : null);

            const next: MembershipSnapshot = {
                vipActive,
                paidActive,
                vipStatus: vipActive ? 'active' : vipStatus,
                paidStatus: paidActive ? 'active' : paidStatus,
                vipPlanId,
                paidPlanId,
                vipExpiresAt,
                paidExpiresAt,
                expiresAt: vipExpiresAt ?? paidExpiresAt,
                fetchedAt: Date.now(),
            };
            hasResolvedRef.current = true;
            setSnapshot(next);
            setSource('server');
            setStatus(statusFromSnapshot(next));
            void saveCache(next);
        } catch {
            if (!mountedRef.current || requestId !== requestIdRef.current) return;
            // Offline/error: use cached answer only, marked as cached.
            const cached = await loadCache();
            if (cached) {
                hasResolvedRef.current = true;
                setSnapshot(cached);
                setSource('cached');
                setStatus(statusFromSnapshot(cached));
                return;
            }
            if (!hasResolvedRef.current) {
                setStatus('error');
                setSource('server');
            }
        }
    }, [deviceId, username]);

    // Initial load and identity changes.
    useEffect(() => {
        if (!deviceId) return;
        void refresh();
    }, [deviceId, username, refresh]);

    // Refresh on app foreground.
    useEffect(() => {
        const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
            if (state === 'active') void refresh();
        });
        return () => sub.remove();
    }, [refresh]);

    const value = useMemo<MembershipState>(() => ({
        ...snapshot,
        status,
        plan: planFor(snapshot.vipActive, snapshot.paidActive),
        source,
        deviceId,
        refresh,
    }), [snapshot, status, source, deviceId, refresh]);

    return <MembershipContext.Provider value={value}>{children}</MembershipContext.Provider>;
}

export function useMembership(): MembershipState {
    const ctx = useContext(MembershipContext);
    if (!ctx) {
        throw new Error('useMembership must be used within MembershipProvider');
    }
    return ctx;
}

export function useCanView() {
    const membership = useMembership();
    return {
        ...membership,
        canView: (tier: TierInput) => canViewTier(tier, membership),
        isLockedFor: (tier: TierInput) => isLockedForTier(tier, membership),
    };
}
