import { describe, expect, it } from 'bun:test';
import {
    buildGoalsModel,
    buildScoreGrid,
    correctScorePickFor,
    DIXON_COLES_RHO,
    MAX_GRID_GOALS,
    OVER_UNDER_LINES,
    overUnderPickFor,
    recencyWeight,
    type BuildGoalsModelInput,
} from '../lib/goals/model';
import type { GoalConfidence, TeamRecentMatch } from '../lib/goals/types';

let fixtureCounter = 0;

function recent(
    goalsFor: number,
    goalsAgainst: number,
    overrides: Partial<TeamRecentMatch> = {},
): TeamRecentMatch {
    fixtureCounter += 1;
    return {
        fixtureId: fixtureCounter,
        date: '2026-01-01T12:00:00.000Z',
        leagueId: 39,
        league: 'Test League',
        opponentId: 999,
        opponent: `Opponent ${fixtureCounter}`,
        venue: 'home',
        goalsFor,
        goalsAgainst,
        result: goalsFor > goalsAgainst ? 'W' : goalsFor < goalsAgainst ? 'L' : 'D',
        score: `${goalsFor}-${goalsAgainst}`,
        ...overrides,
    };
}

function sequence(venue: 'home' | 'away', goalsFor: number[], goalsAgainst: number[]): TeamRecentMatch[] {
    return goalsFor.map((value, index) => recent(value, goalsAgainst[index] ?? 0, { venue }));
}

function input(overrides: Partial<BuildGoalsModelInput> = {}): BuildGoalsModelInput {
    return {
        homeTeamId: 100,
        awayTeamId: 200,
        homeMatches: sequence('home', [1, 2, 0, 3, 2], [0, 1, 1, 0, 2]),
        awayMatches: sequence('away', [0, 1, 2, 1, 1], [1, 1, 1, 2, 1]),
        ...overrides,
    };
}

function gridTotal(grid: number[][]): number {
    return grid.reduce((sum, row) => sum + row.reduce((rowSum, value) => rowSum + value, 0), 0);
}

describe('recency weights', () => {
    it('weights the oldest match 1 and the newest match 5', () => {
        expect([0, 1, 2, 3, 4].map(recencyWeight)).toEqual([1, 2, 3, 4, 5]);
    });
});

describe('score grid', () => {
    it('normalises the 0..7 Poisson/Dixon-Coles grid so all probabilities sum to 1', () => {
        for (const [home, away, rho] of [
            [1.53, 1.07, DIXON_COLES_RHO],
            [0.2, 3.6, 0],
            [2.6, 1.3, DIXON_COLES_RHO],
            [0.01, 0.01, 0],
        ] as const) {
            const grid = buildScoreGrid(home, away, rho);
            expect(grid).toHaveLength(MAX_GRID_GOALS + 1);
            expect(grid.every((row) => row.length === MAX_GRID_GOALS + 1)).toBe(true);
            expect(gridTotal(grid)).toBeCloseTo(1, 10);
            expect(grid.flat().every((value) => value >= 0)).toBe(true);
        }
    });
});

