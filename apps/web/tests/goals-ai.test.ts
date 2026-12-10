import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
    explainGoalsPrediction,
    validateGoalAiResponse,
    type GoalAiInput,
} from '../lib/goals/ai';
import { buildGoalsModel } from '../lib/goals/model';
import type { TeamRecentMatch } from '../lib/goals/types';

let originalKey: string | undefined;
let originalModel: string | undefined;
let counter = 0;

function match(venue: 'home' | 'away', goalsFor: number, goalsAgainst: number): TeamRecentMatch {
    counter += 1;
    return {
        fixtureId: counter,
        date: `2026-02-${String(counter).padStart(2, '0')}T12:00:00.000Z`,
        leagueId: 39,
        league: 'Test League',
        opponentId: 900,
        opponent: `Opponent ${counter}`,
        venue,
        goalsFor,
        goalsAgainst,
        result: goalsFor > goalsAgainst ? 'W' : goalsFor < goalsAgainst ? 'L' : 'D',
        score: `${goalsFor}-${goalsAgainst}`,
    };
}

beforeAll(() => {
    originalKey = process.env.DEEPSEEK_API_KEY;
    originalModel = process.env.DEEPSEEK_MODEL;
    delete process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_MODEL;
});

afterAll(() => {
    if (originalKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.DEEPSEEK_MODEL;
    else process.env.DEEPSEEK_MODEL = originalModel;
});

function model() {
    return buildGoalsModel({
        homeTeamId: 100,
        awayTeamId: 200,
        homeMatches: [
            match('home', 1, 0),
            match('home', 2, 1),
            match('home', 0, 0),
            match('home', 3, 1),
            match('home', 2, 2),
        ],
        awayMatches: [
            match('away', 0, 1),
            match('away', 1, 1),
            match('away', 2, 0),
            match('away', 1, 2),
            match('away', 1, 1),
        ],
    });
}

function aiInput(): GoalAiInput {
    const built = model();
    return {
        homeTeam: 'Home FC',
        awayTeam: 'Away FC',
        league: 'Test League',
        model: built,
        homeLast5: [
            match('home', 1, 0),
            match('home', 2, 1),
            match('home', 0, 0),
            match('home', 3, 1),
            match('home', 2, 2),
        ],
        awayLast5: [
            match('away', 0, 1),
            match('away', 1, 1),
            match('away', 2, 0),
            match('away', 1, 2),
            match('away', 1, 1),
        ],
    };
}

function candidates() {
    const built = model();
    return {
        scores: built.topScores.map((score) => score.score),
        lines: built.overUnder.map((entry) => entry.line),
    };
}

describe('validateGoalAiResponse', () => {
    it('accepts a strict response that stays inside the model candidates', () => {
        const set = candidates();
        const result = validateGoalAiResponse({
            bestCorrectScore: set.scores[0],
            bestOverUnder: { line: set.lines[1], selection: 'under' },
            reasoning: ['Home scores regularly.', 'Away concedes on the road.', 'Totals favour under.'],
            risk: 'low',
        }, set);

        expect(result.used).toBe(true);
        expect(result.fallback).toBe(false);
        expect(result.bestCorrectScore).toBe(set.scores[0]);
        expect(result.bestOverUnder).toEqual({ line: set.lines[1], selection: 'under' });
        expect(result.reasoning).toHaveLength(3);
        expect(result.risk).toBe('low');
    });

    it('rejects a score outside the top five candidates', () => {
        const set = candidates();
        const result = validateGoalAiResponse({
            bestCorrectScore: '9-9',
            bestOverUnder: { line: set.lines[0], selection: 'over' },
            reasoning: ['a', 'b', 'c'],
            risk: 'medium',
        }, set);
        expect(result.used).toBe(false);
        expect(result.fallback).toBe(true);
        expect(result.error).toContain('bestCorrectScore');
    });

    it('rejects an unexposed line, an invalid selection, the wrong number of reasoning lines and an unknown risk', () => {
        const set = candidates();
        for (const [overrides, expected] of [
            [{ bestOverUnder: { line: 4.5, selection: 'over' }, reasoning: ['a', 'b', 'c'], risk: 'low' }, 'line'],
            [{ bestOverUnder: { line: set.lines[0], selection: 'both' }, reasoning: ['a', 'b', 'c'], risk: 'low' }, 'selection'],
            [{ bestOverUnder: { line: set.lines[0], selection: 'over' }, reasoning: ['a', 'b'], risk: 'low' }, 'reasoning'],
            [{ bestOverUnder: { line: set.lines[0], selection: 'over' }, reasoning: ['a', 'b', 'c'], risk: 'certain' }, 'risk'],
        ] as const) {
            const result = validateGoalAiResponse({
                bestCorrectScore: set.scores[0],
                ...overrides,
            }, set);
            expect(result.used).toBe(false);
            expect(result.fallback).toBe(true);
            expect(result.error).toContain(expected);
        }
    });

    it('rejects a non-object payload', () => {
        const result = validateGoalAiResponse('not json', candidates());
        expect(result.used).toBe(false);
        expect(result.fallback).toBe(true);
        expect(result.error).toContain('not a JSON object');
    });
});

describe('explainGoalsPrediction', () => {
    it('falls back with a visible reason when no key is configured', async () => {
        const result = await explainGoalsPrediction(aiInput());
        expect(result.used).toBe(false);
        expect(result.fallback).toBe(true);
        expect(result.error).toContain('DEEPSEEK_API_KEY');
    });

    it('falls back when the provider throws', async () => {
        const result = await explainGoalsPrediction(aiInput(), {
            model: 'test-model',
            call: async () => {
                throw new Error('provider exploded');
            },
        });
        expect(result.used).toBe(false);
        expect(result.fallback).toBe(true);
        expect(result.error).toContain('provider exploded');
        expect(result.model).toBe('test-model');
    });

    it('falls back when the provider returns invalid JSON candidates', async () => {
        const set = candidates();
        const result = await explainGoalsPrediction(aiInput(), {
            model: 'test-model',
            call: async () => ({
                bestCorrectScore: '8-8',
                bestOverUnder: { line: set.lines[0], selection: 'over' },
                reasoning: ['a', 'b', 'c'],
                risk: 'low',
            }),
        });
        expect(result.used).toBe(false);
        expect(result.fallback).toBe(true);
        expect(result.error).toContain('bestCorrectScore');
    });

    it('uses a valid AI choice', async () => {
        const set = candidates();
        const result = await explainGoalsPrediction(aiInput(), {
            model: 'test-model',
            call: async () => ({
                bestCorrectScore: set.scores[1],
                bestOverUnder: { line: set.lines[2], selection: 'over' },
                reasoning: ['Home form is steady.', 'Away defence leaks goals.', 'The model favours goals.'],
                risk: 'high',
            }),
        });
        expect(result.used).toBe(true);
        expect(result.fallback).toBe(false);
        expect(result.bestCorrectScore).toBe(set.scores[1]);
        expect(result.bestOverUnder).toEqual({ line: set.lines[2], selection: 'over' });
        expect(result.risk).toBe('high');
        expect(result.reasoning).toHaveLength(3);
    });
});
