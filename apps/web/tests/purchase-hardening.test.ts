import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import { recordPurchase } from '../lib/db/purchases';
import { setPurchaseEmail } from '../lib/db/email-outbox';

/**
 * Hardening tests for purchase → token creation. The Google Play verifier is
 * exercised by google-play.test.ts; here we drive recordPurchase through its
 * fail-closed branches and the explicit development escape hatch, plus the
 * verified/duplicate/revoked paths, using the in-memory Supabase stand-in.
 */

const PRODUCT = 'com.khanblair.trophygames.vip.monthly';
const DEVICE = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE = '22222222-2222-4222-8222-222222222222';
const LEGACY_DEVICE = 'com.khanblair.trophygames_1.0.0';
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();

const previous: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
    if (!(key in previous)) previous[key] = process.env[key];
    process.env[key] = value;
}

function disableVerificationEnv(): void {
    delete process.env.ALLOW_UNVERIFIED_PURCHASES;
    delete process.env.GOOGLE_PLAY_PACKAGE_NAME;
    delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
}

function emptyDb() {
    return createFakeDb({ purchases: [], access_tokens: [], admin_audit_log: [] });
}

function purchaseRow(overrides: Record<string, unknown> = {}) {
    return {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        device_id: OTHER_DEVICE,
        product_id: PRODUCT,
        tier: 'vip',
        purchase_token: 'shared-play-token-123456',
        transaction_id: null,
        status: 'verified',
        receipt_data: null,
        verified_at: new Date().toISOString(),
        expires_at: FUTURE,
        created_at: new Date().toISOString(),
        updated_at: null,
        ...overrides,
    };
}

beforeAll(() => {
    disableVerificationEnv();
});

afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

describe('recordPurchase rejects client-asserted identities', () => {
    it('rejects the shared legacy device id without writing anything', async () => {
        disableVerificationEnv();
        const db = emptyDb();
        const result = await recordPurchase(db.client, {
            deviceId: LEGACY_DEVICE,
            productId: PRODUCT,
            purchaseToken: 'legacy-play-token-123456',
        });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.reason).toBe('Invalid device id');
        expect(db.rows('purchases')).toHaveLength(0);
        expect(db.rows('access_tokens')).toHaveLength(0);
    });

    it('rejects any non-UUID device id', async () => {
        disableVerificationEnv();
        const db = emptyDb();
        const result = await recordPurchase(db.client, {
            deviceId: 'not-a-uuid',
            productId: PRODUCT,
            purchaseToken: 'some-play-token-123456',
        });
        expect(result.success).toBe(false);
        expect(db.rows('access_tokens')).toHaveLength(0);
    });
});

describe('recordPurchase fails closed on unverified purchases', () => {
    it('refuses to issue a token when Google Play verification is not configured', async () => {
        disableVerificationEnv();
        const db = emptyDb();
        const result = await recordPurchase(db.client, {
            deviceId: DEVICE,
            productId: PRODUCT,
            purchaseToken: 'forged-play-token-123456',
        });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.reason).toContain('not configured');
        expect(db.rows('purchases')).toHaveLength(0);
        expect(db.rows('access_tokens')).toHaveLength(0);
        const audit = db.rows('admin_audit_log');
        expect(audit).toHaveLength(1);
        expect(audit[0]?.action).toBe('purchase.unverified_rejected');
    });
});

