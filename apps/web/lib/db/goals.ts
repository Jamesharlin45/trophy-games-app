/**
 * Goals Predictor persistence and publication.
 *
 * Drafts live in `goal_predictions`. Publishing writes the same
 * `matches.ai_prediction` shape the analysis flow writes (structured
 * `market`/`selection`/`line`, a numeric confidence, risk, reasoning lines and
 * `source: 'goals-predictor'`) and tags the match tier. Every publish verifies
 * that exactly one `matches` row changed, and replacing an existing published
 * AI pick requires an explicit confirmation flag.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { getByDate, getById } from './matches';
import { recordAudit } from './audit';
import type { AiPrediction } from './types';
import type {
    GoalAiExplanation,
    GoalHeadline,
    GoalPick,
    GoalPrediction,
    GoalStoredPicks,
    GoalsModelOutput,
    TeamRecentMatch,
} from '../goals/types';

export type GoalPublishTier = 'free' | 'paid' | 'vip';

export interface GoalDraftInput {
    /** matches.id (uuid). */
    matchId: string;
    /** matches.external_id (`af-<fixture id>`). */
    externalId: string;
    homeLast5: TeamRecentMatch[];
    awayLast5: TeamRecentMatch[];
    model: GoalsModelOutput;
    picks: GoalStoredPicks;
    ai: GoalAiExplanation | null;
}

