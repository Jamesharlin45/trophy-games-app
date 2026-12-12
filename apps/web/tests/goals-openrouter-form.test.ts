import { describe, expect, it } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import { fetchOpenRouterGoalContext, normalizeOpenRouterMatches } from '../lib/goals/openrouter-form';
import { runGoalsPredictions } from '../lib/goals/run';
import type { GoalPick, GoalsModelOutput } from '../lib/goals/types';

const DATE = '2026-12-09';

function matchRow(index: number): Record<string, unknown> {
    return {
        id: `row-${index}`,
        external_id: `af-${100 + index}`,
        home_team: `Home ${index}`,
        away_team: `Away ${index}`,
        league: 'Test League',
        league_id: 39,
        kickoff: `${DATE}T${String(12 + index).padStart(2, '0')}:00:00.000Z`,
        match_date: DATE,
        status: 'NS',
        score: '',
        result: null,
        tier: 'unassigned',
        odds: null,
        trending: false,
        is_history: false,
        ai_prediction: null,
        details: null,
        home_team_id: 10 + index,
        away_team_id: 50 + index,
    };
}

function model(): GoalsModelOutput {
    return {
        home: { teamId: 10, venue: 'home', requested: 5, found: 5, goalsForAvg: 1.2, goalsAgainstAvg: 0.8, weightedGoalsFor: 1.3, weightedGoalsAgainst: 0.7, trend: 'up', trendDetail: 'ok', sequence: [] },
        away: { teamId: 50, venue: 'away', requested: 5, found: 5, goalsForAvg: 0.9, goalsAgainstAvg: 1.4, weightedGoalsFor: 0.8, weightedGoalsAgainst: 1.5, trend: 'down', trendDetail: 'ok', sequence: [] },
        leagueAverageGoals: 2.6,
        lambdaHome: 1.4,
        lambdaAway: 0.9,
        topScores: [
            { score: '1-0', homeGoals: 1, awayGoals: 0, probability: 0.14 },
            { score: '2-0', homeGoals: 2, awayGoals: 0, probability: 0.11 },
            { score: '1-1', homeGoals: 1, awayGoals: 1, probability: 0.1 },
            { score: '2-1', homeGoals: 2, awayGoals: 1, probability: 0.09 },
            { score: '0-0', homeGoals: 0, awayGoals: 0, probability: 0.08 },
        ],
        overUnder: [
            { line: 1.5, over: 0.62, under: 0.38 },
            { line: 2.5, over: 0.41, under: 0.59 },
            { line: 3.5, over: 0.22, under: 0.78 },
        ],
        picks: {
            correctScore: { market: 'correct_score', selection: '1-0', line: null, pick: 'Correct Score 1-0', probability: 0.14, confidence: 'low', confidenceScore: 42 },
            overUnder: { market: 'total_goals', selection: 'under', line: 2.5, pick: 'Under 2.5', probability: 0.59, confidence: 'medium', confidenceScore: 59 },
        },
        dixonColesRho: -0.05,
        reasoning: ['x'],
    };
}

describe('normalizeOpenRouterMatches', () => {
    it('normalizes and keeps last 5 oldest->newest venue matches', () => {
        const result = normalizeOpenRouterMatches([
            { date: '2026-12-05', opponent: 'A', goalsFor: 1, goalsAgainst: 0, score: '1-0', result: 'W', competition: 'L1' },
            { date: '2026-12-01', opponent: 'B', goalsFor: 2, goalsAgainst: 2, score: '2-2', result: 'D', competition: 'L1' },
            { date: '2026-12-06', opponent: 'C', goalsFor: 0, goalsAgainst: 1, score: '0-1', result: 'L', competition: 'L1' },
            { date: '2026-12-02', opponent: 'D', goalsFor: 3, goalsAgainst: 1, score: '3-1', result: 'W', competition: 'L1' },
            { date: '2026-12-03', opponent: 'E', goalsFor: 1, goalsAgainst: 1, score: '1-1', result: 'D', competition: 'L1' },
            { date: '2026-12-04', opponent: 'F', goalsFor: 2, goalsAgainst: 0, score: '2-0', result: 'W', competition: 'L1' },
        ], {
            teamId: 10, teamName: 'Home', venue: 'home', league: 'Test League', leagueId: 39,
            opponentName: 'Away', referenceDate: '2026-12-09T12:00:00Z', scope: 'all',
        });

        expect(result.complete).toBe(true);
        expect(result.matches).toHaveLength(5);
        expect(result.matches[0].opponent).toBe('D');
        expect(result.matches[4].opponent).toBe('C');
        expect(result.matches.every((m) => m.venue === 'home')).toBe(true);
    });
});

