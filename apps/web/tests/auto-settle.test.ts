import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { MatchRow } from '../lib/db/types';
import type { SettlementAiClient, SettlementAiRequest, SettlementAiResult } from '../lib/settlement-ai';
import { createFakeDb } from './helpers/fake-supabase';
import { ApiFootballError } from '../lib/api-football-key';

type FixtureResult = {
    id: number;
    status: string;
    homeScore: number | null;
    awayScore: number | null;
    htHomeScore: number | null;
    htAwayScore: number | null;
    finalHomeScore: number | null;
    finalAwayScore: number | null;
};

let fixtureResults: FixtureResult[] = [];
let remainingBudget: number | null = 100;
const fetchFixtureResultsMock = mock(async (_ids: number[]) => fixtureResults);
const getRateLimitRemainingMock = mock(() => remainingBudget);

// Keep every api-football export present: bun's mock.module is process-global,
// so an incomplete mock breaks unrelated test files when test order changes.
mock.module('../lib/api-football', () => ({
    ApiFootballError,
    getApiFootballKey: () => 'test-key',
    fetchFixtureResults: fetchFixtureResultsMock,
    getRateLimitRemaining: getRateLimitRemainingMock,
    fetchFixtures: mock(async (_date: string) => []),
    fetchFixturesDetailed: mock(async (_date: string) => ({ fixtures: [], rateLimitRemaining: null })),
    searchTeamLogo: mock(async (_name: string) => null),
    extractApiFootballErrors: () => [] as string[],
    readApiFootballResponse: mock(async () => ({})),
    TEAM_SEARCH_MIN_REMAINING: 15,
}));

mock.module('../lib/db/alerts', () => ({
    createAlert: mock(async () => undefined),
}));

// Bun module mocks are process-global; restore them when this file finishes
// so later test files observe the real modules.
afterAll(() => {
    mock.restore();
});

const { settlePendingMatches } = await import('../lib/settlement');

function row(overrides: Partial<MatchRow> & { id: string }): MatchRow & Record<string, unknown> {
    return {
        external_id: overrides.external_id ?? `af-${overrides.id.replace(/\D/g, '') || '1'}`,
        home_team: 'Arsenal',
        away_team: 'Chelsea',
        league: 'Premier League',
        kickoff: '2026-01-01T12:00:00.000Z',
        score: '0-0',
        status: 'NS',
        result: null,
        tier: 'vip',
        odds: null,
        trending: null,
        is_history: false,
        match_date: '2026-01-01',
        ai_prediction: {
            prediction: 'Home Win',
            confidence: 0.7,
            reasoning: [],
            generatedAt: '2026-01-01T00:00:00.000Z',
        },
        details: {},
        ...overrides,
    } as MatchRow & Record<string, unknown>;
}

function stubAi(answer: SettlementAiResult): SettlementAiClient & { calls: SettlementAiRequest[] } {
    const calls: SettlementAiRequest[] = [];
    return {
        calls,
        async settle(request: SettlementAiRequest): Promise<SettlementAiResult> {
            calls.push(request);
            return answer;
        },
    };
}

const NOW = '2026-01-01T15:00:00.000Z'; // 3h after kickoff

beforeEach(() => {
    fixtureResults = [];
    remainingBudget = 100;
    fetchFixtureResultsMock.mockClear();
    getRateLimitRemainingMock.mockClear();
    process.env.NOTIFY_ON_SETTLE = 'false';
});

afterEach(() => {
    delete process.env.NOTIFY_ON_SETTLE;
});