export interface GoalPredictionRow {
    id: string;
    match_id: string;
    external_id: string;
    home_last5: unknown;
    away_last5: unknown;
    model: unknown;
    picks: unknown;
    ai: unknown;
    status: 'draft' | 'published';
    tier: GoalPublishTier | null;
    created_at: string;
    published_at: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecentMatch(value: unknown): value is TeamRecentMatch {
    if (!isRecord(value)) return false;
    return (
        typeof value.fixtureId === 'number' &&
        typeof value.date === 'string' &&
        typeof value.leagueId === 'number' &&
        typeof value.league === 'string' &&
        typeof value.opponent === 'string' &&
        (value.venue === 'home' || value.venue === 'away') &&
        typeof value.goalsFor === 'number' &&
        typeof value.goalsAgainst === 'number' &&
        (value.result === 'W' || value.result === 'D' || value.result === 'L') &&
        typeof value.score === 'string'
    );
}

function parseRecentList(value: unknown): TeamRecentMatch[] {
    if (!Array.isArray(value)) return [];
    return value.filter(isRecentMatch);
}

function isGoalPick(value: unknown): value is GoalPick {
    if (!isRecord(value)) return false;
    return (
        (value.market === 'correct_score' || value.market === 'total_goals') &&
        typeof value.selection === 'string' &&
        (value.line === null || typeof value.line === 'number') &&
        typeof value.pick === 'string' &&
        typeof value.probability === 'number' &&
        (value.confidence === 'low' || value.confidence === 'medium' || value.confidence === 'high') &&
        typeof value.confidenceScore === 'number'
    );
}

function parseStoredPicks(value: unknown): GoalStoredPicks | null {
    if (!isRecord(value)) return null;
    if (!isGoalPick(value.correctScore) || !isGoalPick(value.overUnder)) return null;
    const headline: GoalHeadline = value.headline === 'over_under' ? 'over_under' : 'correct_score';
    return {
        headline,
        correctScore: value.correctScore,
        overUnder: value.overUnder,
    };
}

function parseModel(value: unknown): GoalsModelOutput | null {
    if (!isRecord(value)) return null;
    if (
        !isRecord(value.home) ||
        !isRecord(value.away) ||
        !Array.isArray(value.topScores) ||
        !Array.isArray(value.overUnder) ||
        !isRecord(value.picks)
    ) {
        return null;
    }
    return value as unknown as GoalsModelOutput;
}

function parseAi(value: unknown): GoalAiExplanation | null {
    if (value === null || value === undefined) return null;
    if (!isRecord(value)) return null;
    const risk = value.risk === 'low' || value.risk === 'high' ? value.risk : 'medium';
    const reasoning = Array.isArray(value.reasoning)
        ? value.reasoning.filter((line): line is string => typeof line === 'string')
        : [];
    const overUnder = isRecord(value.bestOverUnder) ? value.bestOverUnder : null;
    const line = overUnder && typeof overUnder.line === 'number' ? overUnder.line : null;
    const selection = overUnder && (overUnder.selection === 'over' || overUnder.selection === 'under')
        ? overUnder.selection
        : null;
    return {
        used: value.used === true,
        fallback: value.fallback === true,
        ...(typeof value.error === 'string' ? { error: value.error } : {}),
        ...(typeof value.bestCorrectScore === 'string' ? { bestCorrectScore: value.bestCorrectScore } : {}),
        ...(line !== null && selection !== null ? { bestOverUnder: { line, selection } } : {}),
        reasoning,
        risk,
        ...(typeof value.model === 'string' ? { model: value.model } : {}),
    };
}

export function mapGoalPrediction(row: GoalPredictionRow): GoalPrediction | null {
    const model = parseModel(row.model);
    const picks = parseStoredPicks(row.picks);
    if (!model || !picks) return null;
    return {
        id: row.id,
        matchId: row.match_id,
        externalId: row.external_id,
        homeLast5: parseRecentList(row.home_last5),
        awayLast5: parseRecentList(row.away_last5),
        model,
        picks,
        ai: parseAi(row.ai),
        status: row.status === 'published' ? 'published' : 'draft',
        tier: row.tier === 'free' || row.tier === 'paid' || row.tier === 'vip' ? row.tier : null,
        createdAt: row.created_at,
        publishedAt: row.published_at,
    };
}

function rowValues(input: GoalDraftInput, now: string): Record<string, unknown> {
    return {
        match_id: input.matchId,
        external_id: input.externalId,
        home_last5: input.homeLast5,
        away_last5: input.awayLast5,
        model: input.model,
        picks: input.picks,
        ai: input.ai,
        status: 'draft',
        tier: null,
        created_at: now,
        published_at: null,
    };
}

/** Insert or replace the draft for a match. A match has at most one draft. */
export async function saveGoalDraft(
    db: SupabaseClient,
    input: GoalDraftInput,
    options: { actor?: string } = {},
): Promise<GoalPrediction> {
    const now = nowIso();
    const { data: existingRows } = await db
        .from('goal_predictions')
        .select('id')
        .eq('match_id', input.matchId)
        .limit(1);
    const existingId = existingRows && existingRows.length > 0
        ? (existingRows[0] as { id: string }).id
        : null;

    const values = rowValues(input, now);
    if (existingId) {
        const { error } = await db
            .from('goal_predictions')
            .update(values)
            .eq('id', existingId);
        if (error) throw new Error(`Failed to update goals draft: ${error.message}`);
    } else {
        const { error } = await db.from('goal_predictions').insert(values).select('*');
        if (error) throw new Error(`Failed to save goals draft: ${error.message}`);
    }

    const { data: storedRows, error: readError } = await db
        .from('goal_predictions')
        .select('*')
        .eq('match_id', input.matchId)
        .limit(1);
    if (readError || !storedRows || storedRows.length === 0) {
        throw new Error(`Failed to read goals draft: ${readError?.message ?? 'not found'}`);
    }
    const stored = mapGoalPrediction(storedRows[0] as GoalPredictionRow);
    if (!stored) throw new Error('Stored goals draft is malformed');

    await recordAudit(db, {
        action: 'goals.prediction',
        actor: options.actor,
        targetType: 'match',
        targetId: input.externalId,
        metadata: {
            status: 'draft',
            homeFound: input.model.home.found,
            awayFound: input.model.away.found,
        },
    });
    return stored;
}

/** Read one draft/published prediction by primary key. */
export async function getGoalPredictionById(
    db: SupabaseClient,
    id: string,
): Promise<GoalPrediction | null> {
    const { data, error } = await db
        .from('goal_predictions')
        .select('*')
        .eq('id', id)
        .limit(1);
    if (error || !data || data.length === 0) return null;
    return mapGoalPrediction(data[0] as GoalPredictionRow);
}

/** Read the prediction stored for a match (uuid). */
export async function getGoalPredictionByMatchId(
    db: SupabaseClient,
    matchId: string,
): Promise<GoalPrediction | null> {
    const { data, error } = await db
        .from('goal_predictions')
        .select('*')
        .eq('match_id', matchId)
        .limit(1);
    if (error || !data || data.length === 0) return null;
    return mapGoalPrediction(data[0] as GoalPredictionRow);
}

export interface ListGoalPredictionsOptions {
    /** Restrict to the stored fixtures of one match date. */
    date?: string;
    matchIds?: string[];
    status?: 'draft' | 'published';
    limit?: number;
}

/** List stored goal predictions, newest first. */
export async function listGoalPredictions(
    db: SupabaseClient,
    options: ListGoalPredictionsOptions = {},
): Promise<GoalPrediction[]> {
    let matchIds = options.matchIds ?? null;
    if (!matchIds && options.date) {
        const matches = await getByDate(db, options.date);
        matchIds = matches.map((match) => match._id);
        if (matchIds.length === 0) return [];
    }

    let query = db.from('goal_predictions').select('*');
    if (matchIds && matchIds.length > 0) query = query.in('match_id', matchIds);
    if (options.status) query = query.eq('status', options.status);
    const { data, error } = await query
        .order('created_at', { ascending: false })
        .limit(options.limit ?? 100);
    if (error) throw new Error(`Failed to list goals predictions: ${error.message}`);
    return ((data ?? []) as GoalPredictionRow[])
        .map(mapGoalPrediction)
        .filter((prediction): prediction is GoalPrediction => prediction !== null);
}

/** Delete a stored draft/prediction row. */
export async function removeGoalPrediction(db: SupabaseClient, id: string): Promise<void> {
    const { error } = await db.from('goal_predictions').delete().eq('id', id);
    if (error) throw new Error(`Failed to remove goals prediction: ${error.message}`);
}

function sequenceText(matches: readonly TeamRecentMatch[]): string {
    if (matches.length === 0) return 'none found';
    return matches
        .map((match) => `${match.score} (${match.result}) vs ${match.opponent}`)
        .join(', ');
}

function percent(probability: number): string {
    return `${Math.round(probability * 100)}%`;
}

function riskOf(
    pick: GoalPick,
    ai: GoalAiExplanation | null,
): 'low' | 'medium' | 'high' {
    if (ai?.used) return ai.risk;
    if (pick.confidence === 'high') return 'low';
    if (pick.confidence === 'medium') return 'medium';
    return 'high';
}

function headlinePickOf(picks: GoalStoredPicks, headline: GoalHeadline): GoalPick {
    return headline === 'over_under' ? picks.overUnder : picks.correctScore;
}

/** The shared ai_prediction shape this publisher writes. Exported for tests. */
export function buildGoalsAiPrediction(
    prediction: GoalPrediction,
    homeTeam: string,
    awayTeam: string,
    headline: GoalHeadline,
    now: string,
): AiPrediction {
    const headlinePick = headlinePickOf(prediction.picks, headline);
    const otherPick = headline === 'over_under'
        ? prediction.picks.correctScore
        : prediction.picks.overUnder;
    const reasoning = [
        `${homeTeam} last 5 home: ${sequenceText(prediction.homeLast5)}`,
        `${awayTeam} last 5 away: ${sequenceText(prediction.awayLast5)}`,
        `Other market: ${otherPick.pick} (${percent(otherPick.probability)}).`,
        ...(prediction.ai?.used ? prediction.ai.reasoning : []),
    ];
    return {
        prediction: `${homeTeam} vs ${awayTeam} — ${headlinePick.pick}`,
        confidence: headlinePick.confidenceScore,
        reasoning,
        suggestedBet: headlinePick.pick,
        generatedAt: now,
        risk: riskOf(headlinePick, prediction.ai),
        sources: ['goals-predictor'],
        pick: headlinePick.pick,
        market: headlinePick.market,
        selection: headlinePick.selection,
        line: headlinePick.line,
        probability: headlinePick.probability,
        source: 'goals-predictor',
    };
}

export interface PublishGoalInput {
    predictionId: string;
    tier: GoalPublishTier;
    headline: GoalHeadline;
    /** Explicitly allow replacing an existing published AI pick. */
    replace?: boolean;
    actor?: string;
}

export interface PublishGoalResult {
    ok: boolean;
    status: 'published' | 'needs_confirmation' | 'failed';
    predictionId: string;
    matchId: string;
    tier: GoalPublishTier;
    market?: string;
    selection?: string;
    line?: number | null;
    reason?: string;
}

/**
 * Publish a stored prediction to `matches.ai_prediction` and tag the tier.
 * The headline market becomes the app's `pick`; the other market is written as
 * a reasoning line. Replacing an existing published pick requires
 * `replace: true`.
 */
export async function publishGoalPrediction(
    db: SupabaseClient,
    input: PublishGoalInput,
): Promise<PublishGoalResult> {
    const prediction = await getGoalPredictionById(db, input.predictionId);
    if (!prediction) {
        return {
            ok: false,
            status: 'failed',
            predictionId: input.predictionId,
            matchId: '',
            tier: input.tier,
            reason: 'goals prediction not found',
        };
    }

    const match = await getById(db, prediction.externalId);
    if (!match) {
        return {
            ok: false,
            status: 'failed',
            predictionId: prediction.id,
            matchId: prediction.matchId,
            tier: input.tier,
            reason: 'match not found',
        };
    }

    const now = nowIso();
    const aiPrediction = buildGoalsAiPrediction(
        prediction,
        match.homeTeam,
        match.awayTeam,
        input.headline,
        now,
    );
    const previous = match.aiPrediction;
    const unchanged = previous !== undefined
        && previous.pick === aiPrediction.pick
        && previous.market === aiPrediction.market
        && previous.selection === aiPrediction.selection
        && (previous.line ?? null) === (aiPrediction.line ?? null);

    if (previous && !unchanged && input.replace !== true) {
        return {
            ok: false,
            status: 'needs_confirmation',
            predictionId: prediction.id,
            matchId: prediction.matchId,
            tier: input.tier,
            market: aiPrediction.market,
            selection: aiPrediction.selection,
            line: aiPrediction.line ?? null,
            reason: 'This match already has a published AI pick. Confirm to replace it.',
        };
    }

    const { error, count } = await db
        .from('matches')
        .update({ tier: input.tier, ai_prediction: aiPrediction }, { count: 'exact' })
        .eq('id', match._id);
    if (error || count !== 1) {
        return {
            ok: false,
            status: 'failed',
            predictionId: prediction.id,
            matchId: prediction.matchId,
            tier: input.tier,
            reason: error?.message ?? `expected to update 1 row, updated ${count ?? 0}`,
        };
    }

    const { error: rowError } = await db
        .from('goal_predictions')
        .update({ status: 'published', tier: input.tier, published_at: now })
        .eq('id', prediction.id);
    if (rowError) {
        return {
            ok: false,
            status: 'failed',
            predictionId: prediction.id,
            matchId: prediction.matchId,
            tier: input.tier,
            market: aiPrediction.market,
            selection: aiPrediction.selection,
            line: aiPrediction.line ?? null,
            reason: `match published but draft status update failed: ${rowError.message}`,
        };
    }

    await recordAudit(db, {
        action: 'goals.publish',
        actor: input.actor,
        targetType: 'match',
        targetId: match.id,
        metadata: {
            tier: input.tier,
            market: aiPrediction.market,
            selection: aiPrediction.selection,
            line: aiPrediction.line ?? null,
            headline: input.headline,
        },
    });

    return {
        ok: true,
        status: 'published',
        predictionId: prediction.id,
        matchId: prediction.matchId,
        tier: input.tier,
        market: aiPrediction.market,
        selection: aiPrediction.selection,
        line: aiPrediction.line ?? null,
    };
}

/** Validate an untrusted draft payload from the admin page. */
export function parseGoalDraftInput(value: unknown): GoalDraftInput | null {
    if (!isRecord(value)) return null;
    if (typeof value.matchId !== 'string' || value.matchId.trim() === '') return null;
    if (typeof value.externalId !== 'string' || value.externalId.trim() === '') return null;
    const model = parseModel(value.model);
    const picks = parseStoredPicks(value.picks);
    if (!model || !picks) return null;
    return {
        matchId: value.matchId,
        externalId: value.externalId,
        homeLast5: parseRecentList(value.homeLast5),
        awayLast5: parseRecentList(value.awayLast5),
        model,
        picks,
        ai: parseAi(value.ai),
    };
}
