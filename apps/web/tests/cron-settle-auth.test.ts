import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

const settlePendingMatchesMock = mock(async () => ({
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
// registrations are process-global and would leak into other test files.
const { createCronSettleHandler } = await import('../lib/cron-settle');

const GET = createCronSettleHandler({
    createDb: () => ({} as never),
    settlePendingMatches: settlePendingMatchesMock as never,
    getApiFootballBlockMessage: async () => null,
});

describe('GET /api/cron/settle auth', () => {
    beforeEach(() => {
        process.env.CRON_SECRET = 'test-secret';
        settlePendingMatchesMock.mockClear();
    });
    afterEach(() => {
        delete process.env.CRON_SECRET;
    });

    it('returns 401 when no token is provided', async () => {
        const res = await GET(new Request('http://localhost/api/cron/settle'));
        expect(res.status).toBe(401);
        expect(settlePendingMatchesMock.mock.calls.length).toBe(0);
    });

    it('returns 401 when wrong token is provided', async () => {
        const res = await GET(new Request('http://localhost/api/cron/settle', {
            headers: { authorization: 'Bearer wrong-secret' },
        }));
        expect(res.status).toBe(401);
        expect(settlePendingMatchesMock.mock.calls.length).toBe(0);
    });

    it('returns 200 when correct Bearer token is provided', async () => {
        const res = await GET(new Request('http://localhost/api/cron/settle', {
            headers: { authorization: 'Bearer test-secret' },
        }));
        expect(res.status).toBe(200);
        expect(settlePendingMatchesMock.mock.calls.length).toBe(1);
    });
});
