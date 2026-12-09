import { describe, expect, it } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import {
    buildPredictionSequence,
    formLetters,
    leagueAverageFromPrediction,
} from '../lib/goals/prediction-source';
import { runGoalsPredictions } from '../lib/goals/run';
import type { ApiFixturePredictionResult } from '../lib/api-football-predictions';
import type { TeamRecentResults } from '../lib/goals/types';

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

function successfulPrediction(): ApiFixturePredictionResult {
    return {
        ok: true,
        prediction: {
            form: { home: 'WWDLW', away: 'LDLWW' },
            leagueGoals: {
                home: { for: 1.8, against: 1.1 },
                away: { for: 1.2, against: 1.6 },
            },
        },
    };
}

function emptyRecent(venue: 'home' | 'away', apiRequests: number, overrides: Partial<TeamRecentResults> = {}): TeamRecentResults {
    return {
        teamId: 1,
        venue,
        scope: 'all',
        matches: [],
        complete: false,
        found: 0,
        requested: 5,
        source: 'api',
        apiRequests,
        ...overrides,
    };
}

describe('prediction-source', () => {
    it('reads the form string most-recent-first and reverses it for the model', () => {
        expect(formLetters('WWDLW')).toEqual(['W', 'L', 'D', 'W', 'W']);
        expect(formLetters('WXDL')).toEqual(['L', 'D', 'W']);
        expect(formLetters(undefined)).toEqual([]);
    });

    it('builds five estimated matches that keep the result order', () => {
        const sequence = buildPredictionSequence({
            teamId: 10,
            venue: 'home',
            referenceDate: `${DATE}T18:00:00.000Z`,
            form: 'WWDLW',
            goalsForAverage: 2,
            goalsAgainstAverage: 1,
            leagueId: 39,
            league: 'Test League',
            opponent: 'Away FC',
        });

        expect(sequence.missingFields).toEqual([]);
        expect(sequence.matches).toHaveLength(5);
        expect(sequence.matches.map((match) => match.result)).toEqual(['W', 'L', 'D', 'W', 'W']);
        expect(sequence.matches.every((match) => match.estimated === true)).toBe(true);
        expect(sequence.matches.every((match) => match.venue === 'home')).toBe(true);
        expect(sequence.matches[0].date < sequence.matches[4].date).toBe(true);
        expect(Date.parse(sequence.matches[4].date)).toBe(
            Date.parse(`${DATE}T18:00:00.000Z`) - 24 * 60 * 60 * 1000,
        );
        // A win can never be stored with a draw/loss score.
        const win = sequence.matches[0];
        expect(win.goalsFor).toBeGreaterThan(win.goalsAgainst);
    });

    it('reports missing fields instead of inventing a sequence', () => {
        const sequence = buildPredictionSequence({
            teamId: 10,
            venue: 'away',
            referenceDate: `${DATE}T18:00:00.000Z`,
        });

        expect(sequence.matches).toEqual([]);
        expect(sequence.missingFields).toContain('away last_5.form');
        expect(sequence.missingFields).toContain('away league.goals.for.average');
        expect(sequence.missingFields).toContain('away league.goals.against.average');
    });

    it('derives a league average only from reported goal averages', () => {
        expect(leagueAverageFromPrediction({
            leagueGoals: {
                home: { for: 1.5, against: 1 },
                away: { for: 1, against: 2 },
            },
        })).toBe(2.75);
        expect(leagueAverageFromPrediction({ leagueGoals: { home: { for: 1.5 } } })).toBe(undefined);
        expect(leagueAverageFromPrediction(undefined)).toBe(undefined);
    });
});

describe('runGoalsPredictions request estimate', () => {
    it('uses one prediction request per selected match and never exceeds the estimate', async () => {
        const rows = Array.from({ length: 5 }, (_, index) => matchRow(index));
        const db = createFakeDb({ matches: rows });
        const requested: number[] = [];

        const result = await runGoalsPredictions(
            db.client,
            { date: DATE, matchIds: rows.map((row) => String(row.external_id)), useAi: false },
            {
                fetchPrediction: async (fixtureId) => {
                    requested.push(fixtureId);
                    return successfulPrediction();
                },
            },
        );

        expect(requested).toHaveLength(3);
        expect(result.cards).toHaveLength(3);
        expect(result.sequenceSource).toBe('predictions');
        expect(result.requestEstimate).toBe(3);
        expect(result.apiRequestsUsed).toBeLessThanOrEqual(result.requestEstimate);
        expect(result.apiRequestsUsed).toBe(3);
    });

    it('uses one prediction request and stops when the gateway refuses', async () => {
        const rows = Array.from({ length: 3 }, (_, index) => matchRow(index));
        const db = createFakeDb({ matches: rows });
        const requested: number[] = [];

        const result = await runGoalsPredictions(
            db.client,
            { date: DATE, matchIds: rows.map((row) => String(row.external_id)), useAi: false },
            {
                fetchPrediction: async (fixtureId) => {
                    requested.push(fixtureId);
                    return { ok: false, error: 'Daily cap reached', budgetStopped: true };
                },
            },
        );

        expect(requested).toHaveLength(1);
        expect(result.cards).toHaveLength(1);
        expect(result.cards[0].prediction).toBeNull();
        expect(result.budgetStopped).toBeDefined();
        expect(result.apiRequestsUsed).toBe(1);
        expect(result.apiRequestsUsed).toBeLessThanOrEqual(result.requestEstimate);
    });

    it('uses two requests per match only in exact mode and stops on refusal', async () => {
        const rows = Array.from({ length: 3 }, (_, index) => matchRow(index));
        const db = createFakeDb({ matches: rows });
        const requested: Array<'home' | 'away'> = [];

        const result = await runGoalsPredictions(
            db.client,
            {
                date: DATE,
                matchIds: rows.map((row) => String(row.external_id)),
                useAi: false,
                exactSequences: true,
            },
            {
                loadRecentResults: async (_db, input) => {
                    requested.push(input.venue);
                    return emptyRecent(input.venue, 1, {
                        refused: true,
                        budgetStopped: 'Gateway paused',
                    });
                },
            },
        );

        // The first team's refusal stops the run before the away attempt.
        expect(requested).toEqual(['home']);
        expect(result.cards).toHaveLength(1);
        expect(result.sequenceSource).toBe('exact');
        expect(result.requestEstimate).toBe(6);
        expect(result.apiRequestsUsed).toBe(1);
        expect(result.apiRequestsUsed).toBeLessThanOrEqual(result.requestEstimate);
    });

    it('accounts for two requests per match when exact mode succeeds', async () => {
        const rows = Array.from({ length: 3 }, (_, index) => matchRow(index));
        const db = createFakeDb({ matches: rows });
        let loadCalls = 0;

        const result = await runGoalsPredictions(
            db.client,
            {
                date: DATE,
                matchIds: rows.map((row) => String(row.external_id)),
                useAi: false,
                exactSequences: true,
            },
            {
                loadRecentResults: async (_db, input) => {
                    loadCalls += 1;
                    return emptyRecent(input.venue, 1);
                },
            },
        );

        expect(loadCalls).toBe(6);
        expect(result.requestEstimate).toBe(6);
        expect(result.apiRequestsUsed).toBe(6);
        expect(result.apiRequestsUsed).toBeLessThanOrEqual(result.requestEstimate);
    });
});
