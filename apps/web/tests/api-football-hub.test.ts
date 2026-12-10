import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import {
    batchFixtureIds,
    computeFeatureCaps,
    getApiFootballBlockMessage,
    getApiFootballBudgetSnapshot,
    getRateLimitRemaining,
    hubGet,
    resetApiFootballHubForTests,
} from '../lib/api-football-hub';

const API_KEY = 'k'.repeat(32);
const NOW = new Date('2026-12-08T10:00:00.000Z');
const NEXT_MIDNIGHT = '2026-12-09T00:00:00.000Z';

const originalFetch = globalThis.fetch;
let calls: Array<{ url: string; init?: RequestInit }> = [];

function jsonResponse(
    body: unknown,
    options: { status?: number; remaining?: number | null } = {},
): Response {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (options.remaining !== null && options.remaining !== undefined) {
        headers.set('x-ratelimit-requests-remaining', String(options.remaining));
    }
    return new Response(JSON.stringify(body), { status: options.status ?? 200, headers });
}

function installFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
    calls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, ...(init ? { init } : {}) });
        return handler(url, init);
    }) as typeof fetch;
}

interface RejectedCall {
    message: string;
    reason?: string;
}

async function captureRejection(run: () => Promise<unknown>): Promise<RejectedCall> {
    try {
        await run();
    } catch (error) {
        if (error instanceof Error) {
            return { message: error.message, reason: (error as Error & { reason?: string }).reason };
        }
        return { message: String(error) };
    }
    throw new Error('Expected the call to be rejected');
}

beforeEach(() => {
    // Other test files install process-global module mocks. Restore them so
    // this file always exercises the real wrappers.
    mock.restore();
    process.env.API_FOOTBALL_KEY = API_KEY;
    delete process.env.API_FOOTBALL_DAILY_CAP;
    delete process.env.API_FOOTBALL_RPM;
    delete process.env.API_FOOTBALL_DISABLED;
    resetApiFootballHubForTests();
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.API_FOOTBALL_DAILY_CAP;
    delete process.env.API_FOOTBALL_RPM;
    delete process.env.API_FOOTBALL_DISABLED;
    resetApiFootballHubForTests();
});

describe('daily budget', () => {
    it('counts a failed attempt before making the next decision', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse({}, { status: 500 }));

        const rejected = await captureRejection(() => hubGet({
            feature: 'analysis',
            endpoint: 'fixtures',
            query: { date: '2026-12-08' },
            db: db.client,
            now: NOW,
        }));
        expect(rejected.message).toContain('HTTP 500');

        const usage = db.rows('api_usage');
        expect(usage).toHaveLength(1);
        expect(usage[0].day).toBe('2026-12-08');
        expect(usage[0].feature).toBe('analysis');
        expect(usage[0].endpoint).toBe('fixtures');
        expect(usage[0].status).toBe('attempt');
        expect(usage[0].count).toBe(1);

        const snapshot = await getApiFootballBudgetSnapshot(db.client, NOW);
        expect(snapshot.used).toBe(1);
        expect(snapshot.remaining).toBe(79);
    });

    it('refuses at the hard cap without calling the provider', async () => {
        process.env.API_FOOTBALL_DAILY_CAP = '2';
        const db = createFakeDb({
            api_state: [{
                id: 1,
                disabled: false,
                settings: { features: { 'published-tips': false, analysis: false, goals: false, other: false } },
            }],
        });
        installFetch(() => jsonResponse({ response: [] }));

        await hubGet({ feature: 'settlement', endpoint: 'fixtures', db: db.client, now: NOW });
        await hubGet({ feature: 'settlement', endpoint: 'fixtures', db: db.client, now: NOW });
        const rejected = await captureRejection(() => hubGet({
            feature: 'settlement',
            endpoint: 'fixtures',
            db: db.client,
            now: NOW,
        }));
        expect(rejected.reason).toBe('daily-cap');

        expect(calls).toHaveLength(2);
        const snapshot = await getApiFootballBudgetSnapshot(db.client, NOW);
        expect(snapshot.used).toBe(2);
        expect(snapshot.remaining).toBe(0);
    });
});

