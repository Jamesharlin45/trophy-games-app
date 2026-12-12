import { describe, expect, it } from 'bun:test';
import {
    ALL_PLANS,
    PLAN_IDS,
    PLANS,
    getPlanByProductId,
    isPlanId,
    resolvePlanId,
    type PlanDefinition,
} from '@trophy-games/shared/plans';
import {
    planMatchesTier,
    resolveGrantPlan,
    resolveRequestPlan,
    resolveTokenPlan,
} from '../lib/plans';
import {
    approveMembershipRequest,
    createToken,
    getMembershipStatus,
    requestMembership,
    verifyToken,
} from '../lib/db/tokens';
import { enqueueTokenEmail } from '../lib/db/email-outbox';
import { createFakeDb, type FakeDb, type Row } from './helpers/fake-supabase';
import en from '../../mobile/src/locales/en';
import fr from '../../mobile/src/locales/fr';
import es from '../../mobile/src/locales/es';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date().toISOString();

function baseTables(overrides: Partial<Record<string, Row[]>> = {}): Record<string, Row[]> {
    return {
        membership_requests: [],
        access_tokens: [],
        users: [],
        purchases: [],
        email_outbox: [],
        admin_audit_log: [],
        ...overrides,
    };
}

function dbWith(overrides: Partial<Record<string, Row[]>> = {}): FakeDb {
    return createFakeDb(baseTables(overrides));
}

function seedUser(deviceId: string, username: string, overrides: Row = {}): Row {
    return {
        id: crypto.randomUUID(),
        convex_id: crypto.randomUUID(),
        convex_created_at: NOW,
        device_id: deviceId,
        username,
        created_at: NOW,
        last_active_at: NOW,
        is_blocked: false,
        failed_attempts: 0,
        last_failed_at: null,
        ...overrides,
    };
}

function seedRequest(input: {
    type: 'vip' | 'paid';
    planId: string | null;
    deviceId: string;
    username: string;
}): Row {
    return {
        id: crypto.randomUUID(),
        convex_id: crypto.randomUUID(),
        convex_created_at: NOW,
        device_id: input.deviceId,
        username: input.username,
        email: 'buyer@example.com',
        type: input.type,
        plan_id: input.planId,
        status: 'pending',
        requested_at: NOW,
        created_at: NOW,
        resolved_at: null,
        issued_token: null,
        revoked_at: null,
    };
}

function expiryDifferenceDays(createdAt: unknown, expiresAt: unknown): number {
    const start = new Date(String(createdAt)).getTime();
    const end = new Date(String(expiresAt)).getTime();
    return (end - start) / DAY_MS;
}

describe('shared plan definitions', () => {
    it('defines exactly the three fixed plans with their tier and duration', () => {
        expect([...PLAN_IDS]).toEqual(['paid_monthly', 'vip_weekly', 'vip_monthly']);
        expect(PLANS.paid_monthly).toMatchObject({ tier: 'paid', durationDays: 30 });
        expect(PLANS.vip_weekly).toMatchObject({ tier: 'vip', durationDays: 7 });
        expect(PLANS.vip_monthly).toMatchObject({ tier: 'vip', durationDays: 30 });
    });

    it('exposes every plan once and maps every product id back to its plan', () => {
        expect(ALL_PLANS).toHaveLength(3);
        for (const plan of ALL_PLANS) {
            expect(getPlanByProductId(plan.productId)?.id).toBe(plan.id);
        }
        expect(getPlanByProductId('com.khanblair.trophygames.paid.weekly')).toBeNull();
    });

    it('rejects unknown plan ids', () => {
        for (const value of ['paid_weekly', 'vip_daily', 'VIP_WEEKLY', '', 'paid_monthly ']) {
            expect(isPlanId(value)).toBe(false);
        }
        for (const plan of ALL_PLANS) {
            expect(isPlanId(plan.id)).toBe(true);
        }
    });

    it('only matches a plan with its own tier', () => {
        expect(planMatchesTier('paid_monthly', 'paid')).toBe(true);
        expect(planMatchesTier('vip_weekly', 'vip')).toBe(true);
        expect(planMatchesTier('vip_monthly', 'vip')).toBe(true);
        expect(planMatchesTier('vip_weekly', 'paid')).toBe(false);
        expect(planMatchesTier('paid_monthly', 'vip')).toBe(false);
        expect(planMatchesTier('paid_weekly', 'paid')).toBe(false);
    });
});

