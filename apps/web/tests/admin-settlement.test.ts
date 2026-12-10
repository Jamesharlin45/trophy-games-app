import { afterAll, describe, expect, it, mock } from 'bun:test';
import {
    SettlementAiFatalError,
    type SettlementAiClient,
    type SettlementAiRequest,
    type SettlementAiResult,
} from '../lib/settlement-ai';
import type { MatchRow } from '../lib/db/types';
import type { SettlementDecision } from '../lib/settlement';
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

// Keep every api-football export present: bun's mock.module is process-global,
// so an incomplete mock breaks unrelated test files when test order changes.
mock.module('../lib/api-football', () => ({
    ApiFootballError,
    getApiFootballKey: () => 'test-key',
    fetchFixtureResults: mock(async (_ids: number[]) => fixtureResults),
    getRateLimitRemaining: mock(() => remainingBudget),
    fetchFixtures: mock(async (_date: string) => []),
    fetchFixturesDetailed: mock(async (_date: string) => ({ fixtures: [], rateLimitRemaining: null })),
    searchTeamLogo: mock(async (_name: string) => null),
    extractApiFootballErrors: () => [] as string[],
    readApiFootballResponse: mock(async () => ({})),
    TEAM_SEARCH_MIN_REMAINING: 15,
}));

// Bun module mocks are process-global; restore them when this file finishes
// so later test files observe the real modules.
afterAll(() => {
    mock.restore();
});

const {
    createSettlementBudget,
    decideSettlement,
    prepareSettlement,
    settlePendingMatches,
    settleSelectedMatches,
    settlementUpdates,
    scoresFromRow,
} = await import('../lib/settlement');

