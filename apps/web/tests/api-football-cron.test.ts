import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { createFakeDb, type FakeDb } from './helpers/fake-supabase';

async function rejectionMessage(run: () => Promise<unknown>): Promise<string> {
    try {
        await run();
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    throw new Error('Expected the call to be rejected');
}

let currentDb: FakeDb = createFakeDb();
const settleMock = mock(async () => ({
    requested: 0,
    found: 0,
    checked: 0,
    settled: 0,
    skipped: 0,
    won: 0,
    lost: 0,
    void: 0,
    aiUsed: 0,
    aiStopped: null,
    needsReview: 0,
    leftPending: [],
    apiRequestsUsed: 0,
    budgetStopped: null,
    dryRun: false,
    errors: [],
    pending: [],
}));

// Inject dependencies instead of mocking shared modules: Bun's `mock.module()`
// registrations are process-global and would leak into other test files. The
// hub itself stays real (its state lives in the fake db and fetch is stubbed).
const { createCronSettleHandler } = await import('../lib/cron-settle');
const {
    getApiFootballBlockMessage,
    hubGet,
    resetApiFootballHubForTests,
    setApiFootballDisabled,
} = await import('../lib/api-football-hub');

const GET = createCronSettleHandler({
    createDb: () => currentDb.client,
    settlePendingMatches: settleMock as never,
    getApiFootballBlockMessage,
});

// Kept relative to the real clock so the persisted pause (next 00:00 UTC) is
// still in the future when the cron route reads state with `new Date()`.
const NOW = new Date(Date.now() - 60_000);
const originalFetch = globalThis.fetch;
let fetchCalls = 0;

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

beforeEach(() => {
    process.env.CRON_SECRET = 'cron-test-secret';
    process.env.API_FOOTBALL_KEY = 'k'.repeat(32);
    delete process.env.API_FOOTBALL_DISABLED;
    currentDb = createFakeDb();
    fetchCalls = 0;
    globalThis.fetch = (async () => {
        fetchCalls += 1;
        return jsonResponse({ errors: { plan: 'Your account is suspended' }, response: [] });
    }) as unknown as typeof fetch;
    settleMock.mockClear();
    resetApiFootballHubForTests();
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.CRON_SECRET;
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.API_FOOTBALL_DISABLED;
    resetApiFootballHubForTests();
});

function cronRequest(): Request {
    return new Request('http://localhost/api/cron/settle', {
        headers: { authorization: 'Bearer cron-test-secret' },
    });
}

describe('cron settle gateway guard', () => {
    it('returns without settling or calling the API while a suspension pause is active', async () => {
        // Establish the persisted suspension with one refused probe.
        const message = await rejectionMessage(() => hubGet({
            feature: 'other',
            endpoint: 'status',
            db: currentDb.client,
            now: NOW,
        }));
        expect(message).toContain('suspended');
        expect(fetchCalls).toBe(1);

        const response = await GET(cronRequest());
        const body = (await response.json()) as { skipped?: boolean; reason?: string };

        expect(response.status).toBe(200);
        expect(body.skipped).toBe(true);
        expect(body.reason).toBe('paused');
        expect(settleMock.mock.calls.length).toBe(0);
        expect(fetchCalls).toBe(1);
    });

    it('returns without settling or calling the API when the admin kill switch is on', async () => {
        await setApiFootballDisabled(currentDb.client, true);

        const response = await GET(cronRequest());
        const body = (await response.json()) as { skipped?: boolean; reason?: string };

        expect(response.status).toBe(200);
        expect(body.skipped).toBe(true);
        expect(body.reason).toBe('disabled');
        expect(settleMock.mock.calls.length).toBe(0);
        expect(fetchCalls).toBe(0);
    });

    it('returns without settling or calling the API when API_FOOTBALL_DISABLED is set', async () => {
        process.env.API_FOOTBALL_DISABLED = 'true';

        const response = await GET(cronRequest());
        const body = (await response.json()) as { skipped?: boolean; reason?: string };

        expect(response.status).toBe(200);
        expect(body.skipped).toBe(true);
        expect(body.reason).toBe('disabled');
        expect(settleMock.mock.calls.length).toBe(0);
        expect(fetchCalls).toBe(0);
    });
});
