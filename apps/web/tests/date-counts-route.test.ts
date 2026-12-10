import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { createFakeDb, type FakeDb } from './helpers/fake-supabase';

let currentDb: FakeDb = createFakeDb({ matches: [] });
let rateLimitOk = true;

const getPublishedFinishedMatchesMock = mock(async () => []);

const dbClientMock = () => ({ createDb: () => currentDb.client });
const dbMatchesMock = () => ({ getPublishedFinishedMatches: getPublishedFinishedMatchesMock });
const emailMock = () => ({ triggerDueEmailsIfDue: () => {} });
const adminAuthMock = () => ({ clientIp: () => '127.0.0.1' });
const publicApiMock = () => ({
    consumeRateLimit: async () => rateLimitOk,
    hashValue: async (v: string) => `hash:${v}`,
    isLockdownEnabled: () => false,
    lockdownResponse: () => new Response(JSON.stringify({ error: 'locked' }), { status: 503 }),
    rateLimitedResponse: () => new Response(JSON.stringify({ error: 'Rate limited' }), { status: 429 }),
});

mock.module('../lib/db/client', dbClientMock);
mock.module('@/lib/db/client', dbClientMock);
mock.module('../lib/db/matches', dbMatchesMock);
mock.module('@/lib/db/matches', dbMatchesMock);
mock.module('../lib/email-opportunistic', emailMock);
mock.module('@/lib/email-opportunistic', emailMock);
mock.module('../lib/admin-auth', adminAuthMock);
mock.module('@/lib/admin-auth', adminAuthMock);
mock.module('../lib/public-api', publicApiMock);
mock.module('@/lib/public-api', publicApiMock);

const { GET } = await import('../app/api/app/matches/date-counts/route');

function req(params: Record<string, string>): Request {
    const url = new URL('http://localhost/api/app/matches/date-counts');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return new Request(url.toString());
}