function row(overrides: Partial<MatchRow> & { id: string }): MatchRow & Record<string, unknown> {
    return {
        external_id: `ext-${overrides.id}`,
        home_team: 'Arsenal',
        away_team: 'Chelsea',
        league: 'Premier League',
        kickoff: '2026-01-01T12:00:00.000Z',
        score: '2-1',
        status: 'Finished',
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

interface StubClient extends SettlementAiClient {
    calls: SettlementAiRequest[];
}

function stubClient(answer: SettlementAiResult | (() => Promise<SettlementAiResult>)): StubClient {
    const calls: SettlementAiRequest[] = [];
    return {
        calls,
        async settle(request: SettlementAiRequest): Promise<SettlementAiResult> {
            calls.push(request);
            return typeof answer === 'function' ? answer() : answer;
        },
    };
}

describe('settleSelectedMatches', () => {
    it('settles with the deterministic engine first', async () => {
        const match = row({ id: 'm1' });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: null, reason: 'should not be called', model: 'test' });

        const summary = await settleSelectedMatches(fake.client, ['m1'], {
            aiClient: ai,
            budget: createSettlementBudget(15),
            now: '2026-01-02T00:00:00.000Z',
        });

        expect(summary.settled).toBe(1);
        expect(summary.won).toBe(1);
        expect(summary.aiUsed).toBe(0);
        expect(ai.calls).toHaveLength(0);
        const stored = fake.rows('matches')[0];
        expect(stored.result).toBe('win');
        expect(stored.settled_by).toBe('auto');
        expect(stored.is_history).toBe(true);
        expect(String(stored.settle_reason)).toContain('home');
    });

    it('falls back to the AI when the engine cannot grade', async () => {
        const match = row({
            id: 'm2',
            ai_prediction: {
                prediction: 'Correct Score',
                confidence: 0.5,
                reasoning: [],
                generatedAt: '2026-01-01T00:00:00.000Z',
            },
        });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: 'won', reason: 'Exact score matched.', model: 'deepseek-chat' });

        const summary = await settleSelectedMatches(fake.client, ['m2'], {
            aiClient: ai,
            budget: createSettlementBudget(15),
        });

        expect(summary.settled).toBe(1);
        expect(summary.aiUsed).toBe(1);
        expect(ai.calls).toHaveLength(1);
        const stored = fake.rows('matches')[0];
        expect(stored.settled_by).toBe('ai');
        expect(stored.result).toBe('win');
        expect(stored.settle_reason).toBe('Exact score matched.');
        const details = stored.details as Record<string, unknown>;
        expect((details.settlement as Record<string, unknown>).source).toBe('ai');
    });

    it('mode "ai" asks DeepSeek even when the engine could grade', async () => {
        const match = row({ id: 'm3' });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: 'lost', reason: 'AI disagreed.', model: 'deepseek-chat' });

        const summary = await settleSelectedMatches(fake.client, ['m3'], {
            mode: 'ai',
            aiClient: ai,
            budget: createSettlementBudget(15),
        });

        expect(summary.settled).toBe(1);
        expect(summary.lost).toBe(1);
        const stored = fake.rows('matches')[0];
        expect(stored.result).toBe('lose');
        expect(stored.settled_by).toBe('ai');
    });

    it('keeps corners pending without fixture statistics, even in AI mode', async () => {
        const match = row({
            id: 'm-stats',
            ai_prediction: {
                prediction: 'Corners Over 9.5',
                confidence: 0.6,
                reasoning: [],
                generatedAt: '2026-01-01T00:00:00.000Z',
            },
        });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: 'won', reason: 'AI guessed corners.', model: 'deepseek-chat' });

        const summary = await settleSelectedMatches(fake.client, ['m-stats'], {
            mode: 'ai',
            aiClient: ai,
            budget: createSettlementBudget(15),
        });

        expect(summary.settled).toBe(0);
        expect(summary.pending).toHaveLength(1);
        expect(summary.pending[0]?.reason).toContain('corner statistics unavailable');
        expect(ai.calls).toHaveLength(0);
        expect(fake.rows('matches')[0]?.result).toBeNull();
    });

    it('never overwrites an admin settlement', async () => {
        const match = row({ id: 'm4', result: 'win', settled_by: 'admin', settle_reason: 'manual' });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: 'lost', reason: 'should not run', model: 'test' });

        const summary = await settleSelectedMatches(fake.client, ['m4'], {
            aiClient: ai,
            budget: createSettlementBudget(15),
        });

        expect(summary.skipped).toBe(1);
        expect(summary.settled).toBe(0);
        expect(ai.calls).toHaveLength(0);
        const stored = fake.rows('matches')[0];
        expect(stored.result).toBe('win');
        expect(stored.settled_by).toBe('admin');
    });

    it('overwrites an admin settlement only when forced', async () => {
        const match = row({ id: 'm5', result: 'win', settled_by: 'admin' });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: 'lost', reason: 'Re-graded.', model: 'test' });

        const summary = await settleSelectedMatches(fake.client, ['m5'], {
            mode: 'ai',
            force: true,
            aiClient: ai,
            budget: createSettlementBudget(15),
        });

        expect(summary.settled).toBe(1);
        const stored = fake.rows('matches')[0];
        expect(stored.result).toBe('lose');
        expect(stored.settled_by).toBe('ai');
    });

    it('resolves rows by external id as well as row id', async () => {
        const match = row({ id: 'm6', external_id: 'af-999' });
        const fake = createFakeDb({ matches: [match] });
        const summary = await settleSelectedMatches(fake.client, ['af-999'], {
            aiClient: null,
            budget: createSettlementBudget(15),
        });
        expect(summary.found).toBe(1);
        expect(summary.settled).toBe(1);
    });

    it('voids a pick for a cancelled fixture', async () => {
        const match = row({ id: 'm7' });
        const fake = createFakeDb({ matches: [match] });
        const summary = await settleSelectedMatches(fake.client, ['m7'], {
            voidReason: 'Postponed',
            aiClient: null,
            budget: createSettlementBudget(15),
        });
        expect(summary.void).toBe(1);
        const stored = fake.rows('matches')[0];
        expect(stored.result).toBe('void');
        expect(stored.settle_reason).toBe('fixture status Postponed');
    });

    it('leaves an ungradable pick pending when AI is disabled', async () => {
        const match = row({
            id: 'm8',
            ai_prediction: { prediction: 'Mystery market', confidence: 0.2, reasoning: [], generatedAt: '2026-01-01T00:00:00.000Z' },
        });
        const fake = createFakeDb({ matches: [match] });
        const summary = await settleSelectedMatches(fake.client, ['m8'], {
            useAi: false,
            budget: createSettlementBudget(15),
        });
        expect(summary.settled).toBe(0);
        expect(summary.pending).toHaveLength(1);
        expect(summary.pending[0].reason).toContain('not recognised');
        expect(fake.rows('matches')[0].result).toBeNull();
    });

    it('leaves a pick pending when the AI answers unknown', async () => {
        const match = row({
            id: 'm9',
            ai_prediction: { prediction: 'Mystery market', confidence: 0.2, reasoning: [], generatedAt: '2026-01-01T00:00:00.000Z' },
        });
        const fake = createFakeDb({ matches: [match] });
        const ai = stubClient({ outcome: null, reason: 'Not enough data.', model: 'test' });
        const summary = await settleSelectedMatches(fake.client, ['m9'], {
            aiClient: ai,
            budget: createSettlementBudget(15),
        });
        expect(summary.settled).toBe(0);
        expect(summary.pending[0].reason).toBe('Not enough data.');
        expect(fake.rows('matches')[0].result).toBeNull();
    });

    it('stops after the AI budget is exhausted', async () => {
        const ungradable = { prediction: 'Mystery market', confidence: 0.2, reasoning: [], generatedAt: '2026-01-01T00:00:00.000Z' };
        const fake = createFakeDb({
            matches: [row({ id: 'b1', ai_prediction: ungradable }), row({ id: 'b2', ai_prediction: ungradable })],
        });
        const ai = stubClient({ outcome: 'won', reason: 'Settled.', model: 'test' });
        const budget = createSettlementBudget(1);

        const summary = await settleSelectedMatches(fake.client, ['b1', 'b2'], { aiClient: ai, budget });

        expect(ai.calls).toHaveLength(1);
        expect(summary.settled).toBe(1);
        expect(summary.skipped).toBe(1);
        expect(summary.pending[0].reason).toContain('budget');
    });

    it('stops the whole run on a fatal AI error (401)', async () => {
        const ungradable = { prediction: 'Mystery market', confidence: 0.2, reasoning: [], generatedAt: '2026-01-01T00:00:00.000Z' };
        const fake = createFakeDb({
            matches: [row({ id: 'f1', ai_prediction: ungradable }), row({ id: 'f2', ai_prediction: ungradable })],
        });
        const calls: SettlementAiRequest[] = [];
        const ai: SettlementAiClient = {
            async settle(request) {
                calls.push(request);
                throw new SettlementAiFatalError('AI settlement stopped (HTTP 401)', 401);
            },
        };
        const budget = createSettlementBudget(15);

        const summary = await settleSelectedMatches(fake.client, ['f1', 'f2'], { aiClient: ai, budget });

        expect(calls).toHaveLength(1);
        expect(summary.settled).toBe(0);
        expect(summary.aiStopped).toContain('401');
        expect(summary.pending[1].reason).toContain('401');
    });
});