describe('legacy plan resolution', () => {
    it('maps paid and unambiguous VIP durations', () => {
        expect(resolvePlanId({ tier: 'paid' })).toBe('paid_monthly');
        expect(resolvePlanId({ tier: 'vip', durationDays: 7 })).toBe('vip_weekly');
        expect(resolvePlanId({ tier: 'vip', durationDays: 30 })).toBe('vip_monthly');
        expect(resolvePlanId({ tier: 'vip', durationMs: 30 * DAY_MS })).toBe('vip_monthly');
    });

    it('leaves ambiguous legacy VIP rows unlabelled', () => {
        expect(resolvePlanId({ tier: 'vip' })).toBeNull();
        expect(resolvePlanId({ tier: 'vip', durationDays: 14 })).toBeNull();
        expect(resolveRequestPlan({ type: 'vip', plan_id: null })).toBeNull();
    });

    it('always trusts a stored plan id over tier and duration', () => {
        expect(resolvePlanId({ planId: 'vip_weekly', tier: 'vip', durationDays: 30 })).toBe('vip_weekly');
        expect(resolveTokenPlan({ plan_id: 'vip_monthly', type: 'vip', duration_days: 7 })).toBe('vip_monthly');
    });

    it('maps legacy token rows from tier and duration', () => {
        expect(resolveTokenPlan({ type: 'paid' })).toBe('paid_monthly');
        expect(resolveTokenPlan({ type: 'vip', duration_days: 7 })).toBe('vip_weekly');
        expect(resolveTokenPlan({ type: 'vip', duration_days: 30 })).toBe('vip_monthly');
        expect(resolveTokenPlan({ type: 'vip', duration_days: 14 })).toBeNull();
        expect(resolveTokenPlan({
            type: 'vip',
            created_at: '2026-01-01T00:00:00.000Z',
            expires_at: '2026-01-08T00:00:00.000Z',
        })).toBe('vip_weekly');
    });

    it('resolves grants and rejects cross-tier overrides', () => {
        expect(resolveGrantPlan({ requestType: 'vip', requestPlanId: 'vip_weekly' }))
            .toEqual({ planId: 'vip_weekly', overridden: false });
        expect(resolveGrantPlan({ requestType: 'vip', requestPlanId: 'vip_weekly', overridePlanId: 'vip_monthly' }))
            .toEqual({ planId: 'vip_monthly', overridden: true });
        expect(resolveGrantPlan({ requestType: 'paid', requestPlanId: null }))
            .toEqual({ planId: 'paid_monthly', overridden: false });
        expect(resolveGrantPlan({ requestType: 'vip', requestPlanId: null }))
            .toEqual({ planId: 'vip_monthly', overridden: false });
        expect(() => resolveGrantPlan({ requestType: 'paid', requestPlanId: 'paid_monthly', overridePlanId: 'vip_monthly' }))
            .toThrow('does not match');
        expect(() => resolveGrantPlan({ requestType: 'vip', requestPlanId: 'vip_weekly', overridePlanId: 'paid_weekly' }))
            .toThrow('Unknown plan');
    });
});

