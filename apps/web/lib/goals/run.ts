/**
 * Goals Predictor orchestration (web admin only).
 *
 * Runs strictly on fixtures already stored in DB (no fixture-list API calls).
 * For each selected match, reads 24h team_recent_results cache; if form is
 * missing/incomplete, calls Gemini or OpenRouter (web search grounding) to
 * fetch recent venue form and generate the explanation. Deterministic
 * Poisson/Dixon-Coles model remains the source of score/OU picks.
 *
 * API-Football is intentionally NOT used during prediction runs.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { getByDate } from '@/lib/db/matches';
import type { DbMatch } from '@/lib/db/types';
import { MAX_MATCHES_PER_RUN, REQUESTED_RECENT_MATCHES, GEMINI_FORM_CACHE_TTL_MS } from './constants';
import { buildGoalsModel } from './model';
import { fetchGeminiGoalContext } from './gemini-form';
import { fetchOpenRouterGoalContext } from './openrouter-form';
import type {
    GoalAiExplanation,
    GoalFixture,
    GoalPick,
    GoalPrediction,
    GoalPredictionCard,
    GoalsModelOutput,
    GoalsRunResult,
    TeamRecentMatch,
    TeamRecentResults,
} from './types';

const FINISHED_STATUSES = new Set([
    'FT', 'AET', 'PEN', 'FT_PEN', 'FINISHED', 'MATCH FINISHED',
    'AFTER EXTRA TIME', 'AFTER PENALTIES', 'ABANDONED', 'CANCELLED',
    'CANC', 'POSTPONED', 'PST', 'SUSPENDED', 'AWARDED',
]);

function isFinished(match: DbMatch): boolean {
    if (match.isHistory === true) return true;
    const status = (match.status ?? '').trim().toUpperCase();
    return FINISHED_STATUSES.has(status) || status.startsWith('FT');
}

export function fixtureIdOf(externalId: string): number {
    const match = /^(?:af|fixture)-(\d+)$/.exec(externalId.trim());
    return match ? Number(match[1]) : 0;
}

function numericId(value: number | undefined): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function toGoalFixture(match: DbMatch): GoalFixture {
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

/** DB-only fixture load. Prediction runs must never trigger API-Football fixture syncs. */
export async function ensureFixturesLoaded(db: SupabaseClient, date: string): Promise<EnsureFixturesResult> {
    const existing = await getByDate(db, date);
    return { loaded: existing.length > 0, synced: false, errors: [] };
}

/** List stored, not-yet-finished fixtures for a date (DB only). */
export async function loadGoalFixtures(db: SupabaseClient, date: string): Promise<GoalFixture[]> {
    const matches = await getByDate(db, date);
    return matches
        .filter((match) => !isFinished(match))
        .sort((a, b) => {
            const left = Date.parse(a.timestamp);
            const right = Date.parse(b.timestamp);
            if (Number.isFinite(left) && Number.isFinite(right)) return left - right;
            return a.timestamp.localeCompare(b.timestamp);
        })
        .map((match) => toGoalFixture(match));
}

export interface RunGoalsInput {
    date: string;
    matchIds: string[];
    /** Defaults to true. Set false to use deterministic picks only. */
    useAi?: boolean;
    /** Restrict each team's sequence to the fixture's competition. */
    sameLeagueOnly?: boolean;
    /** Legacy flag (ignored): prediction runs do not call API-Football. */
    exactSequences?: boolean;
    /** Web-search AI provider for missing form + explanation. Defaults to gemini. */
    provider?: 'gemini' | 'openrouter';
}

export interface RunGoalsDeps {
    fetchGeminiContext?: typeof fetchGeminiGoalContext;
    fetchOpenRouterContext?: typeof fetchOpenRouterGoalContext;
    now?: () => string;
}

function aiDisabled(reason?: string): GoalAiExplanation {
    return { used: false, fallback: true, ...(reason ? { error: reason } : {}), reasoning: [], risk: 'medium' };
}

function scopeFor(leagueId: number | null | undefined): string {
    return leagueId ? `league:${leagueId}` : 'all';
}