describe('settlePendingMatches (legacy compatibility)', () => {
    it('settles eligible pending matches via API-Football results', async () => {
        fixtureResults = [
            { id: 101, status: 'FT', homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0, finalHomeScore: 2, finalAwayScore: 1 },
            { id: 102, status: 'FT', homeScore: 1, awayScore: 1, htHomeScore: 0, htAwayScore: 0, finalHomeScore: 1, finalAwayScore: 1 },
        ];
        remainingBudget = 100;
        const fake = createFakeDb({
            matches: [
                row({ id: 'p1', external_id: 'af-101', tier: 'vip', kickoff: '2026-01-01T12:00:00.000Z' }),
                row({ id: 'p2', external_id: 'af-102', tier: 'paid', kickoff: '2026-01-01T12:00:00.000Z', ai_prediction: { prediction: 'Draw', confidence: 0.5, reasoning: [], generatedAt: '2026-01-01T00:00:00.000Z' } }),
                row({ id: 'p3', external_id: 'af-103', tier: 'free', result: 'win', settled_by: 'auto', kickoff: '2026-01-01T12:00:00.000Z' }),
                row({ id: 'p4', external_id: 'af-104', tier: 'unassigned', kickoff: '2026-01-01T12:00:00.000Z' }),
            ],
        });

        const summary = await settlePendingMatches(fake.client, { aiClient: null }, 50);

        expect(summary.found).toBe(2);
        expect(summary.settled).toBe(2);
        expect(summary.won).toBe(2);
        expect(summary.void).toBe(0);
        const rows = fake.rows('matches') as Array<MatchRow & Record<string, unknown>>;
        expect(rows.find((r) => r.id === 'p1')?.result).toBe('win');
        expect(rows.find((r) => r.id === 'p2')?.result).toBe('win');
    });

    it('does not touch admin-settled rows', async () => {
        fixtureResults = [];
        remainingBudget = 100;
        const fake = createFakeDb({
            matches: [row({ id: 'p6', external_id: 'af-106', tier: 'vip', result: 'win', settled_by: 'admin', kickoff: '2026-01-01T12:00:00.000Z' })],
        });
        const summary = await settlePendingMatches(fake.client, { useAi: false }, 50);
        expect(summary.found).toBe(0);
        expect(summary.settled).toBe(0);
    });
});

