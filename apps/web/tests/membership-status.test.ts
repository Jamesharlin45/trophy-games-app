import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import { getDeviceTierAccess, getMembershipStatus } from '../lib/db/tokens';
import { recordPurchase } from '../lib/db/purchases';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE = '22222222-2222-4222-8222-222222222222';
const NEW_DEVICE = '33333333-3333-4333-8333-333333333333';
const LEGACY_DEVICE = 'com.khanblair.trophygames_1.0.0';
const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const previous: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
    if (!(key in previous)) previous[key] = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

beforeAll(() => {
    setEnv('LEGACY_DEVICE_ACCESS', undefined);
    // allow unverified purchases in tests that exercise purchase->token creation
    setEnv('ALLOW_UNVERIFIED_PURCHASES', 'true');
    setEnv('GOOGLE_PLAY_PACKAGE_NAME', undefined);
    setEnv('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', undefined);
});
afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
});

function dbWith(overrides: Partial<Record<string, Record<string, unknown>[]>> = {}) {
    return createFakeDb({
        access_tokens: [],
        membership_requests: [],
        purchases: [],
        users: [],
        admin_audit_log: [],
        ...overrides,
    });
}

describe('membership status / device tier access', () => {
    it('admin-approved token, claimed => active', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-AAAA-BBBB-CCCC-DDDD', device_id: DEVICE, username: 'alice', type: 'vip', is_active: true, is_claimed: true, claimed_at: FUTURE, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
            membership_requests: [{ id: 'r1', device_id: DEVICE, username: 'alice', type: 'vip', status: 'approved', requested_at: FUTURE, issued_token: 'VIP-AAAA-BBBB-CCCC-DDDD', revoked_at: null }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, username: 'alice', type: 'vip' });
        expect(status.status).toBe('active');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(true);
    });

    it('admin-approved token, not claimed (request approved but token not yet entered) => approved (not active)', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-AAAA-BBBB-CCCC-DDDD', device_id: DEVICE, username: 'alice', type: 'vip', is_active: true, is_claimed: false, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
            membership_requests: [{ id: 'r1', device_id: DEVICE, username: 'alice', type: 'vip', status: 'approved', requested_at: FUTURE, issued_token: 'VIP-AAAA-BBBB-CCCC-DDDD', revoked_at: null }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, username: 'alice', type: 'vip' });
        expect(status.status).toBe('approved');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(false);
        expect(access.reason).toContain('not claimed');
    });

    it('purchase-backed VIP weekly/monthly and Paid monthly grant active access (token is claimed)', async () => {
        for (const [productId, tier] of [
            ['com.khanblair.trophygames.vip.weekly', 'vip'],
            ['com.khanblair.trophygames.vip.monthly', 'vip'],
            ['com.khanblair.trophygames.paid.monthly', 'paid'],
        ] as const) {
            const deviceId = crypto.randomUUID();
            const db = dbWith();
            const result = await recordPurchase(db.client, { deviceId, productId, purchaseToken: `play-${productId}-${deviceId}` });
            expect(result.success).toBe(true);
            const access = await getDeviceTierAccess(db.client, { deviceId, type: tier });
            expect(access.active).toBe(true);
            // Root-cause regression: app passes a username, purchase token has no username.
            const status = await getMembershipStatus(db.client, { deviceId, username: 'someuser', type: tier });
            expect(status.status).toBe('active');
        }
    });

    it('revoked token => none/inactive', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-REVOKED-0000-0000', device_id: DEVICE, type: 'vip', is_active: false, is_claimed: true, expires_at: FUTURE, revoked_at: FUTURE, created_at: FUTURE }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(status.status).toBe('none');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(false);
        expect(access.reason).toContain('revoked');
    });

    it('expired token => none/inactive', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-EXPIRED-0000-0000', device_id: DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: PAST, revoked_at: null, created_at: PAST }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(status.status).toBe('none');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(false);
        expect(access.reason).toContain('expired');
    });

    it('revoked purchase blocks access even if token row exists', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-ACTIVE-0000-0000', device_id: DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
            purchases: [{ id: 'p1', device_id: DEVICE, tier: 'vip', product_id: 'com.khanblair.trophygames.vip.monthly', purchase_token: 'pt', status: 'revoked', expires_at: FUTURE, created_at: FUTURE, updated_at: FUTURE }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(status.status).toBe('none');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(false);
        expect(access.reason).toContain('revoked');
    });

    it('token for another device does not grant access', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-OTHER-0000-0000', device_id: OTHER_DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(status.status).toBe('none');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(false);
    });

    it('legacy device id is denied (and does not leak active)', async () => {
        setEnv('LEGACY_DEVICE_ACCESS', undefined);
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-LEGACY-0000-0000', device_id: LEGACY_DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: LEGACY_DEVICE, type: 'vip' });
        expect(status.status).toBe('none');
        const access = await getDeviceTierAccess(db.client, { deviceId: LEGACY_DEVICE, type: 'vip' });
        expect(access.active).toBe(false);
    });

    it('app update with a new device id: rebinds legacy purchase and grants access on new device', async () => {
        const db = dbWith({
            purchases: [{
                id: 'p1', device_id: LEGACY_DEVICE, product_id: 'com.khanblair.trophygames.vip.monthly', tier: 'vip',
                purchase_token: 'play-rebind', transaction_id: null, status: 'verified', receipt_data: null,
                verified_at: FUTURE, expires_at: FUTURE, created_at: FUTURE, updated_at: null,
            }],
            access_tokens: [{ id: 't1', token: 'VIP-REBOUND-0000-0000', device_id: LEGACY_DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
        });
        const result = await recordPurchase(db.client, { deviceId: NEW_DEVICE, productId: 'com.khanblair.trophygames.vip.monthly', purchaseToken: 'play-rebind' });
        expect(result.success).toBe(true);
        const access = await getDeviceTierAccess(db.client, { deviceId: NEW_DEVICE, type: 'vip' });
        expect(access.active).toBe(true);
        const status = await getMembershipStatus(db.client, { deviceId: NEW_DEVICE, type: 'vip' });
        expect(status.status).toBe('active');
    });

    it('real member reported as none (root cause): claimed active token with no username is hidden when app passes username', async () => {
        // This is the bug: purchase/admin token had null username, app passes username => old code looked up by username and missed it.
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'VIP-NONAME-0000-0000', device_id: DEVICE, username: null, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
        });
        const status = await getMembershipStatus(db.client, { deviceId: DEVICE, username: 'mobileuser', type: 'vip' });
        expect(status.status).toBe('active');
        const access = await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' });
        expect(access.active).toBe(true);
    });

    it('paid tier does not unlock vip and vip does not unlock paid', async () => {
        const db = dbWith({
            access_tokens: [{ id: 't1', token: 'PAD-ONLY-0000-0000', device_id: DEVICE, type: 'paid', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
        });
        expect((await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'paid' })).active).toBe(true);
        expect((await getDeviceTierAccess(db.client, { deviceId: DEVICE, type: 'vip' })).active).toBe(false);
    });
});
