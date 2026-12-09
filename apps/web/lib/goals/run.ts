/**
 * Goals Predictor orchestration (web admin only).
 *
 * Ensures the stored fixtures exist for a date, loads each selected team's
 * last-five venue form, runs the deterministic model and optionally asks the AI
 * to explain/select among the model candidates. The returned cards are held in
 * the page until the admin saves a draft; nothing is written to `matches` here.
 *
 * Two sequence sources:
 *  - cheap (default): one `/predictions?fixture=ID` request per match. The
 *    last_5 form string plus the season goal averages feed the Poisson model.
 *  - exact (opt-in): one fixtures request per team per match, capped at the
 *    same three matches and stopped immediately on any refusal.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { getByDate } from '@/lib/db/matches';
import type { DbMatch } from '@/lib/db/types';
import { getRateLimitRemaining } from '@/lib/api-football';
import { fetchFixturePrediction, type ApiFixturePrediction } from '@/lib/api-football-predictions';
import { syncFixtures } from '@/lib/sync-fixtures';
import {
    EXACT_REQUESTS_PER_MATCH_ESTIMATE,
    MAX_MATCHES_PER_RUN,
    REQUESTS_PER_MATCH_ESTIMATE,
} from './constants';
import { explainGoalsPrediction } from './ai';
import { buildGoalsModel, correctScorePickFor, overUnderPickFor } from './model';
import { loadTeamRecentResults } from './recent-results';
import { buildPredictionSequence, leagueAverageFromPrediction } from './prediction-source';
import type {
    GoalAiExplanation,
    GoalFixture,
    GoalPrediction,
    GoalPredictionCard,
    GoalsRunResult,
    GoalStoredPicks,
    GoalVenue,
    TeamRecentResults,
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
    /** Opt into the exact team-fixtures source (two requests per match). */
    exactSequences?: boolean;
}

