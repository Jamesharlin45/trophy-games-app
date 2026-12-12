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

describe('runGoalsPredictions (DB cache + Gemini fallback, no API-Football)', () => {
    it('uses cached team form from DB and does not call API-Football/Gemini', async () => {
        const rows = Array.from({ length: 2 }, (_, index) => matchRow(index));
        const teamRecent = [] as Record<string, unknown>[];
        for (const row of rows) {
            for (const venue of ['home', 'away'] as const) {
                const teamId = venue === 'home' ? row.home_team_id : row.away_team_id;
                teamRecent.push({
                    id: `${teamId}-${venue}`,
                    team_id: teamId,
                    venue,
                    scope: 'all',
                    fixtures: Array.from({ length: 5 }, (_, i) => ({
                        fixtureId: i + 1,
                        date: `2026-12-0${i + 1}T12:00:00Z`,
                        leagueId: 39,
                        league: 'Test League',
                        opponentId: 99,
                        opponent: 'Opp',
                        venue,
                        goalsFor: 2,
                        goalsAgainst: 1,
                        result: 'W',
                        score: '2-1',
                    })),
                    complete: true,
                    fetched_at: '2026-12-09T00:00:00Z',
                    expires_at: '2026-12-10T00:00:00Z',
                    source: 'gemini',
                });
            }
        }
        const db = createFakeDb({ matches: rows, team_recent_results: teamRecent });
        let geminiCalls = 0;

        const result = await runGoalsPredictions(
            db.client,
            { date: DATE, matchIds: rows.map((row) => String(row.external_id)), useAi: false },
            {
                now: () => '2026-12-09T10:00:00.000Z',
                fetchGeminiContext: async () => {
                    geminiCalls += 1;
                    return { ok: true };
                },
            },
        );

        expect(geminiCalls).toBe(0);
        expect(result.cards).toHaveLength(2);
        expect(result.apiRequestsUsed).toBe(0);
        expect(result.requestEstimate).toBe(0);
        expect(result.sequenceSource === 'cache' || result.sequenceSource === 'gemini' || result.sequenceSource === 'mixed').toBe(true);
        expect(result.cards[0].prediction?.picks.headline).toBe('correct_score');
        expect(result.cards[0].prediction?.picks.correctScore.selection).toBeTruthy();
    });

    it('calls Gemini fallback when cache is missing and uses returned form', async () => {
        const rows = [matchRow(0)];
        const db = createFakeDb({ matches: rows });
        let geminiCalls = 0;

        const result = await runGoalsPredictions(
            db.client,
            { date: DATE, matchIds: [String(rows[0].external_id)], useAi: true },
            {
                now: () => '2026-12-09T10:00:00.000Z',
                fetchGeminiContext: async (input) => {
                    geminiCalls += 1;
                    return {
                        ok: true,
                        model: 'gemini-2.5-flash',
                        homeMatches: Array.from({ length: 5 }, (_, i) => ({
                            fixtureId: -(i + 1),
                            date: `2026-12-0${i + 1}T12:00:00Z`,
                            leagueId: 39,
                            league: 'Test League',
                            opponentId: null,
                            opponent: `H Opp ${i + 1}`,
                            venue: 'home' as const,
                            goalsFor: 2,
                            goalsAgainst: 0,
                            result: 'W' as const,
                            score: '2-0',
                        })),
                        awayMatches: Array.from({ length: 5 }, (_, i) => ({
                            fixtureId: -(i + 100),
                            date: `2026-12-0${i + 1}T12:00:00Z`,
                            leagueId: 39,
                            league: 'Test League',
                            opponentId: null,
                            opponent: `A Opp ${i + 1}`,
                            venue: 'away' as const,
                            goalsFor: 0,
                            goalsAgainst: 1,
                            result: 'L' as const,
                            score: '0-1',
                        })),
                        explanation: {
                            used: true,
                            fallback: false,
                            bestCorrectScore: input.correctScorePick.selection,
                            bestOverUnder: input.overUnderPick.line !== null && (input.overUnderPick.selection === 'over' || input.overUnderPick.selection === 'under')
                                ? { line: input.overUnderPick.line, selection: input.overUnderPick.selection }
                                : undefined,
                            reasoning: ['Primary: correct score is strongest.', 'Secondary: under fits away form.', 'Gemini web search grounded the form.'],
                            risk: 'medium' as const,
                            model: 'gemini-2.5-flash',
                        },
                    };
                },
            },
        );

        expect(geminiCalls).toBe(1);
        expect(result.apiRequestsUsed).toBe(0);
        expect(result.cards).toHaveLength(1);
        const card = result.cards[0];
        expect(card.usedGeminiFallback).toBe(true);
        expect(card.sequenceSource === 'gemini' || card.sequenceSource === 'mixed').toBe(true);
        expect(card.prediction?.picks.headline).toBe('correct_score');
        expect(card.prediction?.picks.correctScore.selection).toBeTruthy();
        expect(card.prediction?.model.home.found).toBe(5);
        expect(card.prediction?.model.away.found).toBe(5);
        expect(card.prediction?.ai?.used).toBe(true);
        expect(card.prediction?.ai?.reasoning[0].toLowerCase()).toContain('correct score');

        // Cached for reuse
        const cache = db.rows('team_recent_results') as Array<Record<string, unknown>>;
        expect(cache.length).toBe(2);
        expect(cache.every((row) => row.source === 'gemini')).toBe(true);
    });

    it('degrades gracefully when Gemini fails (no API-Football calls)', async () => {
        const rows = [matchRow(0)];
        const db = createFakeDb({ matches: rows });

        const result = await runGoalsPredictions(
            db.client,
            { date: DATE, matchIds: [String(rows[0].external_id)], useAi: true },
            {
                fetchGeminiContext: async () => ({ ok: false, error: 'Missing GEMINI_API_KEY for web-search fallback.' }),
            },
        );

        expect(result.apiRequestsUsed).toBe(0);
        expect(result.cards).toHaveLength(1);
        const card = result.cards[0];
        expect(card.usedGeminiFallback).toBe(true);
        expect(card.prediction).not.toBeNull();
        expect(card.prediction?.picks.correctScore.selection).toBeTruthy();
        expect(card.prediction?.ai?.used).toBe(false);
        expect(card.missingFields?.some((f) => f.includes('Gemini fallback failed') || f.includes('missing cached'))).toBe(true);
        expect(result.errors.some((e) => e.includes('GEMINI_API_KEY'))).toBe(true);
    });
});
