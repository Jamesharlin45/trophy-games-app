import { afterAll, describe, expect, it } from 'bun:test';
import {
    MAX_BODY_BYTES,
    consumeAll,
    consumeRateLimit,
    deviceIdSchema,
    hashValue,
    invalidRequestResponse,
    isLockdownEnabled,
    lockdownResponse,
    membershipRequestSchema,
    rateLimitedResponse,
    readJsonBody,
    recordPurchaseSchema,
    resetRateLimits,
    setEmailSchema,
    tokenTypeSchema,
} from '../lib/public-api';
import * as recordPurchaseRoute from '../app/api/app/purchases/record-purchase/route';
import * as setEmailRoute from '../app/api/app/purchases/set-email/route';

const UUID = '11111111-1111-4111-8111-111111111111';
const previousLockdown = process.env.PUBLIC_API_LOCKDOWN;

afterAll(() => {
    if (previousLockdown === undefined) delete process.env.PUBLIC_API_LOCKDOWN;
    else process.env.PUBLIC_API_LOCKDOWN = previousLockdown;
});

function jsonRequest(body: string, headers: Record<string, string> = {}): Request {
    return new Request('http://localhost/api/app/test', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
    });
}

describe('request body limits', () => {
    it('rejects a body over the 20 KB cap with a 400 and a BODY_TOO_LARGE code', async () => {
        const result = await readJsonBody(jsonRequest('x'.repeat(MAX_BODY_BYTES + 1)));
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.response.status).toBe(400);
            const body = await result.response.json() as { code?: string };
            expect(body.code).toBe('BODY_TOO_LARGE');
        }
    });

    it('rejects a declared content-length over the cap without reading it', async () => {
        const result = await readJsonBody(jsonRequest('{}', {
            'content-length': String(MAX_BODY_BYTES + 1),
        }));
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.response.status).toBe(400);
    });

    it('rejects invalid JSON with 400', async () => {
        const result = await readJsonBody(jsonRequest('{not json'));
        expect(result.ok).toBe(false);
        if (!result.ok) {
            expect(result.response.status).toBe(400);
            const body = await result.response.json() as { code?: string };
            expect(body.code).toBe('INVALID_JSON');
        }
    });

    it('accepts valid JSON', async () => {
        const result = await readJsonBody(jsonRequest('{"a":1}'));
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.data).toEqual({ a: 1 });
    });
});

describe('request schemas reject legacy identities', () => {
    it('accepts a UUID device id and rejects the shared package id', () => {
        expect(deviceIdSchema.safeParse(UUID).success).toBe(true);
        expect(deviceIdSchema.safeParse('com.khanblair.trophygames_1.0.0').success).toBe(false);
    });

    it('rejects malformed purchase and email payloads', () => {
        expect(recordPurchaseSchema.safeParse({
            deviceId: UUID,
            productId: 'com.khanblair.trophygames.vip.monthly',
            purchaseToken: 'play-token-123456',
        }).success).toBe(true);

        expect(recordPurchaseSchema.safeParse({
            deviceId: 'com.khanblair.trophygames_1.0.0',
            productId: 'com.khanblair.trophygames.vip.monthly',
            purchaseToken: 'play-token-123456',
        }).success).toBe(false);

        expect(setEmailSchema.safeParse({
            deviceId: UUID,
            purchaseToken: 'play-token-123456',
            email: 'not-an-email',
        }).success).toBe(false);

        expect(membershipRequestSchema.safeParse({
            deviceId: UUID,
            type: 'vip',
            email: 'buyer@example.com',
        }).success).toBe(true);

        expect(tokenTypeSchema.safeParse('free').success).toBe(false);
    });
});

describe('rate limiting', () => {
    it('enforces a fixed window and resets for tests', async () => {
        resetRateLimits();
        const key = 'test:rate:key';
        expect(await consumeRateLimit(null, key, 2, 60)).toBe(true);
        expect(await consumeRateLimit(null, key, 2, 60)).toBe(true);
        expect(await consumeRateLimit(null, key, 2, 60)).toBe(false);
        resetRateLimits();
        expect(await consumeRateLimit(null, key, 2, 60)).toBe(true);
    });

    it('stops at the first exhausted rule in consumeAll', async () => {
        resetRateLimits();
        const rules = [
            { key: 'test:all:a', limit: 1, windowSeconds: 60 },
            { key: 'test:all:b', limit: 1, windowSeconds: 60 },
        ];
        expect(await consumeAll(null, rules)).toBe(true);
        expect(await consumeAll(null, rules)).toBe(false);
    });

    it('hashes keys without storing the raw value', async () => {
        const hashed = await hashValue('Buyer@Example.com');
        expect(/^[0-9a-f]{64}$/.test(hashed)).toBe(true);
        expect(hashed).not.toContain('buyer');
        expect(await hashValue('buyer@example.com')).toBe(hashed);
        expect(await hashValue('someone@example.com')).not.toBe(hashed);
    });
});

describe('standard responses', () => {
    it('returns stable 429 and 503 payloads without internal detail', async () => {
        const limited = rateLimitedResponse();
        expect(limited.status).toBe(429);
        expect((await limited.json() as { code?: string }).code).toBe('RATE_LIMITED');

        const lockdown = lockdownResponse();
        expect(lockdown.status).toBe(503);
        expect((await lockdown.json() as { code?: string }).code).toBe('LOCKDOWN');

        const invalid = invalidRequestResponse('bad input');
        expect(invalid.status).toBe(400);
        expect((await invalid.json() as { code?: string }).code).toBe('INVALID_REQUEST');
    });
});

describe('public route lockdown switch', () => {
    it('short-circuits record-purchase and set-email with 503 before any DB work', async () => {
        process.env.PUBLIC_API_LOCKDOWN = 'true';
        expect(isLockdownEnabled()).toBe(true);
        const body = jsonRequest(JSON.stringify({ any: 'thing' }));
        for (const response of [
            await recordPurchaseRoute.POST(body.clone()),
            await setEmailRoute.POST(body.clone()),
        ]) {
            expect(response.status).toBe(503);
            const payload = await response.json() as { code?: string };
            expect(payload.code).toBe('LOCKDOWN');
        }
    });
});
