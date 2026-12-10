/**
 * Deterministic correct-score / over-under model for the Goals Predictor.
 *
 * Inputs are each team's last five finished matches at the relevant venue
 * (home team: home matches, away team: away matches), oldest first. The model
 * is intentionally transparent: recency weights, a home/away blend for each
 * expected-goals value, shrinkage to a league average when the sample is
 * short, and a Poisson grid (with an optional Dixon-Coles low-score
 * adjustment). No network or database access happens here.
 */

import type {
    GoalConfidence,
    GoalPick,
    GoalsModelOutput,
    OverUnderProbability,
    ScoreProbability,
    TeamFormSummary,
    TeamRecentMatch,
} from './types';

/** Maximum goals per side in the probability grid. */
export const MAX_GRID_GOALS = 7;
/** Over/under lines exposed by the admin page. */
export const OVER_UNDER_LINES = [1.5, 2.5, 3.5] as const;
/** Total goals per match used when a sample is empty/short. */
export const DEFAULT_LEAGUE_AVERAGE_GOALS = 2.6;
/** Dixon-Coles low-score dependency. Small negative value is conventional. */
export const DIXON_COLES_RHO = -0.05;

const REQUESTED_GAMES = 5;

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function round(value: number, digits = 4): number {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

/** Recency weight for a game at `index` (oldest first): 1, 2, 3, 4, 5. */
export function recencyWeight(index: number): number {
    return index + 1;
}

function weightedAverage(
    matches: readonly TeamRecentMatch[],
    valueOf: (match: TeamRecentMatch) => number,
): number {
    if (matches.length === 0) return 0;
    let numerator = 0;
    let denominator = 0;
    matches.forEach((match, index) => {
        const weight = recencyWeight(index);
        numerator += valueOf(match) * weight;
        denominator += weight;
    });
    return denominator > 0 ? numerator / denominator : 0;
}

function simpleAverage(matches: readonly TeamRecentMatch[], valueOf: (match: TeamRecentMatch) => number): number {
    if (matches.length === 0) return 0;
    return matches.reduce((sum, match) => sum + valueOf(match), 0) / matches.length;
}

function resultLetter(goalsFor: number, goalsAgainst: number): 'W' | 'D' | 'L' {
    if (goalsFor > goalsAgainst) return 'W';
    if (goalsFor < goalsAgainst) return 'L';
    return 'D';
}

/** Compare the older and newer halves of the sequence to label the trend. */
function trendOf(matches: readonly TeamRecentMatch[]): { trend: 'up' | 'down' | 'flat'; detail: string } {
    if (matches.length < 2) {
        return { trend: 'flat', detail: 'Not enough matches to read a trend' };
    }
    const split = Math.max(1, Math.floor(matches.length / 2));
    const older = matches.slice(0, split);
    const newer = matches.slice(split);
    const olderAverage = simpleAverage(older, (match) => match.goalsFor);
    const newerAverage = simpleAverage(newer, (match) => match.goalsFor);
    const difference = newerAverage - olderAverage;
    const trend = difference > 0.25 ? 'up' : difference < -0.25 ? 'down' : 'flat';
    return {
        trend,
        detail: `${round(olderAverage, 2)} → ${round(newerAverage, 2)} goals/game`,
    };
}

function sequenceLine(matches: readonly TeamRecentMatch[]): string {
    if (matches.length === 0) return 'no qualifying matches';
    return matches
        .map((match) => `${match.score} ${match.result === 'W' ? 'W' : match.result === 'L' ? 'L' : 'D'} vs ${match.opponent}`)
        .join(', ');
}

function summarizeTeam(
    matches: readonly TeamRecentMatch[],
    teamId: number,
    venue: 'home' | 'away',
): TeamFormSummary {
    const trend = trendOf(matches);
    return {
        teamId,
        venue,
        found: matches.length,
        requested: REQUESTED_GAMES,
        goalsForAvg: round(simpleAverage(matches, (match) => match.goalsFor), 2),
        goalsAgainstAvg: round(simpleAverage(matches, (match) => match.goalsAgainst), 2),
        weightedGoalsFor: round(weightedAverage(matches, (match) => match.goalsFor), 2),
        weightedGoalsAgainst: round(weightedAverage(matches, (match) => match.goalsAgainst), 2),
        trend: trend.trend,
        trendDetail: trend.detail,
        sequence: matches.map((match) => sequenceLine([match])),
    };
}

/** Factorial table for the 0..MAX_GRID_GOALS Poisson values. */
const FACTORIALS: number[] = (() => {
    const values = [1];
    for (let i = 1; i <= MAX_GRID_GOALS; i += 1) values.push(values[i - 1] * i);
    return values;
})();

function poisson(k: number, lambda: number): number {
    return (Math.exp(-lambda) * lambda ** k) / FACTORIALS[k];
}

/** Dixon-Coles tau adjustment for the 0-0, 0-1, 1-0 and 1-1 cells. */
function dixonColesTau(home: number, away: number, lambdaHome: number, lambdaAway: number, rho: number): number {
    if (home === 0 && away === 0) return 1 - lambdaHome * lambdaAway * rho;
    if (home === 0 && away === 1) return 1 + lambdaHome * rho;
    if (home === 1 && away === 0) return 1 + lambdaAway * rho;
    if (home === 1 && away === 1) return 1 - rho;
    return 1;
}

/** Build the normalised score grid. Exported so the tests can assert that the
 * truncated Poisson/Dixon-Coles grid sums to exactly 1. */
export function buildScoreGrid(lambdaHome: number, lambdaAway: number, rho: number): number[][] {
    const grid: number[][] = [];
    let total = 0;
    for (let home = 0; home <= MAX_GRID_GOALS; home += 1) {
        const row: number[] = [];
        for (let away = 0; away <= MAX_GRID_GOALS; away += 1) {
            const probability = poisson(home, lambdaHome) * poisson(away, lambdaAway)
                * dixonColesTau(home, away, lambdaHome, lambdaAway, rho);
            const safe = Number.isFinite(probability) && probability > 0 ? probability : 0;
            row.push(safe);
            total += safe;
        }
        grid.push(row);
    }
    // A truncated grid is renormalised so every probability column sums to 1.
    if (total > 0) {
        for (let home = 0; home < grid.length; home += 1) {
            for (let away = 0; away < grid[home].length; away += 1) {
                grid[home][away] /= total;
            }
        }
    }
    return grid;
}

function topScores(grid: number[][], count = 5): ScoreProbability[] {
    const scores: ScoreProbability[] = [];
    for (let home = 0; home < grid.length; home += 1) {
        for (let away = 0; away < grid[home].length; away += 1) {
            scores.push({
                score: `${home}-${away}`,
                home,
                away,
                probability: grid[home][away],
            });
        }
    }
    return scores
        .sort((a, b) => b.probability - a.probability || a.home - b.home || a.away - b.away)
        .slice(0, count);
}

function overUnderTable(grid: number[][]): OverUnderProbability[] {
    const totalProbability = grid.reduce((sum, row) => sum + row.reduce((rowSum, value) => rowSum + value, 0), 0);
    return OVER_UNDER_LINES.map((line) => {
        let over = 0;
        for (let home = 0; home < grid.length; home += 1) {
            for (let away = 0; away < grid[home].length; away += 1) {
                if (home + away > line) over += grid[home][away];
            }
        }
        const normalizedOver = totalProbability > 0 ? over / totalProbability : 0;
        return {
            line,
            over: round(clamp(normalizedOver, 0, 1)),
            under: round(clamp(1 - normalizedOver, 0, 1)),
        };
    });
}

function confidenceForCorrectScore(probability: number, sampleWeight: number): {
    confidence: GoalConfidence;
    score: number;
} {
    const confidence: GoalConfidence =
        probability >= 0.16 && sampleWeight >= 0.8
            ? 'high'
            : probability >= 0.12 && sampleWeight >= 0.5
                ? 'medium'
                : 'low';
    const score = clamp(Math.round(probability * 220 + sampleWeight * 20 + 20), 20, 96);
    return { confidence, score };
}

function confidenceForOverUnder(probability: number, sampleWeight: number): {
    confidence: GoalConfidence;
    score: number;
} {
    const confidence: GoalConfidence =
        probability >= 0.62 && sampleWeight >= 0.8
            ? 'high'
            : probability >= 0.55 && sampleWeight >= 0.5
                ? 'medium'
                : 'low';
    const score = clamp(Math.round(probability * 100 + sampleWeight * 10), 20, 96);
    return { confidence, score };
}

function correctScorePick(score: ScoreProbability, sampleWeight: number): GoalPick {
    const { confidence, score: confidenceScore } = confidenceForCorrectScore(score.probability, sampleWeight);
    return {
        market: 'correct_score',
        selection: score.score,
        line: null,
        pick: `Correct Score ${score.score}`,
        probability: round(score.probability),
        confidence,
        confidenceScore,
    };
}

function overUnderPick(line: number, selection: 'over' | 'under', probability: number, sampleWeight: number): GoalPick {
    const { confidence, score: confidenceScore } = confidenceForOverUnder(probability, sampleWeight);
    const label = selection === 'over' ? 'Over' : 'Under';
    return {
        market: 'total_goals',
        selection,
        line,
        pick: `${label} ${line} Goals`,
        probability: round(probability),
        confidence,
        confidenceScore,
    };
}

/** Pick the highest-probability over/under side across every exposed line. */
function bestOverUnder(table: readonly OverUnderProbability[], sampleWeight: number): GoalPick {
    const candidates: GoalPick[] = [];
    for (const entry of table) {
        candidates.push(overUnderPick(entry.line, 'over', entry.over, sampleWeight));
        candidates.push(overUnderPick(entry.line, 'under', entry.under, sampleWeight));
    }
    return candidates.sort((a, b) => b.probability - a.probability || (a.line ?? 0) - (b.line ?? 0))[0];
}

export interface BuildGoalsModelInput {
    homeTeamId: number;
    awayTeamId: number;
    homeMatches: readonly TeamRecentMatch[];
    awayMatches: readonly TeamRecentMatch[];
    /** Total goals per match; defaults to DEFAULT_LEAGUE_AVERAGE_GOALS. */
    leagueAverageGoals?: number;
    /** Set false to use a plain Poisson grid. */
    dixonColes?: boolean;
}

/**
 * Build the deterministic model. Both match arrays must be oldest → newest and
 * contain only finished matches at the requested venue.
 */
export function buildGoalsModel(input: BuildGoalsModelInput): GoalsModelOutput {
    const homeMatches = input.homeMatches.slice(-REQUESTED_GAMES);
    const awayMatches = input.awayMatches.slice(-REQUESTED_GAMES);
    const leagueAverageGoals = clamp(
        input.leagueAverageGoals ?? DEFAULT_LEAGUE_AVERAGE_GOALS,
        1.5,
        5,
    );
    const leagueAveragePerTeam = leagueAverageGoals / 2;

    const homeScored = weightedAverage(homeMatches, (match) => match.goalsFor);
    const homeConceded = weightedAverage(homeMatches, (match) => match.goalsAgainst);
    const awayScored = weightedAverage(awayMatches, (match) => match.goalsFor);
    const awayConceded = weightedAverage(awayMatches, (match) => match.goalsAgainst);

    // Blend each attack with the opponent's defence at the same venue.
    const homeBlend = (homeScored + awayConceded) / 2;
    const awayBlend = (awayScored + homeConceded) / 2;

    // Shrink to the league average when either sample is short. Half weight
    // per team keeps a complete home sequence useful even if the away team
    // only has two matches.
    const sampleWeight = clamp(
        (homeMatches.length / REQUESTED_GAMES + awayMatches.length / REQUESTED_GAMES) / 2,
        0,
        1,
    );
    const shrink = (value: number): number =>
        clamp(sampleWeight * value + (1 - sampleWeight) * leagueAveragePerTeam, 0.2, 3.6);

    const lambdaHome = round(shrink(homeBlend), 2);
    const lambdaAway = round(shrink(awayBlend), 2);

    const rho = input.dixonColes === false ? 0 : DIXON_COLES_RHO;
    const grid = buildScoreGrid(lambdaHome, lambdaAway, rho);
    const scores = topScores(grid);
    const overUnder = overUnderTable(grid);
    const home = summarizeTeam(homeMatches, input.homeTeamId, 'home');
    const away = summarizeTeam(awayMatches, input.awayTeamId, 'away');

    const bestScore = correctScorePick(scores[0], sampleWeight);
    const bestTotals = bestOverUnder(overUnder, sampleWeight);

    const reasoning = [
        `Home sequence (${homeMatches.length} of ${REQUESTED_GAMES}): ${sequenceLine(homeMatches)}.`,
        `Away sequence (${awayMatches.length} of ${REQUESTED_GAMES}): ${sequenceLine(awayMatches)}.`,
        `Weighted home ${home.weightedGoalsFor} scored / ${home.weightedGoalsAgainst} conceded; away ${away.weightedGoalsFor} scored / ${away.weightedGoalsAgainst} conceded.`,
        `Expected goals ${lambdaHome} - ${lambdaAway}; top score ${bestScore.selection} (${Math.round(bestScore.probability * 100)}%).`,
        `Best totals pick ${bestTotals.pick} (${Math.round(bestTotals.probability * 100)}%).`,
    ];

    return {
        home,
        away,
        leagueAverageGoals: round(leagueAverageGoals, 2),
        lambdaHome,
        lambdaAway,
        topScores: scores.map((score) => ({ ...score, probability: round(score.probability) })),
        overUnder,
        picks: {
            correctScore: bestScore,
            overUnder: bestTotals,
        },
        dixonColesRho: rho,
        reasoning,
    };
}

/** Build a correct-score pick from a score line that may have been chosen by
 * the AI from the model's top candidates. Returns null when the score is not
 * a model candidate. */
export function correctScorePickFor(model: GoalsModelOutput, score: string): GoalPick | null {
    const candidate = model.topScores.find((entry) => entry.score === score);
    if (!candidate) return null;
    const sampleWeight = Math.min(model.home.found, model.away.found) / REQUESTED_GAMES;
    return correctScorePick(candidate, sampleWeight);
}

/** Build an over/under pick for an AI-selected line/selection. Returns null
 * when that combination is not part of the model's exposed table. */
export function overUnderPickFor(
    model: GoalsModelOutput,
    line: number,
    selection: 'over' | 'under',
): GoalPick | null {
    const entry = model.overUnder.find((candidate) => candidate.line === line);
    if (!entry) return null;
    const sampleWeight = Math.min(model.home.found, model.away.found) / REQUESTED_GAMES;
    return overUnderPick(line, selection, selection === 'over' ? entry.over : entry.under, sampleWeight);
}