describe('recordPurchase positive and replay paths', () => {
    it('creates a purchase and a claimed token with provenance when verification succeeds', async () => {
        setEnv('ALLOW_UNVERIFIED_PURCHASES', 'true');
        const db = emptyDb();
        try {
            const result = await recordPurchase(db.client, {
                deviceId: DEVICE,
                productId: PRODUCT,
                purchaseToken: 'verified-play-token-123456',
                creatorIpHash: 'hashed-ip',
            });
            expect(result.success).toBe(true);
            if (result.success && !result.alreadyRecorded) {
                expect(result.tier).toBe('vip');
                expect(result.token.startsWith('VIP-')).toBe(true);
            }
            const purchases = db.rows('purchases');
            expect(purchases).toHaveLength(1);
            expect(purchases[0]?.status).toBe('verified');
            expect(purchases[0]?.created_via).toBe('google_play');
            expect(purchases[0]?.creator_ip_hash).toBe('hashed-ip');
            const tokens = db.rows('access_tokens');
            expect(tokens).toHaveLength(1);
            expect(tokens[0]?.device_id).toBe(DEVICE);
            expect(tokens[0]?.is_active).toBe(true);
            expect(tokens[0]?.is_claimed).toBe(true);
            expect(tokens[0]?.created_via).toBe('google_play');
            expect(db.rows('admin_audit_log').some((row) => row.action === 'purchase.recorded')).toBe(true);
        } finally {
            disableVerificationEnv();
        }
    });

    it('refuses to replay one purchase token on a second device', async () => {
        disableVerificationEnv();
        const db = createFakeDb({
            purchases: [purchaseRow()],
            access_tokens: [],
            admin_audit_log: [],
        });
        const result = await recordPurchase(db.client, {
            deviceId: DEVICE,
            productId: PRODUCT,
            purchaseToken: 'shared-play-token-123456',
        });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.reason).toBe('Purchase belongs to another device');
        expect(db.rows('purchases')).toHaveLength(1);
        expect(db.rows('access_tokens')).toHaveLength(0);
    });

    it('never resurrects a revoked purchase', async () => {
        disableVerificationEnv();
        const db = createFakeDb({
            purchases: [purchaseRow({ status: 'revoked', device_id: DEVICE })],
            access_tokens: [],
            admin_audit_log: [],
        });
        const result = await recordPurchase(db.client, {
            deviceId: DEVICE,
            productId: PRODUCT,
            purchaseToken: 'shared-play-token-123456',
        });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.reason).toBe('revoked');
        expect(db.rows('access_tokens')).toHaveLength(0);
    });

    it('rebinds a legacy-created purchase to the new per-install UUID', async () => {
        disableVerificationEnv();
        const db = createFakeDb({
            purchases: [purchaseRow({ device_id: LEGACY_DEVICE })],
            access_tokens: [{
                id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                token: 'VIP-OLD-TOKEN',
                device_id: LEGACY_DEVICE,
                type: 'vip',
                is_active: true,
                is_claimed: true,
                expires_at: FUTURE,
                revoked_at: null,
                created_at: new Date().toISOString(),
            }],
            admin_audit_log: [],
        });
        const result = await recordPurchase(db.client, {
            deviceId: DEVICE,
            productId: PRODUCT,
            purchaseToken: 'shared-play-token-123456',
        });
        expect(result.success).toBe(true);
        if (result.success) expect(result.token).toBe('VIP-OLD-TOKEN');
        expect(db.rows('purchases')[0]?.device_id).toBe(DEVICE);
        expect(db.rows('access_tokens')[0]?.device_id).toBe(DEVICE);
    });
});

describe('setPurchaseEmail requires a verified purchase', () => {
    it('rejects a legacy device id before touching the database', async () => {
        const db = emptyDb();
        const result = await setPurchaseEmail(db.client, {
            deviceId: LEGACY_DEVICE,
            purchaseToken: 'shared-play-token-123456',
            email: 'buyer@example.com',
        });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.reason).toBe('Invalid device id');
    });

    it('rejects an unverified or revoked purchase', async () => {
        for (const [status, reason] of [
            ['pending', 'Purchase is not verified'],
            ['revoked', 'Purchase access was revoked'],
        ] as const) {
            const db = createFakeDb({
                purchases: [purchaseRow({ status, device_id: DEVICE })],
                access_tokens: [],
                email_outbox: [],
            });
            const result = await setPurchaseEmail(db.client, {
                deviceId: DEVICE,
                purchaseToken: 'shared-play-token-123456',
                email: 'buyer@example.com',
            });
            expect(result.success).toBe(false);
            if (!result.success) expect(result.reason).toBe(reason);
            expect(db.rows('email_outbox')).toHaveLength(0);
        }
    });

    it('rejects an unknown purchase token', async () => {
        const db = emptyDb();
        const result = await setPurchaseEmail(db.client, {
            deviceId: DEVICE,
            purchaseToken: 'unknown-play-token-123456',
            email: 'buyer@example.com',
        });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.reason).toBe('Purchase not found');
    });
});