describe('provider refusals', () => {
    it('persists a suspension until 00:00 UTC and fails fast in another instance', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse({
            errors: { plan: 'Your account is suspended' },
            response: [],
        }, { remaining: 12 }));

        const rejected = await captureRejection(() => hubGet({
            feature: 'other',
            endpoint: 'status',
            db: db.client,
            now: NOW,
        }));
        expect(rejected.message).toContain('suspended');

        const state = db.rows('api_state')[0];
        expect(state.paused_reason).toBe('suspended');
        expect(state.paused_until).toBe(NEXT_MIDNIGHT);
        expect(calls).toHaveLength(1);

        // A fresh process only sees the persisted row.
        resetApiFootballHubForTests();
        calls = [];
        const paused = await captureRejection(() => hubGet({
            feature: 'other',
            endpoint: 'status',
            db: db.client,
            now: NOW,
        }));
        expect(paused.reason).toBe('paused');
        expect(calls).toHaveLength(0);

        const block = await getApiFootballBlockMessage(db.client, NOW);
        expect(block?.reason).toBe('paused');
        expect(block?.message).toContain(NEXT_MIDNIGHT);
    });

    it('treats an unknown access refusal as a suspension and stops', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse({
            errors: { access: 'Access restricted for this endpoint' },
            response: [],
        }, { status: 403, remaining: 20 }));

        const rejected = await captureRejection(() => hubGet({
            feature: 'other',
            endpoint: 'fixtures',
            db: db.client,
            now: NOW,
        }));
        expect(rejected.message).toContain('Access restricted');

        const state = db.rows('api_state')[0];
        expect(state.paused_reason).toBe('suspended');
        expect(state.paused_until).toBe(NEXT_MIDNIGHT);
        expect(calls).toHaveLength(1);
    });

    it('makes at most one retry after a per-minute 429 and counts both attempts', async () => {
        const db = createFakeDb();
        installFetch((_url, init) => {
            void init;
            if (calls.length === 1) {
                return jsonResponse(
                    { errors: { requests: 'Too many requests per minute' } },
                    { status: 429, remaining: 10 },
                );
            }
            return jsonResponse({ response: [{ ok: true }] }, { remaining: 9 });
        });

        const result = await hubGet<{ ok: boolean }>({
            feature: 'analysis',
            endpoint: 'fixtures',
            db: db.client,
            now: NOW,
            retryDelayMs: 1,
        });

        expect(result.body.response?.[0]?.ok).toBe(true);
        expect(calls).toHaveLength(2);
        expect(db.rows('api_usage')[0].count).toBe(2);
        expect(getRateLimitRemaining()).toBe(9);
    });

    it('stops after one retry when the per-minute limit keeps refusing', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse(
            { errors: { requests: 'Too many requests per minute' } },
            { status: 429, remaining: 10 },
        ));

        const rejected = await captureRejection(() => hubGet({
            feature: 'analysis',
            endpoint: 'fixtures',
            db: db.client,
            now: NOW,
            retryDelayMs: 1,
        }));
        expect(rejected.message).toContain('Too many requests');

        expect(calls).toHaveLength(2);
        expect(db.rows('api_usage')[0].count).toBe(2);
    });

    it('treats a provider remaining of zero as exhausted before the next call', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse({ response: [] }, { remaining: 0 }));

        await hubGet({ feature: 'analysis', endpoint: 'fixtures', db: db.client, now: NOW });
        calls = [];
        const rejected = await captureRejection(() => hubGet({
            feature: 'analysis',
            endpoint: 'fixtures',
            db: db.client,
            now: NOW,
        }));
        expect(rejected.reason).toBe('provider-remaining');
        expect(calls).toHaveLength(0);
    });
});