describe('request validation (server rejects every invalid combination)', () => {
    const plans: Array<{ type: 'vip' | 'paid'; planId: string; expected: boolean }> = [
        { type: 'paid', planId: 'paid_monthly', expected: true },
        { type: 'vip', planId: 'vip_weekly', expected: true },
        { type: 'vip', planId: 'vip_monthly', expected: true },
        { type: 'paid', planId: 'vip_weekly', expected: false },
        { type: 'paid', planId: 'vip_monthly', expected: false },
        { type: 'vip', planId: 'paid_monthly', expected: false },
        { type: 'vip', planId: 'paid_weekly', expected: false },
        { type: 'paid', planId: 'paid_weekly', expected: false },
    ];

    for (const combination of plans) {
        it(`${combination.type} + ${combination.planId} => ${combination.expected ? 'accepted' : 'rejected'}`, async () => {
            const db = dbWith();
            const result = await requestMembership(db.client, {
                deviceId: crypto.randomUUID(),
                username: 'buyer',
                type: combination.type,
                email: 'buyer@example.com',
                planId: combination.planId,
            });
            if (combination.expected) {
                expect(result.success).toBe(true);
                const row = db.rows('membership_requests')[0] ?? {};
                expect(row.plan_id).toBe(combination.planId);
            } else {
                expect(result.success).toBe(false);
                expect(db.rows('membership_requests')).toHaveLength(0);
            }
        });
    }

    it('rejects invalid plan ids when creating a token directly', async () => {
        const db = dbWith();
        const deviceId = crypto.randomUUID();
        await expect(createToken(db.client, {
            token: 'PAD-AAAA-BBBB-CCCC-DDDD',
            deviceId,
            type: 'paid',
            planId: 'vip_weekly',
        })).rejects.toThrow('does not match');
        await expect(createToken(db.client, {
            token: 'PAD-AAAA-BBBB-CCCC-DDDD',
            deviceId,
            type: 'paid',
            planId: 'paid_weekly',
        })).rejects.toThrow('Unknown plan');
        expect(db.rows('access_tokens')).toHaveLength(0);
    });

    it('is idempotent per device+plan and lets weekly and monthly requests coexist', async () => {
        const db = dbWith();
        const deviceId = crypto.randomUUID();

        const weekly = await requestMembership(db.client, {
            deviceId,
            username: 'weekly-buyer',
            type: 'vip',
            email: 'buyer@example.com',
            planId: 'vip_weekly',
        });
        const weeklyAgain = await requestMembership(db.client, {
            deviceId,
            username: 'weekly-buyer',
            type: 'vip',
            email: 'buyer@example.com',
            planId: 'vip_weekly',
        });
        expect(weekly.success).toBe(true);
        expect(weeklyAgain).toEqual({
            success: true,
            requestId: weekly.success ? weekly.requestId : '',
            alreadyPending: true,
        });
        expect(db.rows('membership_requests')).toHaveLength(1);

        // A different plan is a different request, not a duplicate.
        const monthly = await requestMembership(db.client, {
            deviceId,
            username: 'weekly-buyer',
            type: 'vip',
            email: 'buyer@example.com',
            planId: 'vip_monthly',
        });
        expect(monthly.success).toBe(true);
        expect(db.rows('membership_requests')).toHaveLength(2);
        expect(db.rows('membership_requests').map((row) => row.plan_id).sort())
            .toEqual(['vip_monthly', 'vip_weekly']);
    });
});

