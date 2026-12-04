import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { verifyGooglePlayPurchase } from '../lib/google-play';

/**
 * Google Play verification is tested through a generated RSA key and a mocked
 * fetch: no real service account, network call or credential is involved.
 */

const PACKAGE = 'com.khanblair.trophygames';
const PRODUCT = 'com.khanblair.trophygames.vip.monthly';
const TOKEN = 'play-purchase-token-1234567890';
const previous: Record<string, string | undefined> = {};
const originalFetch = globalThis.fetch;

const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const serviceAccount = JSON.stringify({
    client_email: 'trophy-games-test@example.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: 'https://oauth2.googleapis.com/token',
});

function setEnv(key: string, value: string): void {
    if (!(key in previous)) previous[key] = process.env[key];
    process.env[key] = value;
}

function configurePlay(): void {
    setEnv('GOOGLE_PLAY_PACKAGE_NAME', PACKAGE);
    setEnv('GOOGLE_PLAY_SERVICE_ACCOUNT_JSON', serviceAccount);
    delete process.env.ALLOW_UNVERIFIED_PURCHASES;
}

interface FetchPlan {
    tokenFails?: boolean;
    subscription?: () => Response;
}

function stubFetch(plan: FetchPlan): string[] {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.toString()
                : input.url;
        calls.push(url);
        if (url.includes('oauth2.googleapis.com/token')) {
            return plan.tokenFails
                ? new Response('server error', { status: 500 })
                : Response.json({ access_token: 'test-access-token', expires_in: 3600 });
        }
        if (url.includes('/purchases/subscriptionsv2/tokens/')) {
            return plan.subscription
                ? plan.subscription()
                : Response.json({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [] });
        }
        return new Response('not found', { status: 404 });
    }) as typeof fetch;
    return calls;
}

function subscription(overrides: {
    state?: string;
    productId?: string;
    expiryTime?: string;
} = {}): Response {
    return Response.json({
        subscriptionState: overrides.state ?? 'SUBSCRIPTION_STATE_ACTIVE',
        lineItems: [{
            productId: overrides.productId ?? PRODUCT,
            expiryTime: overrides.expiryTime ?? new Date(Date.now() + 86_400_000).toISOString(),
        }],
    });
}

beforeAll(() => {
    setEnv('AUDIT_IP_SALT', 'test-only-audit-salt');
});

afterEach(() => {
    globalThis.fetch = originalFetch;
});

afterAll(() => {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

describe('verifyGooglePlayPurchase', () => {
    it('fails closed when Google Play is not configured', async () => {
        delete process.env.GOOGLE_PLAY_PACKAGE_NAME;
        delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
        delete process.env.ALLOW_UNVERIFIED_PURCHASES;
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(false);
        if (!result.verified) {
            expect(result.reason).toContain('not configured');
            expect(result.retryable).toBe(false);
        }
    });

    it('returns a retryable failure when the OAuth token endpoint fails', async () => {
        configurePlay();
        stubFetch({ tokenFails: true });
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(false);
        if (!result.verified) {
            expect(result.retryable).toBe(true);
            expect(result.reason).toContain('access token');
        }
    });

    it('accepts a live subscription whose product matches', async () => {
        configurePlay();
        const calls = stubFetch({ subscription: () => subscription() });
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(true);
        if (result.verified) {
            expect(result.purchase.productId).toBe(PRODUCT);
            expect(result.purchase.subscriptionState).toBe('SUBSCRIPTION_STATE_ACTIVE');
            expect(result.purchase.expiresAt).not.toBeNull();
        }
        expect(calls.some((url) => url.includes('oauth2.googleapis.com/token'))).toBe(true);
        expect(calls.some((url) => url.includes(encodeURIComponent(TOKEN)))).toBe(true);
    });

    it('rejects an unknown purchase token (404) as non-retryable', async () => {
        configurePlay();
        stubFetch({ subscription: () => new Response('not found', { status: 404 }) });
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(false);
        if (!result.verified) {
            expect(result.retryable).toBe(false);
            expect(result.reason).toContain('not found');
        }
    });

    it('rejects a subscription that is not in a live state', async () => {
        configurePlay();
        stubFetch({ subscription: () => subscription({ state: 'SUBSCRIPTION_STATE_EXPIRED' }) });
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(false);
        if (!result.verified) expect(result.reason).toContain('not active');
    });

    it('rejects a token that belongs to a different product', async () => {
        configurePlay();
        stubFetch({
            subscription: () => subscription({ productId: 'com.khanblair.trophygames.paid.monthly' }),
        });
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(false);
        if (!result.verified) expect(result.reason).toContain('does not belong');
    });

    it('rejects an already-expired subscription', async () => {
        configurePlay();
        stubFetch({
            subscription: () => subscription({
                expiryTime: new Date(Date.now() - 60_000).toISOString(),
            }),
        });
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(false);
        if (!result.verified) expect(result.reason).toContain('expired');
    });

    it('honours the explicit development-only unverified escape hatch', async () => {
        delete process.env.GOOGLE_PLAY_PACKAGE_NAME;
        delete process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
        setEnv('ALLOW_UNVERIFIED_PURCHASES', 'true');
        const result = await verifyGooglePlayPurchase({ productId: PRODUCT, purchaseToken: TOKEN });
        expect(result.verified).toBe(true);
        if (result.verified) expect(result.purchase.subscriptionState).toBe('UNVERIFIED_DEV');
    });
});