function syntheticTeam(venue: 'home' | 'away', teamId: number, teamName: string, _league: string, leagueId: number | null, scope: string): TeamRecentResults {
    return {
        teamId, venue, scope,
        matches: [],
        complete: false,
        found: 0,
        requested: REQUESTED_RECENT_MATCHES,
        source: 'none',
        apiRequests: 0,
        error: `No cached recent ${venue} form for ${teamName}${leagueId ? ` (league ${leagueId})` : ''}.`,
    };
}

function isCacheComplete(result: TeamRecentResults | null): boolean {
    if (!result) return false;
    return result.complete || result.matches.length >= REQUESTED_RECENT_MATCHES;
}

function parseCachedMatches(value: unknown): TeamRecentMatch[] {
    if (!Array.isArray(value)) return [];
    return value.filter((m): m is TeamRecentMatch => {
        if (!m || typeof m !== 'object') return false;
        const r = m as Record<string, unknown>;
        return typeof r.date === 'string'
            && typeof r.goalsFor === 'number'
            && typeof r.goalsAgainst === 'number'
            && typeof r.score === 'string'
            && (r.venue === 'home' || r.venue === 'away');
    }).slice(-REQUESTED_RECENT_MATCHES);
}

async function readTeamFormCache(
    db: SupabaseClient, teamId: number, venue: 'home' | 'away', scope: string, nowValue: string,
): Promise<TeamRecentResults | null> {
    try {
        const { data, error } = await db
            .from('team_recent_results')
            .select('*')
            .eq('team_id', teamId)
            .eq('venue', venue)
            .eq('scope', scope)
            .gt('expires_at', nowValue)
            .order('fetched_at', { ascending: false })
            .limit(1);
        if (error || !data || data.length === 0) return null;
        const row = data[0] as { fixtures: unknown; complete: boolean | null; source?: string | null };
        const matches = parseCachedMatches(row.fixtures);
        const sourceRaw = typeof row.source === 'string' ? row.source : '';
        const source: TeamRecentResults['source'] = sourceRaw === 'gemini' ? 'gemini'
            : sourceRaw === 'openrouter' ? 'openrouter'
            : sourceRaw === 'api' ? 'api'
            : sourceRaw === 'predictions' ? 'predictions'
            : matches.length > 0 ? 'cache' : 'none';
        return {
            teamId, venue, scope, matches,
            complete: row.complete === true || matches.length >= REQUESTED_RECENT_MATCHES,
            found: matches.length,
            requested: REQUESTED_RECENT_MATCHES,
            source,
            apiRequests: 0,
        };
    } catch {
        return null;
    }
}

async function writeTeamFormCache(
    db: SupabaseClient,
    input: { teamId: number; venue: 'home' | 'away'; scope: string; matches: TeamRecentMatch[]; complete: boolean; now: string; source: 'gemini' | 'openrouter' | 'api' | 'predictions'; meta?: Record<string, unknown> },
): Promise<void> {
    const fetchedAt = input.now;
    const expiresAt = new Date(Date.parse(fetchedAt) + GEMINI_FORM_CACHE_TTL_MS).toISOString();
    try {
        const { data } = await db
            .from('team_recent_results')
            .select('id')
            .eq('team_id', input.teamId)
            .eq('venue', input.venue)
            .eq('scope', input.scope)
            .limit(1);
        const existingId = data && data.length > 0 ? (data[0] as { id: string }).id : null;
        const values: Record<string, unknown> = {
            team_id: input.teamId,
            venue: input.venue,
            scope: input.scope,
            fixtures: input.matches,
            complete: input.complete,
            fetched_at: fetchedAt,
            expires_at: expiresAt,
            source: input.source,
            ...(input.meta ? { meta: input.meta } : {}),
        };
        if (existingId) await db.from('team_recent_results').update(values).eq('id', existingId);
        else await db.from('team_recent_results').insert(values);
    } catch {
        // Cache failure must not fail the run.
    }
}