describe('deterministic model', () => {
    it('computes the known recency-weighted averages and expected goals', () => {
        const model = buildGoalsModel(input());

        expect(model.home.weightedGoalsFor).toBe(1.8);
        expect(model.home.weightedGoalsAgainst).toBe(1);
        expect(model.away.weightedGoalsFor).toBe(1.13);
        expect(model.away.weightedGoalsAgainst).toBe(1.27);

        // lambdaHome = ((1.8 home scored + 1.27 away conceded) / 2)
        // lambdaAway = ((1.13 away scored + 1.0 home conceded) / 2)
        expect(model.lambdaHome).toBe(1.53);
        expect(model.lambdaAway).toBe(1.07);
        expect(model.leagueAverageGoals).toBe(2.6);
    });

    it('only exposes correct-score and over/under markets', () => {
        const model = buildGoalsModel(input());
        const markets = new Set([
            model.picks.correctScore.market,
            model.picks.overUnder.market,
            ...model.topScores.map(() => 'correct_score' as const),
            ...model.overUnder.map(() => 'total_goals' as const),
        ]);
        expect([...markets].sort()).toEqual(['correct_score', 'total_goals']);
        expect(model.picks.correctScore.market).toBe('correct_score');
        expect(model.picks.overUnder.market).toBe('total_goals');
    });

    it('returns five sorted correct-score candidates and the best one as the pick', () => {
        const model = buildGoalsModel(input());
        expect(model.topScores).toHaveLength(5);
        for (let index = 1; index < model.topScores.length; index += 1) {
            expect(model.topScores[index - 1].probability).toBeGreaterThanOrEqual(
                model.topScores[index].probability,
            );
        }
        expect(model.picks.correctScore.selection).toBe(model.topScores[0].score);
        expect(model.picks.correctScore.probability).toBe(model.topScores[0].probability);
        for (const score of model.topScores) {
            expect(score.probability).toBeGreaterThan(0);
            expect(score.probability).toBeLessThanOrEqual(1);
        }
    });

    it('returns over/under probabilities for 1.5, 2.5 and 3.5 that add up to 1', () => {
        const model = buildGoalsModel(input());
        expect(model.overUnder.map((entry) => entry.line)).toEqual([...OVER_UNDER_LINES]);
        for (const entry of model.overUnder) {
            expect(entry.over + entry.under).toBeCloseTo(1, 6);
            expect(entry.over).toBeGreaterThanOrEqual(0);
            expect(entry.under).toBeGreaterThanOrEqual(0);
        }
        // A higher line can only reduce the chance of going over.
        const overs = model.overUnder.map((entry) => entry.over);
        expect(overs[0]).toBeGreaterThan(overs[1]);
        expect(overs[1]).toBeGreaterThan(overs[2]);

        const pick = model.picks.overUnder;
        const selected = model.overUnder.find((entry) => entry.line === pick.line);
        expect(selected).toBeDefined();
        const expected = pick.selection === 'over' ? selected?.over : selected?.under;
        expect(pick.probability).toBe(expected ?? -1);
    });

    it('labels every pick with a valid confidence and 0-100 score', () => {
        const model = buildGoalsModel(input());
        const confidences: GoalConfidence[] = ['low', 'medium', 'high'];
        for (const pick of [model.picks.correctScore, model.picks.overUnder]) {
            expect(confidences).toContain(pick.confidence);
            expect(pick.confidenceScore).toBeGreaterThanOrEqual(20);
            expect(pick.confidenceScore).toBeLessThanOrEqual(96);
        }
    });

    it('reads the trend from the older and newer halves of both sequences', () => {
        const up = buildGoalsModel(input({
            homeMatches: sequence('home', [0, 0, 2, 2, 3], [1, 1, 1, 1, 1]),
        }));
        expect(up.home.trend).toBe('up');

        const down = buildGoalsModel(input({
            awayMatches: sequence('away', [3, 2, 2, 0, 0], [1, 1, 1, 1, 1]),
        }));
        expect(down.away.trend).toBe('down');

        const flat = buildGoalsModel(input({
            homeMatches: sequence('home', [1, 1, 1, 1, 1], [1, 1, 1, 1, 1]),
        }));
        expect(flat.home.trend).toBe('flat');
    });

    it('shrinks short samples towards the league average', () => {
        const empty = buildGoalsModel(input({ homeMatches: [], awayMatches: [] }));
        // Default league average 2.6 goals per match => 1.3 per team.
        expect(empty.lambdaHome).toBe(1.3);
        expect(empty.lambdaAway).toBe(1.3);
        expect(empty.home.found).toBe(0);
        expect(empty.away.found).toBe(0);

        const short = buildGoalsModel(input({
            homeMatches: sequence('home', [4], [0]),
            awayMatches: [],
        }));
        // Half of the sample weight keeps the value between the raw 4 goals
        // and the 1.3 league average.
        expect(short.lambdaHome).toBeGreaterThan(1.3);
        expect(short.lambdaHome).toBeLessThan(4);
        expect(short.home.found).toBe(1);
    });

    it('supports a plain Poisson grid when Dixon-Coles is disabled', () => {
        const model = buildGoalsModel(input({ dixonColes: false }));
        expect(model.dixonColesRho).toBe(0);
        const grid = buildScoreGrid(model.lambdaHome, model.lambdaAway, 0);
        expect(gridTotal(grid)).toBeCloseTo(1, 10);
    });
});

describe('AI candidate helpers', () => {
    it('only accepts scores from the top five candidates', () => {
        const model = buildGoalsModel(input());
        const candidate = model.topScores[2].score;
        const pick = correctScorePickFor(model, candidate);
        expect(pick?.selection).toBe(candidate);
        expect(pick?.market).toBe('correct_score');
        expect(correctScorePickFor(model, '9-9')).toBeNull();
    });

    it('only accepts exposed over/under lines', () => {
        const model = buildGoalsModel(input());
        const pick = overUnderPickFor(model, 2.5, 'under');
        expect(pick?.line).toBe(2.5);
        expect(pick?.selection).toBe('under');
        expect(pick?.market).toBe('total_goals');
        expect(overUnderPickFor(model, 4.5, 'over')).toBeNull();
    });
});