describe('auto settlePendingMatches', () => {
    it('applies selection rules: published, has pick, no result, external_id, kickoff+105min passed', async () => {
        const eligible = row({ id: '1', external_id: 'af-101', kickoff: '2026-01-01T12:00:00.000Z' });
        const tooSoon = row({ id: '2', external_id: 'af-102', kickoff: '2026-01-01T13:30:00.000Z' }); // 90min ago
        const noPick = row({ id: '3', external_id: 'af-103', ai_prediction: { prediction: '', confidence: 0, reasoning: [], generatedAt: NOW } });
        const noExternal = row({ id: '4', external_id: null });
        const hasResult = row({ id: '5', external_id: 'af-105', result: 'win', settled_by: 'auto' });
        const unassigned = row({ id: '6', external_id: 'af-106', tier: 'unassigned' });
        const needsReview = row({ id: '7', external_id: 'af-107', needs_review: true });
        const adminSettled = row({ id: '8', external_id: 'af-108', result: 'win', settled_by: 'admin' });

        const fake = createFakeDb({ matches: [eligible, tooSoon, noPick, noExternal, hasResult, unassigned, needsReview, adminSettled] });
        fixtureResults = [{ id: 101, status: 'FT', homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 2, finalAwayScore: 1 }];

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });

        expect(result.checked).toBe(1);
        expect(result.settled).toBe(1);
        expect(fetchFixtureResultsMock.mock.calls.length).toBe(1);
        expect(fetchFixtureResultsMock.mock.calls[0][0]).toEqual([101]);

        const rows = fake.rows('matches') as Array<MatchRow & Record<string, unknown>>;
        expect(rows.find((r) => r.id === '1')?.result).toBe('win');
        expect(rows.find((r) => r.id === '2')?.result).toBeNull();
        expect(rows.find((r) => r.id === '3')?.result).toBeNull();
        expect(rows.find((r) => r.id === '4')?.result).toBeNull();
        expect(rows.find((r) => r.id === '6')?.result).toBeNull();
        expect(rows.find((r) => r.id === '7')?.result).toBeNull();
        expect(rows.find((r) => r.id === '8')?.settled_by).toBe('admin');
    });

    it('groups fixture ids into requests of up to 20 ids', async () => {
        const matches: Array<MatchRow & Record<string, unknown>> = [];
        const fixtures: FixtureResult[] = [];
        for (let i = 1; i <= 25; i += 1) {
            matches.push(row({ id: String(i), external_id: `af-${100 + i}`, kickoff: '2026-01-01T12:00:00.000Z' }));
            fixtures.push({ id: 100 + i, status: 'FT', homeScore: 1, awayScore: 0, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 1, finalAwayScore: 0 });
        }
        const fake = createFakeDb({ matches });
        fixtureResults = fixtures;

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });

        expect(fetchFixtureResultsMock.mock.calls.length).toBe(2);
        expect(fetchFixtureResultsMock.mock.calls[0][0]).toHaveLength(20);
        expect(fetchFixtureResultsMock.mock.calls[1][0]).toHaveLength(5);
        expect(result.apiRequestsUsed).toBe(2);
        expect(result.settled).toBe(25);
    });

    it('honours budget guard: stops when fewer than 15 requests remain and says so', async () => {
        const matches = [
            row({ id: '1', external_id: 'af-201', kickoff: '2026-01-01T12:00:00.000Z' }),
            row({ id: '2', external_id: 'af-202', kickoff: '2026-01-01T12:00:00.000Z' }),
        ];
        const fake = createFakeDb({ matches });
        remainingBudget = 14;
        fixtureResults = [{ id: 201, status: 'FT', homeScore: 1, awayScore: 0, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 1, finalAwayScore: 0 }];

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });

        expect(result.settled).toBe(0);
        expect(result.apiRequestsUsed).toBe(0);
        expect(fetchFixtureResultsMock.mock.calls.length).toBe(0);
        expect(result.budgetStopped).toContain('API-Football budget guard');
        expect(result.budgetStopped).toContain('14');
        expect(fake.rows('matches').find((r) => r.id === '1')?.result).toBeNull();
    });

    it('is idempotent and safe to run twice at the same time (atomic update where result is null)', async () => {
        const match = row({ id: '1', external_id: 'af-301', kickoff: '2026-01-01T12:00:00.000Z' });
        const fake = createFakeDb({ matches: [match] });
        fixtureResults = [{ id: 301, status: 'FT', homeScore: 2, awayScore: 0, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 2, finalAwayScore: 0 }];

        const first = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });
        expect(first.settled).toBe(1);

        // Second run: row already has result, so selection should skip it.
        const second = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });
        expect(second.settled).toBe(0);
        expect(second.checked).toBe(0);

        const stored = fake.rows('matches')[0] as MatchRow & Record<string, unknown>;
        expect(stored.result).toBe('win');
        expect(stored.settled_by).toBe('auto');
    });

    it('never overwrites admin results', async () => {
        const adminWin = row({ id: '1', external_id: 'af-401', result: 'win', settled_by: 'admin', settle_reason: 'manual' });
        const fake = createFakeDb({ matches: [adminWin] });
        fixtureResults = [{ id: 401, status: 'FT', homeScore: 0, awayScore: 3, htHomeScore: 0, htAwayScore: 1, finalHomeScore: 0, finalAwayScore: 3 }];

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50, matchIds: ['1'] });

        expect(result.settled).toBe(0);
        const stored = fake.rows('matches')[0] as MatchRow & Record<string, unknown>;
        expect(stored.result).toBe('win');
        expect(stored.settled_by).toBe('admin');
        expect(stored.settle_reason).toBe('manual');
    });

    it('handles void statuses (PST, CANC, ABD, AWD, WO)', async () => {
        const statuses = ['PST', 'CANC', 'ABD', 'AWD', 'WO'];
        const matches = statuses.map((status, idx) => row({ id: String(idx + 1), external_id: `af-${500 + idx + 1}`, kickoff: '2026-01-01T12:00:00.000Z' }));
        const fake = createFakeDb({ matches });
        fixtureResults = statuses.map((status, idx) => ({
            id: 500 + idx + 1,
            status,
            homeScore: null,
            awayScore: null,
            htHomeScore: null,
            htAwayScore: null,
            finalHomeScore: null,
            finalAwayScore: null,
        }));

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });

        expect(result.settled).toBe(statuses.length);
        expect(result.void).toBe(statuses.length);
        for (const stored of fake.rows('matches') as Array<MatchRow & Record<string, unknown>>) {
            expect(stored.result).toBe('void');
            expect(stored.settled_by).toBe('auto');
            expect(stored.is_history).toBe(true);
        }
    });

    it('uses AI fallback only when the engine returns null', async () => {
        const engineGradable = row({ id: '1', external_id: 'af-601', ai_prediction: { prediction: 'Home Win', confidence: 0.8, reasoning: [], generatedAt: NOW } });
        const needsAi = row({
            id: '2',
            external_id: 'af-602',
            ai_prediction: { prediction: 'Mystery market', confidence: 0.2, reasoning: [], generatedAt: NOW },
        });
        const fake = createFakeDb({ matches: [engineGradable, needsAi] });
        fixtureResults = [
            { id: 601, status: 'FT', homeScore: 2, awayScore: 0, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 2, finalAwayScore: 0 },
            { id: 602, status: 'FT', homeScore: 2, awayScore: 0, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 2, finalAwayScore: 0 },
        ];
        const ai = stubAi({ outcome: 'won', reason: 'AI settled.', model: 'test-model' });

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50, aiClient: ai });

        expect(result.settled).toBe(2);
        expect(ai.calls).toHaveLength(1);
        expect(ai.calls[0].market).toContain('Mystery market');

        const rows = fake.rows('matches') as Array<MatchRow & Record<string, unknown>>;
        expect(rows.find((r) => r.id === '1')?.settled_by).toBe('auto');
        expect(rows.find((r) => r.id === '2')?.settled_by).toBe('ai');
    });

    it('marks matches as needs review when not final after kickoff+4h', async () => {
        const match = row({ id: '1', external_id: 'af-701', kickoff: '2026-01-01T10:00:00.000Z' }); // 5h ago
        const fake = createFakeDb({ matches: [match] });
        fixtureResults = [{ id: 701, status: 'NS', homeScore: null, awayScore: null, htHomeScore: null, htAwayScore: null, finalHomeScore: null, finalAwayScore: null }];

        const result = await settlePendingMatches({ db: fake.client, now: NOW, maxMatches: 50 });

        expect(result.settled).toBe(0);
        expect(result.needsReview).toBe(1);
        const stored = fake.rows('matches')[0] as MatchRow & Record<string, unknown>;
        expect(stored.needs_review).toBe(true);
        expect(String(stored.settle_reason)).toContain('Needs review');
    });
});