describe('request -> approve -> email -> redeem for each plan', () => {
    for (const plan of ALL_PLANS as readonly PlanDefinition[]) {
        it(`${plan.id} grants ${plan.tier} for exactly ${plan.durationDays} days`, async () => {
            const deviceId = crypto.randomUUID();
            const username = `buyer-${plan.id}`;
            const db = dbWith();

            const requested = await requestMembership(db.client, {
                deviceId,
                username,
                type: plan.tier,
                email: 'buyer@example.com',
                planId: plan.id,
            });
            expect(requested.success).toBe(true);
            if (!requested.success) throw new Error('request failed');
            const requestRow = db.rows('membership_requests').find((row) => row.id === requested.requestId);
            expect(requestRow?.plan_id).toBe(plan.id);

            const token = `VIP-${plan.id.toUpperCase().replace(/_/g, '-')}`;
            const approved = await approveMembershipRequest(db.client, {
                requestId: requested.requestId,
                token,
            });
            expect(approved.success).toBe(true);
            expect(approved.planId).toBe(plan.id);
            expect(approved.type).toBe(plan.tier);

            const tokenRow = db.rows('access_tokens')[0] ?? {};
            expect(tokenRow.plan_id).toBe(plan.id);
            expect(tokenRow.type).toBe(plan.tier);
            expect(tokenRow.duration_days).toBe(plan.durationDays);
            expect(tokenRow.requested_plan_id).toBe(plan.id);
            expect(tokenRow.granted_by).toBe('admin');
            expect(expiryDifferenceDays(tokenRow.created_at, tokenRow.expires_at)).toBeCloseTo(plan.durationDays, 3);

            const queued = await enqueueTokenEmail(db.client, {
                token,
                toEmail: 'buyer@example.com',
                tier: plan.tier,
                planId: plan.id,
                expiresAt: String(tokenRow.expires_at),
                requestId: requested.requestId,
            });
            expect(queued.success).toBe(true);
            const email = db.rows('email_outbox')[0] ?? {};
            const endDate = new Date(String(tokenRow.expires_at)).toISOString().slice(0, 10);
            expect(String(email.subject)).toContain(plan.name);
            expect(String(email.body_text)).toContain(`Plan: ${plan.name}`);
            expect(String(email.body_text)).toContain(`Expires: ${endDate}`);

            const verified = await verifyToken(db.client, { token, deviceId, username });
            expect(verified.valid).toBe(true);
            if (!verified.valid) throw new Error('token rejected');
            expect(verified.type).toBe(plan.tier);

            const active = await getMembershipStatus(db.client, { deviceId, username, type: plan.tier });
            expect(active.status).toBe('active');
            if (active.status !== 'active') throw new Error('not active');
            expect(active.planId).toBe(plan.id);
            expect(active.expiresAt).toBe(tokenRow.expires_at);
            expect(active.durationDays).toBe(plan.durationDays);

            const opposite = plan.tier === 'vip' ? 'paid' : 'vip';
            const otherTier = await getMembershipStatus(db.client, { deviceId, username, type: opposite });
            expect(otherTier.status).toBe('none');
        });
    }

    it('keeps the requested plan and the override when an admin changes it', async () => {
        const deviceId = crypto.randomUUID();
        const db = dbWith({
            membership_requests: [seedRequest({
                type: 'vip',
                planId: 'vip_weekly',
                deviceId,
                username: 'override-buyer',
            })],
        });
        const requestId = String(db.rows('membership_requests')[0]?.id);
        const approved = await approveMembershipRequest(db.client, {
            requestId,
            token: 'VIP-OVERRIDE-0000',
            planId: 'vip_monthly',
        });
        expect(approved.success).toBe(true);
        expect(approved.planId).toBe('vip_monthly');
        const token = db.rows('access_tokens')[0] ?? {};
        expect(token.plan_id).toBe('vip_monthly');
        expect(token.requested_plan_id).toBe('vip_weekly');
        expect(token.duration_days).toBe(30);
        expect(db.rows('membership_requests')[0]?.plan_id).toBe('vip_monthly');
    });

    it('approves a legacy paid request with the fixed monthly plan', async () => {
        const deviceId = crypto.randomUUID();
        const db = dbWith({
            membership_requests: [seedRequest({
                type: 'paid',
                planId: null,
                deviceId,
                username: 'legacy-paid',
            })],
        });
        expect(resolveRequestPlan(db.rows('membership_requests')[0] ?? {})).toBe('paid_monthly');
        const approved = await approveMembershipRequest(db.client, {
            requestId: String(db.rows('membership_requests')[0]?.id),
            token: 'PAD-LEGACY-0000',
        });
        expect(approved.planId).toBe('paid_monthly');
        expect(db.rows('access_tokens')[0]?.plan_id).toBe('paid_monthly');
    });

    it('approves a legacy plan-less VIP request with a fixed fallback and labels the request legacy until then', async () => {
        const deviceId = crypto.randomUUID();
        const db = dbWith({
            membership_requests: [seedRequest({
                type: 'vip',
                planId: null,
                deviceId,
                username: 'legacy-vip',
            })],
        });
        expect(resolveRequestPlan(db.rows('membership_requests')[0] ?? {})).toBeNull();
        const approved = await approveMembershipRequest(db.client, {
            requestId: String(db.rows('membership_requests')[0]?.id),
            token: 'VIP-LEGACY-0000',
        });
        expect(approved.planId).toBe('vip_monthly');
        const token = db.rows('access_tokens')[0] ?? {};
        expect(token.plan_id).toBe('vip_monthly');
        expect(token.requested_plan_id).toBeNull();
    });
});