function buildSequenceResult(teamId: number, venue: 'home' | 'away', scope: string, matches: TeamRecentMatch[], source: TeamRecentResults['source']): TeamRecentResults {
    return {
        teamId, venue, scope,
        matches: matches.slice(-REQUESTED_RECENT_MATCHES),
        complete: matches.length >= REQUESTED_RECENT_MATCHES,
        found: Math.min(matches.length, REQUESTED_RECENT_MATCHES),
        requested: REQUESTED_RECENT_MATCHES,
        source,
        apiRequests: 0,
    };
}

function normalizeExplanationToModel(explanation: GoalAiExplanation, model: GoalsModelOutput, correctScore: GoalPick, overUnder: GoalPick): GoalAiExplanation {
    const allowedScores = new Set(model.topScores.map((s) => s.score));
    const allowedLines = new Set(model.overUnder.map((e) => e.line));
    const bestCorrectScore = explanation.bestCorrectScore && allowedScores.has(explanation.bestCorrectScore)
        ? explanation.bestCorrectScore
        : correctScore.selection;
    const bestOverUnder = explanation.bestOverUnder
        && allowedLines.has(explanation.bestOverUnder.line)
        && (explanation.bestOverUnder.selection === 'over' || explanation.bestOverUnder.selection === 'under')
        ? explanation.bestOverUnder
        : (overUnder.line !== null && (overUnder.selection === 'over' || overUnder.selection === 'under')
            ? { line: overUnder.line, selection: overUnder.selection as 'over' | 'under' }
            : undefined);
    const reasoning = (explanation.reasoning ?? []).filter((r) => typeof r === 'string' && r.trim()).slice(0, 4);
    if (reasoning.length === 0) {
        reasoning.push(`Primary pick: correct score ${bestCorrectScore} (${Math.round(correctScore.probability * 100)}% model probability).`);
        reasoning.push(`Secondary market: ${overUnder.pick}.`);
        reasoning.push('Model uses recent venue form and Poisson/Dixon-Coles probabilities.');
    } else {
        const first = reasoning[0].toLowerCase();
        if (!first.includes('correct score') && !first.includes(bestCorrectScore.toLowerCase())) {
            reasoning.unshift(`Primary pick: correct score ${bestCorrectScore} (${Math.round(correctScore.probability * 100)}% model probability).`);
        }
    }
    return {
        ...explanation,
        used: explanation.used === true && !explanation.fallback,
        fallback: explanation.fallback === true || explanation.used !== true,
        bestCorrectScore,
        ...(bestOverUnder ? { bestOverUnder } : {}),
        reasoning: reasoning.slice(0, 4),
        risk: explanation.risk ?? 'medium',
    };
}

