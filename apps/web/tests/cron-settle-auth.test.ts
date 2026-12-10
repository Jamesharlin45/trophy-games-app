import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

const settlePendingMatchesMock = mock(async () => ({
    checked: 0, settled: 0, won: 0, lost: 0, void: 0, needsReview: 0,
    leftPending: [], apiRequestsUsed: 0, budgetStopped: null, dryRun: false, errors: [],
}));

mock.module('../lib/db/client', () => ({ createDb: () => ({}) }));
mock.module('../lib/settlement', () => ({ settlePendingMatches: settlePendingMatchesMock }));

// Bun module mocks are process-global; restore them when this file finishes
// so later test files observe the real modules.
afterAll(() => {
    mock.restore();
});

const { GET } = await import('../app/api/cron/settle/route');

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