describe('logout then login with the same username on the same device', () => {
    it('restores the session and keeps the paid/VIP entitlement', async () => {
        const deviceId = crypto.randomUUID();
        const username = 'returning-user';
        const user = seedUser(deviceId, username);
        const db = dbWith({
            users: [user],
            access_tokens: [{
                id: crypto.randomUUID(),
                token: 'VIP-RESTORE-0000',
                device_id: deviceId,
                username,
                type: 'vip',
                is_active: true,
                is_claimed: true,
                claimed_at: NOW,
                expires_at: new Date(Date.now() + 5 * DAY_MS).toISOString(),
                revoked_at: null,
                created_at: NOW,
                plan_id: 'vip_weekly',
                duration_days: 7,
            }],
        });

        const { checkUsername, registerUser } = await import('../lib/db/users');
        const available = await checkUsername(db.client, username, deviceId);
        expect(available).toEqual({ available: true, ownedByDevice: true });

        const before = await getMembershipStatus(db.client, { deviceId, username, type: 'vip' });
        expect(before.status).toBe('active');

        const login = await registerUser(db.client, username, deviceId);
        expect(login.success).toBe(true);
        expect(db.rows('users')).toHaveLength(1);
        expect(db.rows('users')[0]?.device_id).toBe(deviceId);

        const after = await getMembershipStatus(db.client, { deviceId, username, type: 'vip' });
        expect(after.status).toBe('active');
        if (before.status === 'active' && after.status === 'active') {
            expect(after.expiresAt).toBe(before.expiresAt);
            expect(after.planId).toBe('vip_weekly');
        }
    });

    it('refuses to let another device take the username over', async () => {
        const ownerDevice = crypto.randomUUID();
        const otherDevice = crypto.randomUUID();
        const username = 'owned-name';
        const db = dbWith({ users: [seedUser(ownerDevice, username)] });
        const { checkUsername, registerUser } = await import('../lib/db/users');

        expect(await checkUsername(db.client, username, otherDevice)).toEqual({ available: false });
        const result = await registerUser(db.client, username, otherDevice);
        expect(result.success).toBe(false);
        expect(result.reason).toContain('another device');
        expect(db.rows('users')[0]?.device_id).toBe(ownerDevice);
    });

    it('refuses to rename a device that is already linked to a username', async () => {
        const deviceId = crypto.randomUUID();
        const db = dbWith({ users: [seedUser(deviceId, 'original-name')] });
        const { registerUser } = await import('../lib/db/users');

        const result = await registerUser(db.client, 'different-name', deviceId);
        expect(result.success).toBe(false);
        expect(result.reason).toContain('different username');
        expect(db.rows('users')[0]?.username).toBe('original-name');
    });

    it('keeps the legacy -> UUID migration working without a takeover', async () => {
        const legacyDevice = 'com.khanblair.trophygames_1.0.0';
        const newDevice = crypto.randomUUID();
        const db = dbWith({ users: [seedUser(legacyDevice, 'migrating-name')] });
        const { registerUser } = await import('../lib/db/users');

        const result = await registerUser(db.client, 'migrating-name', newDevice);
        expect(result.success).toBe(true);
        expect(db.rows('users')[0]?.device_id).toBe(newDevice);
    });
});

function valueAt(source: Record<string, unknown>, path: string): unknown {
    return path.split('.').reduce<unknown>((value, key) => {
        if (value === null || typeof value !== 'object') return undefined;
        return (value as Record<string, unknown>)[key];
    }, source);
}

function keyPaths(source: Record<string, unknown>, prefix = ''): string[] {
    return Object.entries(source).flatMap(([key, value]) => {
        const path = prefix ? `${prefix}.${key}` : key;
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
            return keyPaths(value as Record<string, unknown>, path);
        }
        return [path];
    });
}

describe('en/fr/es plan and onboarding keys', () => {
    const locales: Array<[string, Record<string, unknown>]> = [
        ['en', en as Record<string, unknown>],
        ['fr', fr as Record<string, unknown>],
        ['es', es as Record<string, unknown>],
    ];
    const requiredKeys = [
        'onboarding.errorTakenOtherDevice',
        'onboarding.errorDifferentUsername',
        'market.planActiveUntil',
        'market.vipWeeklyTitle',
        'market.vipMonthlyTitle',
        'market.paidMonthlyTitle',
    ];

    for (const [name, locale] of locales) {
        it(`${name} defines every plan and login message`, () => {
            for (const key of requiredKeys) {
                const value = valueAt(locale, key);
                expect(typeof value).toBe('string');
                expect(String(value).length).toBeGreaterThan(0);
            }
            expect(String(valueAt(locale, 'market.planActiveUntil'))).toContain('{{plan}}');
            expect(String(valueAt(locale, 'market.planActiveUntil'))).toContain('{{date}}');
        });
    }

    it('keeps the en/fr/es key sets identical', () => {
        const enKeys = keyPaths(en as Record<string, unknown>).sort();
        expect(keyPaths(fr as Record<string, unknown>).sort()).toEqual(enKeys);
        expect(keyPaths(es as Record<string, unknown>).sort()).toEqual(enKeys);
    });

    it('uses a different weekly/monthly wording in each locale', () => {
        const weekly = locales.map(([, locale]) => valueAt(locale, 'market.vipWeeklyTitle'));
        const monthly = locales.map(([, locale]) => valueAt(locale, 'market.vipMonthlyTitle'));
        expect(new Set(weekly).size).toBe(3);
        expect(new Set(monthly).size).toBe(3);
    });
});