describe('decision and update building', () => {
    it('builds audit columns and the details.settlement snapshot', () => {
        const match = row({ id: 'd1' });
        const scores = scoresFromRow(match);
        const decision: SettlementDecision = {
            outcome: 'won',
            source: 'ai',
            reason: 'AI reason.',
            market: 'Correct Score 2-1',
            model: 'deepseek-chat',
        };
        const updates = settlementUpdates(match, decision, scores, { now: '2026-01-02T00:00:00.000Z' });
        expect(updates).not.toBeNull();
        expect(updates!.result).toBe('win');
        expect(updates!.settled_by).toBe('ai');
        expect(updates!.settle_reason).toBe('AI reason.');
        expect(updates!.settled_at).toBe('2026-01-02T00:00:00.000Z');
        const details = updates!.details as Record<string, unknown>;
        const settlement = details.settlement as Record<string, unknown>;
        expect(settlement.outcome).toBe('won');
        expect(settlement.homeScore).toBe(2);
        expect(settlement.awayScore).toBe(1);
        expect(settlement.settledAt).toBe('2026-01-02T00:00:00.000Z');
        expect(settlement.model).toBe('deepseek-chat');
    });

    it('returns null updates for a pending decision', () => {
        const match = row({ id: 'd2' });
        const updates = settlementUpdates(
            match,
            { outcome: null, source: 'none', reason: 'Cannot grade.', market: 'x' },
            scoresFromRow(match),
        );
        expect(updates).toBe(null);
    });

    it('forces the admin source for manual settlements', async () => {
        const match = row({ id: 'd3', result: null });
        const applied = await prepareSettlement(
            match,
            scoresFromRow(match),
            { useAi: false },
            'admin',
        );
        expect(applied).not.toBeNull();
        expect(applied!.updates.settled_by).toBe('admin');
    });

    it('reads half-time scores from details', async () => {
        const match = row({
            id: 'd4',
            score: '2-1',
            details: { htHomeScore: 1, htAwayScore: 0 },
            ai_prediction: {
                prediction: 'First Half Home Win',
                confidence: 0.6,
                reasoning: [],
                generatedAt: '2026-01-01T00:00:00.000Z',
            },
        });
        const decision = await decideSettlement(match, scoresFromRow(match), { useAi: false });
        expect(decision.outcome).toBe('won');
        expect(decision.source).toBe('auto');
    });
});