describe('GET /api/app/matches/date-counts', () => {
    beforeEach(() => {
        currentDb = createFakeDb({ matches: [] });
        rateLimitOk = true;
        getPublishedFinishedMatchesMock.mockReset();
        getPublishedFinishedMatchesMock.mockImplementation(async () => []);
    });

    afterEach(() => {
        rateLimitOk = true;
    });

    it('returns per-day counts for scope=all and only numbers (no prediction content)', async () => {
        currentDb = createFakeDb({ matches: [
            { id: 'm1', kickoff: '2026-12-10T15:00:00Z', match_date: '2026-12-10', tier: 'free', ai_prediction: { prediction: 'Home' }, result: null },
            { id: 'm2', kickoff: '2026-12-10T18:00:00Z', match_date: '2026-12-10', tier: 'vip', ai_prediction: { prediction: 'Away' }, result: null },
            { id: 'm3', kickoff: '2026-12-11T15:00:00Z', match_date: '2026-12-11', tier: 'paid', ai_prediction: { prediction: 'Draw' }, result: null },
            // unpublished / should not count
            { id: 'm4', kickoff: '2026-12-10T12:00:00Z', match_date: '2026-12-10', tier: 'unassigned', ai_prediction: { prediction: 'X' }, result: null },
            { id: 'm5', kickoff: '2026-12-10T12:00:00Z', match_date: '2026-12-10', tier: 'free', ai_prediction: null, result: null },
            { id: 'm6', kickoff: '2026-12-10T12:00:00Z', match_date: '2026-12-10', tier: 'vip', ai_prediction: { prediction: 'Y' }, result: 'void' },
        ] });

        const res = await GET(req({ from: '2026-12-10', to: '2026-12-11', scope: 'all' }));
        expect(res.status).toBe(200);
        expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
        const body = await res.json() as { counts: Record<string, number> };
        expect(body.counts['2026-12-10']).toBe(2);
        expect(body.counts['2026-12-11']).toBe(1);

        // No prediction content leaked.
        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain('prediction');
        expect(serialized).not.toContain('Home');
        expect(serialized).not.toContain('Away');
    });

    it('filters by scope (vip only)', async () => {
        currentDb = createFakeDb({ matches: [
            { id: 'm1', kickoff: '2026-12-10T15:00:00Z', match_date: '2026-12-10', tier: 'free', ai_prediction: { prediction: 'Home' }, result: null },
            { id: 'm2', kickoff: '2026-12-10T18:00:00Z', match_date: '2026-12-10', tier: 'vip', ai_prediction: { prediction: 'Away' }, result: null },
            { id: 'm3', kickoff: '2026-12-10T19:00:00Z', match_date: '2026-12-10', tier: 'vip', ai_prediction: { prediction: 'Away2' }, result: null },
        ] });

        const res = await GET(req({ from: '2026-12-10', to: '2026-12-10', scope: 'vip' }));
        const body = await res.json() as { counts: Record<string, number> };
        expect(body.counts['2026-12-10']).toBe(2);
    });

    it('filters by scope (paid only)', async () => {
        currentDb = createFakeDb({ matches: [
            { id: 'm1', kickoff: '2026-12-10T15:00:00Z', match_date: '2026-12-10', tier: 'paid', ai_prediction: { prediction: 'Home' }, result: null },
            { id: 'm2', kickoff: '2026-12-10T18:00:00Z', match_date: '2026-12-10', tier: 'vip', ai_prediction: { prediction: 'Away' }, result: null },
        ] });
        const res = await GET(req({ from: '2026-12-10', to: '2026-12-10', scope: 'paid' }));
        const body = await res.json() as { counts: Record<string, number> };
        expect(body.counts['2026-12-10']).toBe(1);
    });

    it('filters by scope (free only)', async () => {
        currentDb = createFakeDb({ matches: [
            { id: 'm1', kickoff: '2026-12-10T15:00:00Z', match_date: '2026-12-10', tier: 'free', ai_prediction: { prediction: 'Home' }, result: null },
            { id: 'm2', kickoff: '2026-12-10T18:00:00Z', match_date: '2026-12-10', tier: 'paid', ai_prediction: { prediction: 'Away' }, result: null },
        ] });
        const res = await GET(req({ from: '2026-12-10', to: '2026-12-10', scope: 'free' }));
        const body = await res.json() as { counts: Record<string, number> };
        expect(body.counts['2026-12-10']).toBe(1);
    });

    it('finished scope uses published finished matches and respects tz day bucketing', async () => {
        // A match at 23:30 UTC on 2026-12-10 is 2026-12-11 in UTC+2 (tz offset -120 minutes).
        getPublishedFinishedMatchesMock.mockImplementation(async () => [
            { id: 'f1', timestamp: '2026-12-10T23:30:00Z', matchDate: '2026-12-10', matchType: 'free', aiPrediction: { prediction: 'x' }, result: 'win' },
            { id: 'f2', timestamp: '2026-12-10T10:00:00Z', matchDate: '2026-12-10', matchType: 'vip', aiPrediction: { prediction: 'y' }, result: 'lose' },
        ] as never[]);

        const res = await GET(req({ from: '2026-12-10', to: '2026-12-11', scope: 'finished', tz: '-120' }));
        const body = await res.json() as { counts: Record<string, number> };
        expect(body.counts['2026-12-10']).toBe(1); // 10:00 UTC => 12:00 local
        expect(body.counts['2026-12-11']).toBe(1); // 23:30 UTC => 01:30 next day local
    });

    it('rejects ranges larger than 14 days', async () => {
        const res = await GET(req({ from: '2026-12-01', to: '2026-12-20', scope: 'all' }));
        expect(res.status).toBe(400);
        const body = await res.json() as { error: string };
        expect(body.error).toContain('14');
    });

    it('rejects invalid scope', async () => {
        const res = await GET(req({ from: '2026-12-10', to: '2026-12-10', scope: 'nope' }));
        expect(res.status).toBe(400);
    });

    it('returns 429 when rate limited', async () => {
        rateLimitOk = false;
        const res = await GET(req({ from: '2026-12-10', to: '2026-12-10', scope: 'all' }));
        expect(res.status).toBe(429);
    });
});