export async function runGoalsPredictions(
    db: SupabaseClient,
    input: RunGoalsInput,
    deps: RunGoalsDeps = {},
): Promise<GoalsRunResult> {
    const now = deps.now ?? nowIso;
    const provider = input.provider === 'openrouter' ? 'openrouter' : 'gemini';
    const fetchContext = provider === 'openrouter'
        ? (deps.fetchOpenRouterContext ?? fetchOpenRouterGoalContext)
        : (deps.fetchGeminiContext ?? fetchGeminiGoalContext);
    const useAi = input.useAi !== false;
    const nowValue = now();

    const fixtures = await loadGoalFixtures(db, input.date);
    const byId = new Map<string, GoalFixture>();
    for (const fixture of fixtures) { byId.set(fixture.id, fixture); byId.set(fixture.externalId, fixture); }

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
    if (input.matchIds.length > MAX_MATCHES_PER_RUN) errors.push(`Only the first ${MAX_MATCHES_PER_RUN} selected matches were processed.`);

    const cards: GoalPredictionCard[] = [];

    for (const fixture of selected) {
        const scope = scopeFor(input.sameLeagueOnly ? fixture.leagueId : null);
        const homeTeamId = fixture.homeTeamId ?? 0;
        const awayTeamId = fixture.awayTeamId ?? 0;
        const missingFields: string[] = [];
        const notes: string[] = [];
        let usedFallback = false;
        let fallbackProvider: 'gemini' | 'openrouter' | undefined;

        if (homeTeamId <= 0 || awayTeamId <= 0) {
            const message = `Missing API team ids for ${fixture.homeTeam} vs ${fixture.awayTeam}.`;
            errors.push(message);
            cards.push({ fixture, prediction: null, error: message, sequenceSource: 'none', missingFields: ['team_ids'] });
            continue;
        }

        let home: TeamRecentResults = await readTeamFormCache(db, homeTeamId, 'home', scope, nowValue) ?? syntheticTeam('home', homeTeamId, fixture.homeTeam, fixture.league, fixture.leagueId, scope);
        let away: TeamRecentResults = await readTeamFormCache(db, awayTeamId, 'away', scope, nowValue) ?? syntheticTeam('away', awayTeamId, fixture.awayTeam, fixture.league, fixture.leagueId, scope);

        const needHome = !isCacheComplete(home) && !((home.source === 'gemini' || home.source === 'openrouter') && home.matches.length > 0);
        const needAway = !isCacheComplete(away) && !((away.source === 'gemini' || away.source === 'openrouter') && away.matches.length > 0);

        let aiExplanation: GoalAiExplanation | undefined;
        let sequenceSource: GoalPredictionCard['sequenceSource'] = 'cache';

        const provisionalModel = buildGoalsModel({ homeTeamId, awayTeamId, homeMatches: home.matches, awayMatches: away.matches });
        const provisionalPicks = { correctScore: provisionalModel.picks.correctScore, overUnder: provisionalModel.picks.overUnder };

        if (needHome || needAway) {
            usedFallback = true;
            fallbackProvider = provider;
            const aiResult = await fetchContext({
                home: { teamId: homeTeamId, teamName: fixture.homeTeam, venue: 'home', league: fixture.league, leagueId: fixture.leagueId, opponentName: fixture.awayTeam, referenceDate: fixture.kickoff || nowValue, scope },
                away: { teamId: awayTeamId, teamName: fixture.awayTeam, venue: 'away', league: fixture.league, leagueId: fixture.leagueId, opponentName: fixture.homeTeam, referenceDate: fixture.kickoff || nowValue, scope },
                needHomeForm: needHome,
                needAwayForm: needAway,
                model: provisionalModel,
                correctScorePick: provisionalPicks.correctScore,
                overUnderPick: provisionalPicks.overUnder,
            });

            if (aiResult.ok) {
                if (needHome && aiResult.homeMatches && aiResult.homeMatches.length > 0) {
                    const matches = aiResult.homeMatches;
                    await writeTeamFormCache(db, { teamId: homeTeamId, venue: 'home', scope, matches, complete: matches.length >= REQUESTED_RECENT_MATCHES, now: nowValue, source: provider, meta: { model: aiResult.model ?? null } });
                    home = buildSequenceResult(homeTeamId, 'home', scope, matches, provider);
                }
                if (needAway && aiResult.awayMatches && aiResult.awayMatches.length > 0) {
                    const matches = aiResult.awayMatches;
                    await writeTeamFormCache(db, { teamId: awayTeamId, venue: 'away', scope, matches, complete: matches.length >= REQUESTED_RECENT_MATCHES, now: nowValue, source: provider, meta: { model: aiResult.model ?? null } });
                    away = buildSequenceResult(awayTeamId, 'away', scope, matches, provider);
                }
                aiExplanation = aiResult.explanation;
                if (needHome && (!aiResult.homeMatches || aiResult.homeMatches.length < REQUESTED_RECENT_MATCHES)) missingFields.push(`${fixture.homeTeam}: only ${aiResult.homeMatches?.length ?? 0}/5 home matches found via ${provider} web search`);
                if (needAway && (!aiResult.awayMatches || aiResult.awayMatches.length < REQUESTED_RECENT_MATCHES)) missingFields.push(`${fixture.awayTeam}: only ${aiResult.awayMatches?.length ?? 0}/5 away matches found via ${provider} web search`);
            } else {
                const reason = aiResult.error || `${provider} fallback failed`;
                errors.push(`${fixture.homeTeam} vs ${fixture.awayTeam}: ${reason}`);
                if (needHome) missingFields.push(`${fixture.homeTeam}: missing cached home form and ${provider} fallback failed`);
                if (needAway) missingFields.push(`${fixture.awayTeam}: missing cached away form and ${provider} fallback failed`);
                aiExplanation = { used: false, fallback: true, error: reason, reasoning: [], risk: 'medium' };
            }
        }

        const sources = new Set([home.source, away.source]);
        const hasGemini = sources.has('gemini');
        const hasOpenRouter = sources.has('openrouter');
        if (hasGemini && !hasOpenRouter && sources.size === 1) sequenceSource = 'gemini';
        else if (hasOpenRouter && !hasGemini && sources.size === 1) sequenceSource = 'openrouter';
        else if (hasGemini || hasOpenRouter) sequenceSource = 'mixed';
        else if (sources.has('cache') || sources.has('api') || sources.has('predictions')) sequenceSource = 'cache';
        else sequenceSource = 'none';

        if (home.found < REQUESTED_RECENT_MATCHES) missingFields.push(`${fixture.homeTeam}: ${home.found}/5 home matches`);
        if (away.found < REQUESTED_RECENT_MATCHES) missingFields.push(`${fixture.awayTeam}: ${away.found}/5 away matches`);
        const uniqMissing = Array.from(new Set(missingFields));

        const model = buildGoalsModel({ homeTeamId, awayTeamId, homeMatches: home.matches, awayMatches: away.matches });
        const correctScore = model.picks.correctScore;
        const overUnder = model.picks.overUnder;

        let ai: GoalAiExplanation | null = null;
        if (useAi) {
            ai = aiExplanation ? normalizeExplanationToModel(aiExplanation, model, correctScore, overUnder) : aiDisabled('No AI fallback was needed; deterministic picks shown.');
        } else {
            ai = aiDisabled('AI explanation disabled for this run.');
        }

        if (usedFallback) {
            const label = fallbackProvider === 'openrouter' ? 'OpenRouter' : 'Gemini';
            notes.push(`${label} web-search fallback was used for missing/incomplete team form. Fetched form was cached for 24 hours.`);
        }
        if (uniqMissing.length > 0) notes.push(`Missing/incomplete data: ${uniqMissing.join('; ')}`);

        const prediction: GoalPrediction = {
            id: '',
            matchId: fixture.id,
            externalId: fixture.externalId,
            homeLast5: home.matches,
            awayLast5: away.matches,
            model,
            picks: { headline: 'correct_score', correctScore, overUnder },
            ai,
            status: 'draft',
            tier: null,
            createdAt: nowValue,
            publishedAt: null,
        };

        cards.push({
            fixture,
            prediction,
            sequenceSource,
            missingFields: uniqMissing.length > 0 ? uniqMissing : undefined,
            usedGeminiFallback: usedFallback && fallbackProvider === 'gemini',
            usedOpenRouterFallback: usedFallback && fallbackProvider === 'openrouter',
            fallbackProvider,
            fallbackNote: notes.length > 0 ? notes.join(' ') : undefined,
        });
    }

    const hasGemini = cards.some((c) => c.sequenceSource === 'gemini' || c.usedGeminiFallback);
    const hasOpenRouter = cards.some((c) => c.sequenceSource === 'openrouter' || c.usedOpenRouterFallback);
    const hasCache = cards.some((c) => c.sequenceSource === 'cache');
    let overall: GoalsRunResult['sequenceSource'] = 'cache';
    if ((hasGemini || hasOpenRouter) && (hasCache || (hasGemini && hasOpenRouter))) overall = 'mixed';
    else if (hasGemini) overall = 'gemini';
    else if (hasOpenRouter) overall = 'openrouter';

    return { cards, apiRequestsUsed: 0, requestEstimate: 0, sequenceSource: overall, remaining: null, budgetStopped: null, errors };
}
