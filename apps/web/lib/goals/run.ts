/**
 * Goals Predictor orchestration (web admin only).
 *
 * Ensures the stored fixtures exist for a date, loads each selected team's
 * last five venue results (API + 24h cache), runs the deterministic model and
 * optionally asks the AI to explain/select among the model candidates. The
 * returned cards are held in the page until the admin saves a draft; nothing
 * is written to `matches` here.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { getByDate } from '@/lib/db/matches';
import type { DbMatch } from '@/lib/db/types';
import { getRateLimitRemaining } from '@/lib/api-football';
import { syncFixtures } from '@/lib/sync-fixtures';
import { MAX_MATCHES_PER_RUN } from './constants';
import { explainGoalsPrediction } from './ai';
import { buildGoalsModel, correctScorePickFor, overUnderPickFor } from './model';
import { loadTeamRecentResults } from './recent-results';
import type {
    GoalAiExplanation,
    GoalFixture,
    GoalPrediction,
    GoalPredictionCard,
    GoalsRunResult,
    GoalStoredPicks,
} from './types';

const FINISHED_STATUSES = new Set([
    'FT',
    'AET',
    'PEN',
    'FT_PEN',
    'FINISHED',
    'MATCH FINISHED',
    'AFTER EXTRA TIME',
    'AFTER PENALTIES',
    'ABANDONED',
    'CANCELLED',
    'CANC',
    'POSTPONED',
    'PST',
    'SUSPENDED',
    'AWARDED',
]);

function isFinished(match: DbMatch): boolean {
    if (match.isHistory === true) return true;
    const status = (match.status ?? '').trim().toUpperCase();
    return FINISHED_STATUSES.has(status) || status.startsWith('FT');
}

/** Parse the fixture id out of `af-<id>` / `fixture-<id>`. */
export function fixtureIdOf(externalId: string): number {
    const match = /^(?:af|fixture)-(\d+)$/.exec(externalId.trim());
    return match ? Number(match[1]) : 0;
}