describe('feature shares', () => {
    it('reserves the fixed shares and flows a disabled share down', () => {
        const caps = computeFeatureCaps(80, {});
        expect([caps.settlement.share, caps.settlement.cap, caps.settlement.enabled]).toEqual([30, 24, true]);
        expect([caps['published-tips'].share, caps['published-tips'].cap, caps['published-tips'].enabled])
            .toEqual([30, 24, true]);
        expect([caps.analysis.share, caps.analysis.cap, caps.analysis.enabled]).toEqual([25, 20, true]);
        expect([caps.goals.share, caps.goals.cap, caps.goals.enabled]).toEqual([10, 8, true]);
        expect([caps.other.share, caps.other.cap, caps.other.enabled]).toEqual([5, 4, true]);

        const flowed = computeFeatureCaps(80, { features: { analysis: false } });
        expect([flowed.analysis.cap, flowed.analysis.enabled]).toEqual([0, false]);
        expect([flowed.goals.share, flowed.goals.cap, flowed.goals.enabled]).toEqual([35, 28, true]);
        expect([flowed.other.share, flowed.other.cap, flowed.other.enabled]).toEqual([5, 4, true]);
    });

    it('stops a feature when its own share is gone while other features still have budget', async () => {
        process.env.API_FOOTBALL_DAILY_CAP = '10';
        const db = createFakeDb();
        installFetch(() => jsonResponse({ response: [] }));

        for (let index = 0; index < 3; index += 1) {
            await hubGet({ feature: 'settlement', endpoint: 'fixtures', db: db.client, now: NOW });
        }
        const rejected = await captureRejection(() => hubGet({
            feature: 'settlement',
            endpoint: 'fixtures',
            db: db.client,
            now: NOW,
        }));
        expect(rejected.reason).toBe('feature-share');

        expect(calls).toHaveLength(3);
        // The analysis share is still untouched by settlement.
        await hubGet({ feature: 'analysis', endpoint: 'predictions', db: db.client, now: NOW });
        expect(calls).toHaveLength(4);
    });

    it('refuses a feature that is switched off without calling the provider', async () => {
        const db = createFakeDb({
            api_state: [{ id: 1, disabled: false, settings: { features: { goals: false } } }],
        });
        installFetch(() => jsonResponse({ response: [] }));

        const rejected = await captureRejection(() => hubGet({
            feature: 'goals',
            endpoint: 'predictions',
            db: db.client,
            now: NOW,
        }));
        expect(rejected.reason).toBe('feature-disabled');
        expect(calls).toHaveLength(0);
    });
});

describe('cache and single-flight', () => {
    it('serves the second read from api_cache without spending budget', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse({ response: [{ id: 7 }] }, { remaining: 40 }));

        const first = await hubGet<{ id: number }>({
            feature: 'analysis',
            endpoint: 'predictions',
            query: { fixture: 7 },
            cache: { key: 'predictions:fixture:7', ttlMs: 60_000 },
            db: db.client,
            now: NOW,
        });
        const second = await hubGet<{ id: number }>({
            feature: 'analysis',
            endpoint: 'predictions',
            query: { fixture: 7 },
            cache: { key: 'predictions:fixture:7', ttlMs: 60_000 },
            db: db.client,
            now: NOW,
        });

        expect(first.fromCache).toBe(false);
        expect(second.fromCache).toBe(true);
        expect(second.body.response?.[0]?.id).toBe(7);
        expect(calls).toHaveLength(1);
        expect(db.rows('api_cache')).toHaveLength(1);
        expect((await getApiFootballBudgetSnapshot(db.client, NOW)).used).toBe(1);
    });

    it('shares one in-flight request between concurrent cache misses', async () => {
        const db = createFakeDb();
        installFetch(() => new Promise<Response>((resolve) => {
            setTimeout(() => resolve(jsonResponse({ response: [{ id: 1 }] })), 5);
        }));

        const options = {
            feature: 'analysis' as const,
            endpoint: 'predictions',
            query: { fixture: 1 },
            cache: { key: 'predictions:fixture:1', ttlMs: 60_000 },
            db: db.client,
            now: NOW,
        };
        const [first, second] = await Promise.all([hubGet(options), hubGet(options)]);

        expect(calls).toHaveLength(1);
        expect([first.fromCache, second.fromCache].filter(Boolean)).toHaveLength(1);
        expect((await getApiFootballBudgetSnapshot(db.client, NOW)).used).toBe(1);
    });
});

describe('batch ids', () => {
    it('splits settlement ids into batches of at most 20', () => {
        const ids = Array.from({ length: 45 }, (_, index) => index + 1);

        const batches = batchFixtureIds(ids);

        expect(batches).toHaveLength(3);
        expect(batches.map((batch) => batch.length)).toEqual([20, 20, 5]);
        expect(batches.flat()).toEqual(ids);
    });
});
