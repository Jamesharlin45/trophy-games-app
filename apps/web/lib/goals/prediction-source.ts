/**
 * Cheap Goals Predictor sequence source.
 *
 * One `/predictions?fixture=ID` request already returns each team's `last_5`
 * form string and the season league goal averages. This module turns those
 * values into the five-match shape the deterministic Poisson model expects, so
 * the default run costs one request per match instead of two team-fixtures
 * requests.
 *
 * The rows are explicitly marked `estimated`. They preserve the real W/D/L
 * order and the reported goal averages, but not opponent names or exact
 * scorelines; the admin page shows which fields were available.
 */

import type { ApiFixturePrediction } from '../api-football-predictions';
import type { GoalVenue, TeamRecentMatch } from './types';

const DAILY_MS = 24 * 60 * 60 * 1000;
const FALLBACK_GOALS = 1.35;

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function asAverage(value: number | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** API form strings are most-recent-first; the model wants oldest-first. */
export function formLetters(form: string | undefined): Array<'W' | 'D' | 'L'> {
    if (typeof form !== 'string') return [];
    const letters = form
        .trim()
        .toUpperCase()
        .split('')
        .filter((entry): entry is 'W' | 'D' | 'L' => entry === 'W' || entry === 'D' || entry === 'L');
    return letters.slice(0, 5).reverse();
}

function scoreFor(result: 'W' | 'D' | 'L', goalsFor: number, goalsAgainst: number): {
    goalsFor: number;
    goalsAgainst: number;
} {
    let forGoals = clamp(Math.round(goalsFor), 0, 6);
    let againstGoals = clamp(Math.round(goalsAgainst), 0, 6);
    if (result === 'W' && forGoals <= againstGoals) forGoals = Math.min(6, againstGoals + 1);
    if (result === 'L' && forGoals >= againstGoals) againstGoals = Math.min(6, forGoals + 1);
    if (result === 'D') againstGoals = forGoals;
    return { goalsFor: forGoals, goalsAgainst: againstGoals };
}

function matchDate(referenceDate: string, ageInDays: number): string {
    const parsed = Date.parse(referenceDate);
    if (!Number.isFinite(parsed)) return referenceDate.slice(0, 10);
    return new Date(parsed - ageInDays * DAILY_MS).toISOString();
}

export interface PredictionSequenceInput {
    teamId: number;
    venue: GoalVenue;
    referenceDate: string;
    form?: string;
    goalsForAverage?: number;
    goalsAgainstAverage?: number;
    leagueId?: number | null;
    league?: string;
    opponent?: string;
}

export interface PredictionSequence {
    matches: TeamRecentMatch[];
    missingFields: string[];
}

/**
 * Build the estimated five-match venue sequence. Missing form is not invented:
 * the sequence is empty and `missingFields` says what the payload lacked.
 * Missing averages fall back to a neutral 1.35 goals for/against.
 */
export function buildPredictionSequence(input: PredictionSequenceInput): PredictionSequence {
    const letters = formLetters(input.form);
    const missingFields: string[] = [];
    if (letters.length === 0) missingFields.push(`${input.venue} last_5.form`);
    const forAverage = asAverage(input.goalsForAverage);
    const againstAverage = asAverage(input.goalsAgainstAverage);
    if (forAverage === null) missingFields.push(`${input.venue} league.goals.for.average`);
    if (againstAverage === null) missingFields.push(`${input.venue} league.goals.against.average`);

    if (letters.length === 0) {
        return { matches: [], missingFields };
    }

    const goalsFor = forAverage ?? FALLBACK_GOALS;
    const goalsAgainst = againstAverage ?? FALLBACK_GOALS;
    const matches = letters.map((result, index) => {
        const score = scoreFor(result, goalsFor, goalsAgainst);
        return {
            fixtureId: 0,
            date: matchDate(input.referenceDate, letters.length - index),
            leagueId: input.leagueId ?? 0,
            league: input.league ?? 'Unknown league',
            opponentId: null,
            opponent: input.opponent ?? 'Recent opponent',
            venue: input.venue,
            goalsFor: score.goalsFor,
            goalsAgainst: score.goalsAgainst,
            result,
            score: `${score.goalsFor}-${score.goalsAgainst}`,
            estimated: true,
        };
    });
    return { matches, missingFields };
}

/** Estimate total goals per match from the two teams' season averages. */
export function leagueAverageFromPrediction(prediction: ApiFixturePrediction | undefined): number | undefined {
    const home = prediction?.leagueGoals?.home;
    const away = prediction?.leagueGoals?.away;
    const values = [home?.for, home?.against, away?.for, away?.against]
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    if (values.length < 2) return undefined;
    const total = values.reduce((sum, value) => sum + value, 0);
    return total / 2;
}