describe('fetchOpenRouterGoalContext', () => {
    it('returns a clear error when OPENROUTER_API_KEY is missing', async () => {
        const m = model();
        const result = await fetchOpenRouterGoalContext({
            home: { teamId: 10, teamName: 'Home', venue: 'home', league: 'L', leagueId: 1, opponentName: 'Away', referenceDate: DATE, scope: 'all' },
            away: { teamId: 20, teamName: 'Away', venue: 'away', league: 'L', leagueId: 1, opponentName: 'Home', referenceDate: DATE, scope: 'all' },
            needHomeForm: true,
            needAwayForm: false,
            model: m,
            correctScorePick: m.picks.correctScore as GoalPick,
            overUnderPick: m.picks.overUnder as GoalPick,
        }, { apiKey: '', fetchFn: (async () => { throw new Error('should not fetch'); }) as unknown as typeof fetch });

        expect(result.ok).toBe(false);
        expect(result.error).toContain('OPENROUTER_API_KEY');
    });

    it('parses OpenRouter JSON response and normalizes form + explanation', async () => {
        const m = model();
        const result = await fetchOpenRouterGoalContext({
            home: { teamId: 10, teamName: 'Home', venue: 'home', league: 'L', leagueId: 1, opponentName: 'Away', referenceDate: '2026-12-09T12:00:00Z', scope: 'all' },
            away: { teamId: 20, teamName: 'Away', venue: 'away', league: 'L', leagueId: 1, opponentName: 'Home', referenceDate: '2026-12-09T12:00:00Z', scope: 'all' },
            needHomeForm: true,
            needAwayForm: false,
            model: m,
            correctScorePick: m.picks.correctScore as GoalPick,
            overUnderPick: m.picks.overUnder as GoalPick,
        }, {
            apiKey: 'test-key',
            model: 'meta-llama/llama-3.3-70b-instruct:free',
            fetchFn: (async (_url: string, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string; plugins?: unknown[] };
                expect(body.model).toContain(':online');
                expect(Array.isArray(body.plugins)).toBe(true);
                return new Response(JSON.stringify({
                    choices: [{ message: { content: JSON.stringify({
                        homeMatches: [
                            { date: '2026-12-01', opponent: 'A', goalsFor: 2, goalsAgainst: 0, score: '2-0', result: 'W', competition: 'L' },
                            { date: '2026-12-02', opponent: 'B', goalsFor: 1, goalsAgainst: 1, score: '1-1', result: 'D', competition: 'L' },
                            { date: '2026-12-03', opponent: 'C', goalsFor: 1, goalsAgainst: 0, score: '1-0', result: 'W', competition: 'L' },
                            { date: '2026-12-04', opponent: 'D', goalsFor: 0, goalsAgainst: 0, score: '0-0', result: 'D', competition: 'L' },
                            { date: '2026-12-05', opponent: 'E', goalsFor: 3, goalsAgainst: 1, score: '3-1', result: 'W', competition: 'L' },
                        ],
                        awayMatches: [],
                        explanation: {
                            bestCorrectScore: '1-0',
                            bestOverUnder: { line: 2.5, selection: 'under' },
                            reasoning: ['Correct score 1-0 is primary.', 'Under 2.5 is secondary.', 'Form supports low scoring.'],
                            risk: 'medium',
                        },
                    }) } }],
                }), { status: 200 });
            }) as unknown as typeof fetch,
        });

        expect(result.ok).toBe(true);
        expect(result.homeMatches?.length).toBe(5);
        expect(result.awayMatches).toBeUndefined();
        expect(result.explanation?.used).toBe(true);
        expect(result.explanation?.bestCorrectScore).toBe('1-0');
        expect(result.explanation?.reasoning[0].toLowerCase()).toContain('correct score');
    });
});

describe('runGoalsPredictions with OpenRouter provider', () => {
    it('uses OpenRouter fallback, caches source openrouter, and keeps correct score primary', async () => {
        const rows = [matchRow(0)];
        const db = createFakeDb({ matches: rows });
        let calls = 0;

        const result = await runGoalsPredictions(
            db.client,
            { date: DATE, matchIds: [String(rows[0].external_id)], useAi: true, provider: 'openrouter' },
            {
                now: () => '2026-12-09T10:00:00.000Z',
                fetchOpenRouterContext: async (input) => {
                    calls += 1;
                    return {
                        ok: true,
                        model: 'meta-llama/llama-3.3-70b-instruct:free:online',
                        homeMatches: Array.from({ length: 5 }, (_, i) => ({ fixtureId: -(i + 1), date: `2026-12-0${i + 1}T12:00:00Z`, leagueId: 39, league: 'Test League', opponentId: null, opponent: `H${i}`, venue: 'home' as const, goalsFor: 2, goalsAgainst: 0, result: 'W' as const, score: '2-0' })),
                        awayMatches: Array.from({ length: 5 }, (_, i) => ({ fixtureId: -(i + 100), date: `2026-12-0${i + 1}T12:00:00Z`, leagueId: 39, league: 'Test League', opponentId: null, opponent: `A${i}`, venue: 'away' as const, goalsFor: 0, goalsAgainst: 1, result: 'L' as const, score: '0-1' })),
                        explanation: {
                            used: true,
                            fallback: false,
                            bestCorrectScore: input.correctScorePick.selection,
                            bestOverUnder: input.overUnderPick.line !== null && (input.overUnderPick.selection === 'over' || input.overUnderPick.selection === 'under') ? { line: input.overUnderPick.line, selection: input.overUnderPick.selection } : undefined,
                            reasoning: ['Correct score primary pick.', 'Under is secondary.', 'OpenRouter web search grounded the form.'],
                            risk: 'medium' as const,
                            model: 'meta-llama/llama-3.3-70b-instruct:free:online',
                        },
                    };
                },
            },
        );

        expect(calls).toBe(1);
        expect(result.sequenceSource).toBe('openrouter');
        const card = result.cards[0];
        expect(card.usedOpenRouterFallback).toBe(true);
        expect(card.usedGeminiFallback).toBe(false);
        expect(card.fallbackProvider).toBe('openrouter');
        expect(card.prediction?.picks.headline).toBe('correct_score');
        expect(card.prediction?.ai?.used).toBe(true);

        const cache = db.rows('team_recent_results') as Array<Record<string, unknown>>;
        expect(cache.length).toBe(2);
        expect(cache.every((row) => row.source === 'openrouter')).toBe(true);
    });
});