export interface RunGoalsDeps {
    loadRecentResults?: typeof loadTeamRecentResults;
    fetchPrediction?: typeof fetchFixturePrediction;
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

interface PredictionSource {
    home: TeamRecentResults;
    away: TeamRecentResults;
    leagueAverageGoals: number | undefined;
    errors: string[];
    missingFields: string[];
    budgetStopped: string | null;
    refused: boolean;
}

function sequenceResult(
    venue: GoalVenue,
    teamId: number,
    teamName: string,
    scope: string,
    matches: TeamRecentResults['matches'],
    missingFields: string[],
): TeamRecentResults {
    const found = matches.length;
    return {
        teamId,
        venue,
        scope,
        matches,
        complete: found >= 5,
        found,
        requested: 5,
        source: 'predictions',
        apiRequests: 0,
        ...(missingFields.length > 0 ? { missingFields } : {}),
        ...(found === 0
            ? { error: `${teamName}: the predictions response had no last_5 form.` }
            : {}),
    };
}

async function loadPredictionSource(
    fixture: GoalFixture,
    input: RunGoalsInput,
    fetchPrediction: typeof fetchFixturePrediction,
    apiRequestsUsed: number,
): Promise<PredictionSource & { apiRequestsUsed: number }> {
    const errors: string[] = [];
    const missingFields: string[] = [];
    const scope = input.sameLeagueOnly && fixture.leagueId ? `league:${fixture.leagueId}` : 'all';
    const referenceDate = fixture.kickoff || input.date;
    const empty = (teamId: number, venue: GoalVenue, teamName: string): TeamRecentResults => ({
        teamId,
        venue,
        scope,
        matches: [],
        complete: false,
        found: 0,
        requested: 5,
        source: 'none',
        apiRequests: 0,
        error: `${teamName}: no prediction sequence was available.`,
    });

    let prediction: ApiFixturePrediction | undefined;
    let budgetStopped: string | null = null;
    let refused = false;
    let used = apiRequestsUsed;

    if (fixture.fixtureId <= 0) {
        const message = `Missing API fixture id for ${fixture.homeTeam} vs ${fixture.awayTeam}.`;
        errors.push(message);
        return {
            home: empty(fixture.homeTeamId ?? 0, 'home', fixture.homeTeam),
            away: empty(fixture.awayTeamId ?? 0, 'away', fixture.awayTeam),
            leagueAverageGoals: undefined,
            errors: [message],
            missingFields,
            budgetStopped,
            refused: false,
            apiRequestsUsed: used,
        };
    }

    used += 1;
    const result = await fetchPrediction(fixture.fixtureId, 'goals');
    if (!result.ok || !result.prediction) {
        const message = `${fixture.homeTeam} vs ${fixture.awayTeam}: ${result.error ?? 'no prediction returned'}`;
        errors.push(message);
        if (result.budgetStopped) budgetStopped = message;
        refused = result.budgetStopped === true;
        return {
            home: empty(fixture.homeTeamId ?? 0, 'home', fixture.homeTeam),
            away: empty(fixture.awayTeamId ?? 0, 'away', fixture.awayTeam),
            leagueAverageGoals: undefined,
            errors,
            missingFields,
            budgetStopped,
            refused,
            apiRequestsUsed: used,
        };
    }

    prediction = result.prediction;
    const homeSequence = buildPredictionSequence({
        teamId: fixture.homeTeamId ?? 0,
        venue: 'home',
        referenceDate,
        ...(prediction.form?.home ? { form: prediction.form.home } : {}),
        ...(prediction.leagueGoals?.home?.for !== undefined
            ? { goalsForAverage: prediction.leagueGoals.home.for }
            : {}),
        ...(prediction.leagueGoals?.home?.against !== undefined
            ? { goalsAgainstAverage: prediction.leagueGoals.home.against }
            : {}),
        leagueId: fixture.leagueId,
        league: fixture.league,
        opponent: fixture.awayTeam,
    });
    const awaySequence = buildPredictionSequence({
        teamId: fixture.awayTeamId ?? 0,
        venue: 'away',
        referenceDate,
        ...(prediction.form?.away ? { form: prediction.form.away } : {}),
        ...(prediction.leagueGoals?.away?.for !== undefined
            ? { goalsForAverage: prediction.leagueGoals.away.for }
            : {}),
        ...(prediction.leagueGoals?.away?.against !== undefined
            ? { goalsAgainstAverage: prediction.leagueGoals.away.against }
            : {}),
        leagueId: fixture.leagueId,
        league: fixture.league,
        opponent: fixture.homeTeam,
    });

    missingFields.push(
        ...homeSequence.missingFields.map((field) => `${fixture.homeTeam}: ${field}`),
        ...awaySequence.missingFields.map((field) => `${fixture.awayTeam}: ${field}`),
    );
    if (missingFields.length > 0) {
        errors.push(
            `${fixture.homeTeam} vs ${fixture.awayTeam}: predictions response missing ${missingFields.join(', ')}. Enable "Fetch exact sequences" for real team fixtures.`,
        );
    }

    return {
        home: sequenceResult(
            'home',
            fixture.homeTeamId ?? 0,
            fixture.homeTeam,
            scope,
            homeSequence.matches,
            homeSequence.missingFields,
        ),
        away: sequenceResult(
            'away',
            fixture.awayTeamId ?? 0,
            fixture.awayTeam,
            scope,
            awaySequence.matches,
            awaySequence.missingFields,
        ),
        leagueAverageGoals: leagueAverageFromPrediction(prediction),
        errors,
        missingFields,
        budgetStopped,
        refused,
        apiRequestsUsed: used,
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
    const fetchPrediction = deps.fetchPrediction ?? fetchFixturePrediction;
    const explain = deps.explain ?? explainGoalsPrediction;
    const useAi = input.useAi !== false;
    const exactSequences = input.exactSequences === true;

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
            cards.push({ fixture, prediction: null, error: message, sequenceSource: exactSequences ? 'exact' : 'predictions' });
            continue;
        }

        let homeResults: TeamRecentResults;
        let awayResults: TeamRecentResults;
        let leagueAverageGoals: number | undefined;
        let missingFields: string[] = [];

        if (exactSequences) {
            const referenceDate = fixture.kickoff || input.date;
            const leagueId = input.sameLeagueOnly ? fixture.leagueId : null;
            homeResults = await loadRecent(db, {
                teamId: fixture.homeTeamId,
                venue: 'home',
                referenceDate,
                leagueId,
            });
            apiRequestsUsed += homeResults.apiRequests;
            if (homeResults.refused === true) {
                const message = homeResults.budgetStopped
                    ?? homeResults.planFallback
                    ?? homeResults.error
                    ?? 'API-Football refused the request; the run stopped.';
                if (homeResults.budgetStopped) budgetStopped = homeResults.budgetStopped;
                errors.push(message);
                cards.push({
                    fixture,
                    prediction: null,
                    error: message,
                    sequenceSource: 'exact',
                });
                break;
            }
            awayResults = await loadRecent(db, {
                teamId: fixture.awayTeamId,
                venue: 'away',
                referenceDate,
                leagueId,
            });
            apiRequestsUsed += awayResults.apiRequests;
        } else {
            const source = await loadPredictionSource(fixture, input, fetchPrediction, apiRequestsUsed);
            apiRequestsUsed = source.apiRequestsUsed;
            homeResults = source.home;
            awayResults = source.away;
            leagueAverageGoals = source.leagueAverageGoals;
            missingFields = source.missingFields;
            errors.push(...source.errors);
            if (source.budgetStopped) budgetStopped = source.budgetStopped;
            if (source.refused) {
                cards.push({
                    fixture,
                    prediction: null,
                    error: source.budgetStopped ?? 'API-Football refused the request.',
                    sequenceSource: 'predictions',
                });
                break;
            }
        }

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

        const refused = homeResults.refused === true || awayResults.refused === true;
        if (refused) {
            const message = budgetStopped
                ?? homeResults.planFallback
                ?? awayResults.planFallback
                ?? homeResults.error
                ?? awayResults.error
                ?? 'API-Football refused the request; the run stopped.';
            errors.push(message);
            cards.push({
                fixture,
                prediction: null,
                error: message,
                sequenceSource: exactSequences ? 'exact' : 'predictions',
                ...(missingFields.length > 0 ? { missingFields } : {}),
            });
            break;
        }

        if (homeResults.found === 0 && awayResults.found === 0) {
            const message = `No recent results found for ${fixture.homeTeam} vs ${fixture.awayTeam}.`;
            errors.push(message);
            cards.push({
                fixture,
                prediction: null,
                error: message,
                sequenceSource: exactSequences ? 'exact' : 'predictions',
                ...(missingFields.length > 0 ? { missingFields } : {}),
            });
            continue;
        }

        const model = buildGoalsModel({
            homeTeamId: fixture.homeTeamId,
            awayTeamId: fixture.awayTeamId,
            homeMatches: homeResults.matches,
            awayMatches: awayResults.matches,
            ...(leagueAverageGoals !== undefined ? { leagueAverageGoals } : {}),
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
        cards.push({
            fixture,
            prediction,
            sequenceSource: exactSequences ? 'exact' : 'predictions',
            ...(missingFields.length > 0 ? { missingFields } : {}),
        });
    }

    return {
        cards,
        apiRequestsUsed,
        requestEstimate: selected.length * (exactSequences
            ? EXACT_REQUESTS_PER_MATCH_ESTIMATE
            : REQUESTS_PER_MATCH_ESTIMATE),
        sequenceSource: exactSequences ? 'exact' : 'predictions',
        remaining: getRateLimitRemaining(),
        budgetStopped,
        errors,
    };
}