function numericId(value: number | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Map a stored match onto the admin fixture shape. */
export function toGoalFixture(match: DbMatch, predictionById: Map<string, GoalPrediction>): GoalFixture {
    const prediction = predictionById.get(match._id);
    return {
        id: match._id,
        externalId: match.id,
        fixtureId: fixtureIdOf(match.id),
        homeTeam: match.homeTeam,
        awayTeam: match.awayTeam,
        league: match.league,
        kickoff: match.timestamp,
        status: match.status,
        ...(match.homeTeamLogo ? { homeLogo: match.homeTeamLogo } : {}),
        ...(match.awayTeamLogo ? { awayLogo: match.awayTeamLogo } : {}),
        ...(match.leagueLogo ? { leagueLogo: match.leagueLogo } : {}),
        homeTeamId: numericId(match.homeTeamId),
        awayTeamId: numericId(match.awayTeamId),
        leagueId: numericId(match.leagueId),
        tier: match.matchType ?? null,
        hasPrediction: Boolean(match.aiPrediction),
        ...(match.aiPrediction?.source ? { predictionSource: match.aiPrediction.source } : {}),
    };
}

export interface EnsureFixturesResult {
    loaded: boolean;
    synced: boolean;
    errors: string[];
}

/**
 * The admin may open the page before the fixture sync has run. Load the
 * stored fixtures for the date and, when none are stored yet, call the
 * existing `syncFixtures` once.
 */
export async function ensureFixturesLoaded(
    db: SupabaseClient,
    date: string,
): Promise<EnsureFixturesResult> {
    const existing = await getByDate(db, date);
    if (existing.length > 0) return { loaded: true, synced: false, errors: [] };
    try {
        const summary = await syncFixtures(db, date);
        const after = await getByDate(db, date);
        return { loaded: after.length > 0, synced: true, errors: summary.errors };
    } catch (error) {
        return {
            loaded: false,
            synced: true,
            errors: [error instanceof Error ? error.message : 'Fixture sync failed'],
        };
    }
}

/** List the stored, not-yet-finished fixtures for a date. */
export async function loadGoalFixtures(
    db: SupabaseClient,
    date: string,
): Promise<GoalFixture[]> {
    await ensureFixturesLoaded(db, date);
    const matches = await getByDate(db, date);
    return matches
        .filter((match) => !isFinished(match))
        .sort((a, b) => {
            const left = Date.parse(a.timestamp);
            const right = Date.parse(b.timestamp);
            if (Number.isFinite(left) && Number.isFinite(right)) return left - right;
            return a.timestamp.localeCompare(b.timestamp);
        })
        .map((match) => toGoalFixture(match, new Map()));
}

export interface RunGoalsInput {
    date: string;
    matchIds: string[];
    /** Defaults to true. Set false to use deterministic picks only. */
    useAi?: boolean;
    /** Restrict each team's sequence to the fixture's competition. */
    sameLeagueOnly?: boolean;
}

export interface RunGoalsDeps {
    loadRecentResults?: typeof loadTeamRecentResults;
    explain?: typeof explainGoalsPrediction;
    now?: () => string;
}

function aiDisabled(): GoalAiExplanation {
    return {
        used: false,
        fallback: true,
        error: 'AI explanation is turned off; deterministic picks were used.',
        reasoning: [],
        risk: 'medium',
    };
}

/** Run the model for the selected fixtures and return the result cards. */
export async function runGoalsPredictions(
    db: SupabaseClient,
    input: RunGoalsInput,
    deps: RunGoalsDeps = {},
): Promise<GoalsRunResult> {
    const now = deps.now ?? nowIso;
    const loadRecent = deps.loadRecentResults ?? loadTeamRecentResults;
    const explain = deps.explain ?? explainGoalsPrediction;
    const useAi = input.useAi !== false;

    const fixtures = await loadGoalFixtures(db, input.date);
    const byId = new Map<string, GoalFixture>();
    for (const fixture of fixtures) {
        byId.set(fixture.id, fixture);
        byId.set(fixture.externalId, fixture);
    }

    const selected: GoalFixture[] = [];
    const seen = new Set<string>();
    for (const id of input.matchIds) {
        const fixture = byId.get(id);
        if (!fixture || seen.has(fixture.id)) continue;
        seen.add(fixture.id);
        selected.push(fixture);
        if (selected.length >= MAX_MATCHES_PER_RUN) break;
    }

    const errors: string[] = [];
    if (input.matchIds.length > MAX_MATCHES_PER_RUN) {
        errors.push(`Only the first ${MAX_MATCHES_PER_RUN} selected matches were processed.`);
    }

    const cards: GoalPredictionCard[] = [];
    let apiRequestsUsed = 0;
    let budgetStopped: string | null = null;

    for (const fixture of selected) {
        if (fixture.homeTeamId === null || fixture.awayTeamId === null) {
            const message = `Missing API team ids for ${fixture.homeTeam} vs ${fixture.awayTeam}.`;
            errors.push(message);
            cards.push({ fixture, prediction: null, error: message });
            continue;
        }

        const referenceDate = fixture.kickoff || input.date;
        const leagueId = input.sameLeagueOnly ? fixture.leagueId : null;
        const homeResults = await loadRecent(db, {
            teamId: fixture.homeTeamId,
            venue: 'home',
            referenceDate,
            leagueId,
        });
        const awayResults = await loadRecent(db, {
            teamId: fixture.awayTeamId,
            venue: 'away',
            referenceDate,
            leagueId,
        });
        apiRequestsUsed += homeResults.apiRequests + awayResults.apiRequests;

        for (const [label, result] of [
            [`${fixture.homeTeam} home`, homeResults] as const,
            [`${fixture.awayTeam} away`, awayResults] as const,
        ]) {
            if (result.budgetStopped) budgetStopped = result.budgetStopped;
            if (result.error) errors.push(`${label}: ${result.error}`);
            if (result.planFallback) errors.push(`${label}: ${result.planFallback}`);
            if (!result.complete) {
                errors.push(`${label}: ${result.found} of ${result.requested} matches found.`);
            }
        }

        if (homeResults.found === 0 && awayResults.found === 0) {
            const message = `No recent results found for ${fixture.homeTeam} vs ${fixture.awayTeam}.`;
            errors.push(message);
            cards.push({ fixture, prediction: null, error: message });
            continue;
        }

        const model = buildGoalsModel({
            homeTeamId: fixture.homeTeamId,
            awayTeamId: fixture.awayTeamId,
            homeMatches: homeResults.matches,
            awayMatches: awayResults.matches,
        });

        const ai = useAi
            ? await explain({
                homeTeam: fixture.homeTeam,
                awayTeam: fixture.awayTeam,
                league: fixture.league,
                model,
                homeLast5: homeResults.matches,
                awayLast5: awayResults.matches,
            })
            : aiDisabled();

        const aiCorrectScore = ai.used && ai.bestCorrectScore
            ? correctScorePickFor(model, ai.bestCorrectScore)
            : null;
        const aiOverUnder = ai.used && ai.bestOverUnder
            ? overUnderPickFor(model, ai.bestOverUnder.line, ai.bestOverUnder.selection)
            : null;
        const picks: GoalStoredPicks = {
            headline: 'correct_score',
            correctScore: aiCorrectScore ?? model.picks.correctScore,
            overUnder: aiOverUnder ?? model.picks.overUnder,
        };

        const createdAt = now();
        const prediction: GoalPrediction = {
            id: '',
            matchId: fixture.id,
            externalId: fixture.externalId,
            homeLast5: homeResults.matches,
            awayLast5: awayResults.matches,
            model,
            picks,
            ai,
            status: 'draft',
            tier: null,
            createdAt,
            publishedAt: null,
        };
        cards.push({ fixture, prediction });
    }

    return {
        cards,
        apiRequestsUsed,
        remaining: getRateLimitRemaining(),
        budgetStopped,
        errors,
    };
}
