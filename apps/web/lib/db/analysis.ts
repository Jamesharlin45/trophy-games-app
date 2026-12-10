import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { fetchFixturePrediction, type ApiFixturePrediction } from '../api-football-predictions';
import { hasResult } from '../match-utils';
import { syncFixtures } from '../sync-fixtures';
import { createAlert } from './alerts';
import { logoColumnUpdates, resolveLogosForMatch } from './logos';
import { getById } from './matches';
import type { AiPrediction, DbMatch, MatchRow, MatchTier } from './types';
import {
    formatPickLabel,
    marketMenuText,
    parseStructuredPick,
    pickKeyOf,
    selectDiverse,
    type PickMarket,
} from '../pick-market';

// --- DeepSeek config (ports packages/backend/convex/analysis.ts) ---

const DEEPSEEK_API_URL = 'https://api.deepseek.com/v1/chat/completions';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

function getDeepSeekModel(): string {
    const configured = process.env.DEEPSEEK_MODEL?.trim();
    return configured && configured.length > 0 ? configured : DEFAULT_DEEPSEEK_MODEL;
}

// --- Automated daily picks (stored af-* matches → DeepSeek) ---

/** Read an env var as a number with a fallback when unset or non-numeric. */
function envNumber(name: string, fallback: number): number {
    const raw = process.env[name]?.trim();
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
}

/** Confidence floor: picks below this are dropped after the DeepSeek
 * verifier, before ranking. */
export const MIN_CONFIDENCE = envNumber('MIN_CONFIDENCE', 65);

/** Tier sizes when ranking the kept picks: top VIP_COUNT → vip, next
 * PAID_COUNT → paid, next FREE_COUNT → free. */
export const VIP_COUNT = envNumber('VIP_COUNT', 3);
export const PAID_COUNT = envNumber('PAID_COUNT', 4);
export const FREE_COUNT = envNumber('FREE_COUNT', 3);

/** Max /predictions?fixture= calls per run. */
export const MAX_PREDICTION_CALLS = envNumber('MAX_PREDICTION_CALLS', 25);

/** Names of the priority competitions: top European leagues, Champions and
 * Europa Leagues, the UAE Pro League and the Saudi Pro League. */
const PRIORITY_LEAGUE_NAMES = [
    'English Premier League',
    'LaLiga',
    'Serie A',
    'Bundesliga',
    'Ligue 1',
    'Champions League',
    'Europa League',
    'Europa Conference League',
    'UAE Pro League',
    'Saudi Pro League',
];

/** Names are matched case- and whitespace-insensitively: the stored league
 * names sometimes spell the UAE/Saudi Pro Leagues as "Pro League"
 * (distinguished by the country stored by syncFixtures). */
function normalizeLeagueName(value: string): string {
    return value.toLowerCase().replace(/\s+/g, '');
}

/** True when a stored match's league is a priority competition: by name, or
 * the UAE/Saudi Pro Leagues stored as "Pro League" (country match). */
function isPriorityStoredMatch(match: StoredMatchContext): boolean {
    const name = normalizeLeagueName(match.league);
    const country = normalizeLeagueName(match.country ?? '');
    for (const priorityName of PRIORITY_LEAGUE_NAMES) {
        const normalized = normalizeLeagueName(priorityName);
        if (normalized === name) return true;
        if (normalized === 'uaeproleague' && name === 'proleague' && country.includes('emirates')) return true;
        if (normalized === 'saudiproleague' && name === 'proleague' && country.includes('saudi')) return true;
    }
    return false;
}

/** Statuses that mean "not started yet" — anything else has kicked off.
 * 'SCHEDULED' is included because syncFixtures stores upcoming fixtures as
 * status "Scheduled". */
const NOT_STARTED_STATUSES = ['', 'NS', 'TBD', 'Canc', 'PPD', 'Not Started', 'SCHEDULED'];

/** True when the status means the match has not kicked off yet. */
function isStatusStarted(status: string): boolean {
    return !NOT_STARTED_STATUSES.includes(status.trim().toUpperCase());
}

const SYSTEM_PROMPT_API_ANALYST = `You are an elite football betting analyst with 15+ years of experience. You are given a shortlist of football fixtures with API-Football predicted percents, advice, form and any stored odds.

For every recommended fixture, evaluate several markets before choosing the single best pick:
- 1X2, double chance, draw no bet, goal totals at 1.5, 2.5 and 3.5, both teams to score, first-half goals, first-half result, team totals, win to nil and Asian handicap.
- Use form, head to head, injuries, lineups, standings, scoring and conceding rates, and the available odds.
- Choose the market with the best supported probability and risk, not the favourite by default.
- Avoid 1X2 unless the evidence for a clear winner is strong; prefer markets with enough odds value.
- Lower the confidence when information is missing. Do not invent data.

Allowed markets and selections (ONLY these): ${marketMenuText()}.
Only markets the grading engine can settle from the final score are allowed. Do not use corners, cards or any other market.

Return each pick as JSON with:
1. fixtureId (exact id from input)
2. homeTeam, awayTeam, league, time
3. market (one of the allowed markets)
4. selection (one of the selections allowed for that market)
5. line (number for goal totals/team totals/Asian handicap, otherwise null)
6. pick (short human text, e.g. "Over 2.5 Goals")
7. suggestedBet (same as pick)
8. confidence: 1-100 (data-driven, not arbitrary)
9. reasoning: 3-5 short analytical points as an array of strings
10. keyStats: 2-3 supporting statistics as an array of strings
11. riskLevel: "low", "medium" or "high"

Return ONLY valid JSON: { "picks": [...] }`;

const SYSTEM_PROMPT_API_VERIFIER = `You are a senior betting verification analyst. Double-check each recommendation against the supplied evidence and be conservative.

Re-check the chosen market and selection. You may replace a pick with a safer market when the evidence does not support the original one. Every returned pick must use the same structure as the analyst, with a market/selection/line combination from the allowed list and 3-5 short reasoning points.

Remove picks where:
- Confidence does not match the reasoning quality or the input data
- The market is not gradeable from the final score
- Key stats do not support the recommendation
- The market and selection are not an allowed combination

Allowed markets and selections: ${marketMenuText()}.

Return ONLY valid JSON:
{
  "verified": true/false,
  "adjustedRecommendations": [{ "fixtureId": "id", "homeTeam": "...", "awayTeam": "...", "league": "...", "time": "...", "market": "total_goals", "selection": "over", "line": 2.5, "pick": "Over 2.5 Goals", "suggestedBet": "Over 2.5 Goals", "confidence": 78, "reasoning": ["..."], "keyStats": ["..."], "riskLevel": "medium" }],
  "removedMatches": [{ "fixtureId": "id", "reason": "why removed" }],
  "verificationNotes": ["..."]
}`;

// --- Types (match the Convex analysisResults doc shape) ---

export type AnalysisType = 'daily' | 'weekly';
export type AnalysisStatus = 'pending' | 'verified' | 'approved' | 'rejected';

/** Structured fields shared by proposals, recommendations and the approve
 * report. Old rows may omit them and still display/settle from free text. */
export interface StructuredPickFields {
    market?: PickMarket;
    selection?: string;
    line?: number | null;
    /** Market plus the one-line reason the ranker kept this pick. */
    pickReason?: string;
}

/** Where a pick came from: the AI analyst/verifier or the odds fallback. */
export type PickSource = 'ai' | 'odds-fallback';

/** One candidate pick that can be shown/stored without the match metadata. */
export interface StoredCandidatePick extends StructuredPickFields {
    pick: string;
    confidence: number;
    risk: 'low' | 'medium' | 'high';
    suggestedBet: string;
    reasoning: string[];
    sources: string[];
    probability?: number;
    edge?: number | null;
    valueScore?: number | null;
    pickOdds?: number | null;
    oddsBookmakers?: number | null;
    oddsFetchedAt?: string | null;
    /** API-Football's own prediction, kept as one evidence-only line. */
    externalPrediction?: string;
    source?: PickSource;
    /** Assignment fit score for the tier this candidate was selected for. */
    fitScore?: number;
}

/** Per-match proposal produced by a Run Analysis (web search analyst +
 * verifier). Stored in analysis_results.proposals while the run is in
 * progress; matches.ai_prediction is written only by the Approve step. */
export interface StoredProposal extends StructuredPickFields {
    matchId: string;
    pick: string;
    confidence: number;
    risk: 'low' | 'medium' | 'high';
    suggestedBet: string;
    reasoning: string[];
    sources: string[];
    homeTeam: string;
    awayTeam: string;
    league: string;
    timestamp: string;
    oddsScore: number;
    /** Marker for a match where the analyst returned no gradeable pick.
     * Such entries are stored so the match is not retried forever, and are
     * filtered out before ranking/approval. */
    noPick?: boolean;
    noPickReason?: string;
    /** Stronger-pick / odds fields (additive). */
    probability?: number;
    edge?: number | null;
    valueScore?: number | null;
    pickOdds?: number | null;
    oddsBookmakers?: number | null;
    oddsFetchedAt?: string | null;
    /** API-Football's own prediction, kept as one evidence-only line. */
    externalPrediction?: string;
    /** Tier-quota assignment metadata (additive). */
    source?: PickSource;
    forced?: boolean;
    forcedReason?: string;
    assignedTier?: 'free' | 'vip' | 'paid';
    fitScore?: number;
    /** Best candidate per tier profile, kept so a re-rank can be exact. */
    tierProfiles?: Partial<Record<'free' | 'vip' | 'paid', StoredCandidatePick>>;
    /** Other candidates for this match (second-best and beyond). */
    alternatives?: StoredCandidatePick[];
}

export interface Recommendation extends StructuredPickFields {
    matchId: string;
    homeTeam?: string;
    awayTeam?: string;
    league?: string;
    timestamp?: string;
    recommendedType?: 'free' | 'paid' | 'vip';
    confidence: number;
    reasoning: string[];
    suggestedBet?: string;
    keyStats?: string[];
    riskLevel?: 'low' | 'medium' | 'high';
    risk?: 'low' | 'medium' | 'high';
    sources?: string[];
    pick?: string;
    /** Stronger-pick / odds fields (additive). */
    probability?: number;
    edge?: number | null;
    valueScore?: number | null;
    pickOdds?: number | null;
    oddsBookmakers?: number | null;
    oddsFetchedAt?: string | null;
    /** API-Football's own prediction, kept as one evidence-only line. */
    externalPrediction?: string;
    /** Tier-quota assignment metadata (additive). */
    source?: PickSource;
    forced?: boolean;
    forcedReason?: string;
    fitScore?: number;
    /** Alternatives shown in the admin UI for a manual replacement. */
    alternatives?: StoredCandidatePick[];
}

export interface RemovedMatch {
    matchId: string;
    reason?: string;
}

/** Published tiers written by the Approve step (and by re-publish). */
export type PublishTier = 'free' | 'paid' | 'vip';

/** One line of the per-match publishing report shown in the admin UI. */
export interface PublishReportEntry {
    matchId: string;
    tier: PublishTier;
    status: 'published' | 'skipped' | 'failed';
    reason?: string;
    /** Market written for this match (absent for legacy recommendations). */
    market?: string;
    selection?: string;
    line?: number | null;
}

export interface AnalysisResult {
    _id: string;
    date: string;
    analysisType: AnalysisType;
    status: AnalysisStatus;
    freeRecommendations: Recommendation[];
    paidRecommendations: Recommendation[];
    vipRecommendations: Recommendation[];
    /** Per-match proposals captured while the run was in progress. */
    proposals: StoredProposal[];
    verificationNotes?: string[];
    removedMatches?: RemovedMatch[];
    confidenceAdjustment?: number;
    model: string;
    generatedAt: string;
    verifiedAt?: string;
    approvedAt?: string;
    approvedBy?: string;
    /** Last Approve / re-publish attempt, persisted for the publishing check. */
    approveReport?: PublishReportEntry[];
    createdAt: string;
    updatedAt?: string;
}

export interface AnalysisResultRow {
    id: string;
    date: string;
    analysis_type: AnalysisType;
    status: AnalysisStatus;
    free_recommendations: Recommendation[];
    paid_recommendations: Recommendation[];
    vip_recommendations: Recommendation[];
    proposals: StoredProposal[] | null;
    verification_notes: string[] | null;
    removed_matches: RemovedMatch[] | null;
    confidence_adjustment: number | null;
    model: string;
    generated_at: string;
    verified_at: string | null;
    approved_at: string | null;
    approved_by: string | null;
    approve_report: PublishReportEntry[] | null;
    created_at: string;
    updated_at: string | null;
}

export function mapAnalysisResult(row: AnalysisResultRow): AnalysisResult {
    return {
        _id: row.id,
        date: row.date,
        analysisType: row.analysis_type,
        status: row.status,
        freeRecommendations: row.free_recommendations ?? [],
        paidRecommendations: row.paid_recommendations ?? [],
        vipRecommendations: row.vip_recommendations ?? [],
        proposals: row.proposals ?? [],
        verificationNotes: row.verification_notes ?? undefined,
        removedMatches: row.removed_matches ?? undefined,
        confidenceAdjustment: row.confidence_adjustment ?? undefined,
        model: row.model,
        generatedAt: row.generated_at,
        verifiedAt: row.verified_at ?? undefined,
        approvedAt: row.approved_at ?? undefined,
        approvedBy: row.approved_by ?? undefined,
        approveReport: row.approve_report ?? undefined,
        createdAt: row.created_at,
        updatedAt: row.updated_at ?? undefined,
    };
}

// --- Queries (ports of Convex api.analysis) ---

/** analysis.getByDate — latest result stored for a date. */
export async function getByDate(db: SupabaseClient, date: string): Promise<AnalysisResult | null> {
    const { data } = await db
        .from('analysis_results')
        .select('*')
        .eq('date', date)
        .limit(1);
    if (!data || data.length === 0) return null;
    return mapAnalysisResult(data[0] as AnalysisResultRow);
}

/** analysis.getAll — analysis results, newest first. */
export async function getAll(db: SupabaseClient, limit = 50): Promise<AnalysisResult[]> {
    const { data } = await db
        .from('analysis_results')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
    return ((data ?? []) as AnalysisResultRow[]).map(mapAnalysisResult);
}

/** True when a stored match has already kicked off: its kickoff timestamp
 * is in the past, or the stored status is not one of the not-started
 * statuses. */
function matchKickedOff(row: DbMatch, nowMs: number): boolean {
    if (row.timestamp) {
        const kickoffMs = new Date(row.timestamp).getTime();
        if (Number.isFinite(kickoffMs) && kickoffMs <= nowMs) return true;
    }
    return isStatusStarted(row.status);
}

/** Read one analysis_results row by primary key. */
export async function getAnalysisResultById(
    db: SupabaseClient,
    id: string,
): Promise<AnalysisResult | null> {
    const { data } = await db
        .from('analysis_results')
        .select('*')
        .eq('id', id)
        .limit(1);
    const row = data && data.length > 0 ? (data[0] as AnalysisResultRow) : null;
    return row ? mapAnalysisResult(row) : null;
}

/** Compare only the fields the Approve step writes. `generatedAt` is handled
 * separately so re-publishing an unchanged pick does not move the timestamp. */
function predictionFieldsEqual(previous: Partial<AiPrediction>, next: AiPrediction): boolean {
    const keys: (keyof AiPrediction)[] = [
        'prediction', 'confidence', 'reasoning', 'suggestedBet', 'risk', 'sources', 'pick',
        'market', 'selection', 'line', 'probability', 'edge', 'valueScore', 'pickOdds', 'oddsBookmakers', 'oddsFetchedAt',
        'externalPrediction', 'forced', 'forced_reason', 'source',
    ];
    return keys.every((key) => JSON.stringify(previous[key]) === JSON.stringify(next[key]));
}

interface PublishOptions {
    /** Timestamp to stamp new predictions with; supplied by the caller so a
     * re-publish uses the analysis result's stable approval time. */
    now: string;
    /** Re-publish may re-apply a row that is already in a published tier. */
    allowAlreadyTagged?: boolean;
}

/** Publish one recommendation. Every outcome is returned as a report entry;
 * a database write must affect exactly one row or it is reported as failed. */
export async function publishRecommendation(
    db: SupabaseClient,
    rec: Recommendation,
    type: PublishTier,
    options: PublishOptions,
): Promise<PublishReportEntry> {
    const existing = await getById(db, rec.matchId);
    const previousPrediction: Partial<AiPrediction> = existing?.aiPrediction ?? {};
    // Report the pick that will actually be stored: a legacy recommendation
    // may omit structured fields while the row already carries them.
    const reportMarket = rec.market ?? previousPrediction.market;
    const reportSelection = rec.selection ?? previousPrediction.selection;
    const reportLine = rec.line !== undefined ? rec.line : previousPrediction.line;
    const base = {
        matchId: rec.matchId,
        tier: type,
        ...(reportMarket ? { market: reportMarket } : {}),
        ...(reportSelection ? { selection: reportSelection } : {}),
        ...(reportLine !== undefined ? { line: reportLine } : {}),
    };
    if (!existing) {
        return { ...base, status: 'failed', reason: 'match not found' };
    }
    if (
        !options.allowAlreadyTagged &&
        (existing.matchType === 'free' || existing.matchType === 'vip' || existing.matchType === 'paid')
    ) {
        return { ...base, status: 'skipped', reason: `already published as ${existing.matchType}` };
    }
    // A mapped match always carries a result ('pending' when the DB column is
    // null), so check the canonical vocabulary instead of truthiness.
    if (matchKickedOff(existing, Date.now())) {
        return { ...base, status: 'skipped', reason: 'match has already kicked off' };
    }
    if (hasResult(existing.result)) {
        return { ...base, status: 'skipped', reason: 'match already has a result' };
    }

    const previous: Partial<AiPrediction> = previousPrediction;
    // Merge into the existing aiPrediction so partial updates never erase
    // fields that were not supplied by this recommendation.
    const merged: AiPrediction = {
        ...previous,
        prediction: `${rec.homeTeam ?? ''} vs ${rec.awayTeam ?? ''} — ${rec.suggestedBet ?? ''}`,
        confidence: rec.confidence,
        reasoning: rec.reasoning || [],
        suggestedBet: rec.suggestedBet ?? '',
        ...(rec.risk ? { risk: rec.risk } : {}),
        ...(rec.sources && rec.sources.length > 0 ? { sources: rec.sources.slice(0, 3) } : {}),
        ...(rec.pick ? { pick: rec.pick } : {}),
        // Structured fields are merged, never defaulted: an old recommendation
        // without a market must not erase a stored structured pick.
        ...(rec.market ? { market: rec.market } : {}),
        ...(rec.selection ? { selection: rec.selection } : {}),
        ...(rec.line !== undefined ? { line: rec.line } : {}),
        ...(rec.probability !== undefined ? { probability: rec.probability } : {}),
        ...(rec.edge !== undefined ? { edge: rec.edge } : {}),
        ...(rec.valueScore !== undefined ? { valueScore: rec.valueScore } : {}),
        ...(rec.pickOdds !== undefined ? { pickOdds: rec.pickOdds } : {}),
        ...(rec.oddsBookmakers !== undefined ? { oddsBookmakers: rec.oddsBookmakers } : {}),
        ...(rec.oddsFetchedAt !== undefined ? { oddsFetchedAt: rec.oddsFetchedAt } : {}),
        ...(rec.externalPrediction !== undefined ? { externalPrediction: rec.externalPrediction } : {}),
        ...(rec.source !== undefined ? { source: rec.source } : {}),
        ...(rec.forced !== undefined ? { forced: rec.forced } : {}),
        ...(rec.forcedReason !== undefined ? { forced_reason: rec.forcedReason } : {}),
        generatedAt: previous.generatedAt ?? options.now,
    };
    const unchanged = predictionFieldsEqual(previous, merged);
    if (unchanged && existing.matchType === type) {
        return { ...base, status: 'skipped', reason: 'already up to date' };
    }
    const aiPrediction: AiPrediction = {
        ...merged,
        generatedAt: unchanged && previous.generatedAt ? previous.generatedAt : options.now,
    };

    // Every published pick must carry crests: fill any gap from stored
    // fixtures / the name cache before the row is published.
    let logoUpdates: Record<string, unknown> = {};
    if (!existing.homeTeamLogo || !existing.awayTeamLogo || !existing.leagueLogo) {
        const { data: rawData } = await db.from('matches').select('*').eq('id', existing._id).limit(1);
        const raw = (rawData ?? [])[0];
        if (raw) {
            const row = raw as MatchRow;
            const resolved = await resolveLogosForMatch(db, {
                homeTeam: row.home_team,
                awayTeam: row.away_team,
                league: row.league,
                date: row.match_date ?? (row.kickoff ? row.kickoff.slice(0, 10) : ''),
                fixtureId: Number(/^(?:af|fixture)-(\d+)$/.exec(row.external_id ?? '')?.[1] ?? 0) || null,
                homeLogo: row.home_logo ?? '',
                awayLogo: row.away_logo ?? '',
                leagueLogo: row.league_logo ?? '',
                homeTeamId: row.home_team_id ?? null,
                awayTeamId: row.away_team_id ?? null,
                leagueId: row.league_id ?? null,
            });
            logoUpdates = logoColumnUpdates(resolved.values, row.details);
        }
    }

    const { error, count } = await db
        .from('matches')
        .update({ tier: type, ai_prediction: aiPrediction, ...logoUpdates }, { count: 'exact' })
        .eq('id', existing._id);
    if (error || count !== 1) {
        return {
            ...base,
            status: 'failed',
            reason: error?.message ?? `expected to update 1 row, updated ${count ?? 0}`,
        };
    }
    return { ...base, status: 'published' };
}

export interface ApproveAnalysisResult {
    success: boolean;
    applied: number;
    /** All match outcomes, in execution order. */
    report: PublishReportEntry[];
    published: PublishReportEntry[];
    skipped: PublishReportEntry[];
    errors: PublishReportEntry[];
    /** Non-match-level failure (e.g. the analysis row could not be updated). */
    resultError?: string;
    /** True only when every non-skipped recommendation updated exactly one row. */
    verified: boolean;
}

/** Port of Convex api.analysis.approveAnalysis — tag matches with the
 * recommended type + AI prediction from each category's recommendations.
 * The per-match report is persisted on the analysis row and returned to the
 * caller; a failed write is never reported as success. */
export async function approveAnalysis(
    db: SupabaseClient,
    input: {
        resultId: string;
        approvedBy: string;
        selectedMatchIds?: string[];
        approveFree?: boolean;
        approvePaid?: boolean;
        approveVip?: boolean;
    },
): Promise<ApproveAnalysisResult> {
    const result = await getAnalysisResultById(db, input.resultId);
    if (!result) throw new Error('Analysis result not found');

    const now = nowIso();
    const selectedSet = input.selectedMatchIds ? new Set(input.selectedMatchIds) : null;
    const report: PublishReportEntry[] = [];
    const seen = new Set<string>();

    const applyType = async (recommendations: Recommendation[], type: PublishTier): Promise<void> => {
        for (const rec of recommendations) {
            if (selectedSet && !selectedSet.has(rec.matchId)) continue;
            if (seen.has(rec.matchId)) continue;
            seen.add(rec.matchId);
            report.push(await publishRecommendation(db, rec, type, { now }));
        }
    };

    if (selectedSet) {
        await applyType(result.freeRecommendations, 'free');
        await applyType(result.paidRecommendations, 'paid');
        await applyType(result.vipRecommendations, 'vip');
    } else {
        if (input.approveFree !== false) await applyType(result.freeRecommendations, 'free');
        if (input.approvePaid !== false) await applyType(result.paidRecommendations, 'paid');
        if (input.approveVip !== false) await applyType(result.vipRecommendations, 'vip');
    }

    const errors = report.filter((entry) => entry.status === 'failed');
    const published = report.filter((entry) => entry.status === 'published');
    const skipped = report.filter((entry) => entry.status === 'skipped');
    let success = errors.length === 0;
    let resultError: string | undefined;

    if (success) {
        const { error, count } = await db
            .from('analysis_results')
            .update({
                status: 'approved',
                approved_at: now,
                approved_by: input.approvedBy,
                approve_report: report,
                updated_at: now,
            }, { count: 'exact' })
            .eq('id', result._id);
        if (error || count !== 1) {
            success = false;
            resultError = error?.message ?? `expected to update 1 analysis result, updated ${count ?? 0}`;
        }
    } else {
        const { error } = await db
            .from('analysis_results')
            .update({ approve_report: report, updated_at: now })
            .eq('id', result._id);
        if (error) resultError = error.message;
    }

    const expected = published.length + skipped.length;
    return {
        success,
        applied: published.length,
        report,
        published,
        skipped,
        errors,
        verified: success && published.length === expected && errors.length === 0,
        ...(resultError ? { resultError } : {}),
    };
}

export interface RepublishAnalysisResult {
    success: boolean;
    date: string;
    resultId?: string;
    applied: number;
    report: PublishReportEntry[];
    errors: PublishReportEntry[];
    resultError?: string;
}

/** Re-apply the stored (approved) recommendation split to matches for a date.
 * Unchanged picks are left untouched, including their original generatedAt,
 * so running this twice produces the same database state. */
export async function republishApprovedResults(
    db: SupabaseClient,
    input: { date: string; resultId?: string },
): Promise<RepublishAnalysisResult> {
    const result = input.resultId
        ? await getAnalysisResultById(db, input.resultId)
        : await getByDate(db, input.date);
    if (!result) throw new Error(`No analysis result found for ${input.date}`);
    if (result.status !== 'approved') {
        throw new Error('Only an approved analysis result can be re-published');
    }

    // A stable timestamp keeps re-publish idempotent when a prediction has to
    // be written again (for example after a row was reverted to unassigned).
    const now = result.approvedAt ?? result.generatedAt;
    const report: PublishReportEntry[] = [];
    const seen = new Set<string>();
    const applyType = async (recommendations: Recommendation[], type: PublishTier): Promise<void> => {
        for (const rec of recommendations) {
            if (seen.has(rec.matchId)) continue;
            seen.add(rec.matchId);
            report.push(await publishRecommendation(db, rec, type, { now, allowAlreadyTagged: true }));
        }
    };
    await applyType(result.freeRecommendations, 'free');
    await applyType(result.paidRecommendations, 'paid');
    await applyType(result.vipRecommendations, 'vip');

    const errors = report.filter((entry) => entry.status === 'failed');
    const { error, count } = await db
        .from('analysis_results')
        .update({ approve_report: report, updated_at: nowIso() }, { count: 'exact' })
        .eq('id', result._id);
    const resultError = error?.message ?? (count !== 1 ? `expected to update 1 analysis result, updated ${count ?? 0}` : undefined);

    return {
        success: errors.length === 0 && resultError === undefined,
        date: result.date,
        resultId: result._id,
        applied: report.filter((entry) => entry.status === 'published').length,
        report,
        errors,
        ...(resultError ? { resultError } : {}),
    };
}

// --- DeepSeek port (api.analysis.runAnalysis — automated daily picks) ---

interface DeepSeekResponse {
    choices?: Array<{ message?: { content?: string } }>;
}

/** Parsed DeepSeek JSON output (analyst/verifier) for the automated flow. */
type DeepSeekOutput = Record<string, unknown>;

async function callDeepSeek(systemPrompt: string, userPrompt: string, apiKey: string): Promise<DeepSeekOutput> {
    const res = await fetch(DEEPSEEK_API_URL, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
            model: getDeepSeekModel(),
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt },
            ],
            temperature: 0.3,
            max_tokens: 12000,
            response_format: { type: 'json_object' },
        }),
    });

    if (!res.ok) {
        const text = await res.text();
        throw new Error(`DeepSeek API ${res.status}: ${text}`);
    }

    const json = (await res.json()) as DeepSeekResponse;
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty DeepSeek response');

    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('DeepSeek response is not a JSON object');
    }
    return parsed as DeepSeekOutput;
}

// --- Type guards / parsers for DeepSeek output ---

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function trimmed(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v !== '');
}

/** Pick as produced by the DeepSeek analyst (or verifier-adjusted output). */
interface BatchedPick {
    fixtureId: string;
    homeTeam: string;
    awayTeam: string;
    league: string;
    time: string;
    suggestedBet: string;
    market: PickMarket;
    selection: string;
    line: number | null;
    pickReason: string;
    confidence: number;
    reasoning: string[];
    keyStats: string[];
    riskLevel: 'low' | 'medium' | 'high';
    /** Highest stored decimal odd for the fixture (ranking tie-break). */
    oddsScore: number;
}

/** Pick after the confidence floor and tier ranking. */
interface RankedPick extends Omit<BatchedPick, 'keyStats'> {
    tier: PickTier;
}

export type PickTier = 'vip' | 'paid' | 'free';

function parsePicks(value: unknown): BatchedPick[] {
    if (!Array.isArray(value)) return [];
    const picks: BatchedPick[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) continue;
        const fixtureId = trimmed(entry.fixtureId) || (typeof entry.fixtureId === 'number' ? String(entry.fixtureId) : '');
        if (fixtureId === '') continue;
        // Structured validation is the only way a pick becomes publishable.
        // Invalid or legacy "Home Win"-only output is dropped rather than
        // defaulted.
        const parsed = parseStructuredPick(entry);
        if (parsed.status !== 'valid') continue;
        const market = parsed.pick.market;
        const selection = parsed.pick.selection;
        picks.push({
            fixtureId,
            homeTeam: trimmed(entry.homeTeam),
            awayTeam: trimmed(entry.awayTeam),
            league: trimmed(entry.league),
            time: trimmed(entry.time),
            suggestedBet: trimmed(entry.suggestedBet) || parsed.pick.pick,
            market,
            selection,
            line: parsed.pick.line,
            pickReason: `${formatPickLabel(market, selection, parsed.pick.line)} — ${parsed.pick.reasoning[0]}`,
            confidence: parsed.pick.confidence,
            reasoning: parsed.pick.reasoning,
            keyStats: stringArray(entry.keyStats),
            riskLevel: parsed.pick.risk,
            oddsScore: 0,
        });
    }
    return picks;
}

function parseRemovedMatches(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) continue;
        const fixtureId = trimmed(entry.fixtureId) || (typeof entry.fixtureId === 'number' ? String(entry.fixtureId) : '');
        if (fixtureId !== '') out.push(fixtureId);
    }
    return out;
}

// --- Prompts for the automated flow ---

function describePrediction(prediction: ApiFixturePrediction | undefined): string {
    const parts: string[] = [];
    const percent = prediction?.percent;
    if (percent) {
        const values = [
            percent.home !== undefined ? `home ${percent.home}%` : null,
            percent.draw !== undefined ? `draw ${percent.draw}%` : null,
            percent.away !== undefined ? `away ${percent.away}%` : null,
        ].filter((v): v is string => v !== null);
        if (values.length > 0) parts.push(`API percents: ${values.join(', ')}`);
    }
    if (prediction?.advice) parts.push(`API advice: ${prediction.advice}`);
    const form = prediction?.form;
    if (form && (form.home !== undefined || form.away !== undefined)) {
        parts.push(`API form: home ${form.home ?? '?'} / away ${form.away ?? '?'}`);
    }
    return parts.join(' | ');
}

function hasPredictionData(prediction: ApiFixturePrediction): boolean {
    if (prediction.advice && prediction.advice.length > 0) return true;
    const percent = prediction.percent;
    if (percent && (percent.home !== undefined || percent.draw !== undefined || percent.away !== undefined)) return true;
    const form = prediction.form;
    return Boolean(form && (form.home !== undefined || form.away !== undefined));
}

function buildAnalystPrompt(shortlist: StoredMatchContext[], predictions: Map<number, ApiFixturePrediction>): string {
    const lines = shortlist.map((m) => {
        const prediction = predictions.get(m.id);
        const detail = describePrediction(prediction);
        const base = [
            String(m.id),
            `${m.homeTeam} vs ${m.awayTeam}`,
            `| ${m.league}`,
            `| ${m.date}`,
        ];
        if (detail) base.push(`| ${detail}`);
        if (m.oddsScore > 0) base.push(`| best odds ${m.oddsScore}`);
        return base.join(' ');
    });
    return `Analyze ${shortlist.length} football fixtures from the list below and suggest the best picks. Use the API-Football percents, advice, form and any stored odds where present.

Evaluate several markets per fixture: 1X2, double chance, draw no bet, goal totals at 1.5/2.5/3.5, both teams to score, first-half goals, first-half result, team totals, win to nil and Asian handicap. Choose the single market with the best supported probability and risk, not the favourite by default. Avoid 1X2 unless the evidence for a clear winner is strong, and prefer markets with enough odds value. Lower confidence when information is missing.

Allowed markets and selections (ONLY these can be graded from the final score): ${marketMenuText()}.

Return JSON:
{
  "picks": [{ "fixtureId": "id", "homeTeam": "...", "awayTeam": "...", "league": "...", "time": "...", "market": "total_goals", "selection": "over", "line": 2.5, "pick": "Over 2.5 Goals", "suggestedBet": "Over 2.5 Goals", "confidence": 78, "reasoning": ["...", "...", "..."], "keyStats": ["..."], "riskLevel": "medium" }]
}

Fixtures:
${lines.join('\n')}`;
}

function buildVerifierPrompt(picks: BatchedPick[]): string {
    const lines = picks.map((pick, i) =>
        `${i + 1}. ${pick.fixtureId} | ${pick.homeTeam} vs ${pick.awayTeam} | ${pick.league} | ${pick.market} ${pick.selection}${pick.line !== null ? ` ${pick.line}` : ''} (${pick.suggestedBet}) | conf ${pick.confidence} | risk ${pick.riskLevel} | ${pick.reasoning.join('; ')}`,
    );
    return `Verify these ${picks.length} recommendations. Be conservative; remove picks without evidence. Re-check each chosen market and selection against the evidence and replace it with a safer market when needed. Return the same structure as the analyst, using only these allowed markets and selections: ${marketMenuText()}.

Return JSON:
{
  "verified": true/false,
  "adjustedRecommendations": [same shape as the picks, including market, selection, line and pick],
  "removedMatches": [{ "fixtureId": "id", "reason": "why removed" }],
  "verificationNotes": ["..."]
}

Picks:
${lines.join('\n')}`;
}

/** A stored af-* match as used by the DeepSeek prompts and ranking — the
 * analogue of the old ApiFootballFixture shortlist, now read from the
 * matches table (lib/sync-fixtures.ts). */
interface StoredMatchContext {
    /** Parsed API-Football fixture id (matches.external_id is `af-<id>`). */
    id: number;
    /** matches.external_id (`af-<id>`). */
    externalId: string;
    /** matches.id (the Supabase uuid). */
    dbId: string;
    homeTeam: string;
    awayTeam: string;
    league: string;
    /** Country from details (stored by syncFixtures). */
    country?: string;
    /** Kickoff (matches.kickoff). */
    date: string;
    status: string;
    /** Highest stored decimal odd for the fixture (0 when none). */
    oddsScore: number;
}

/** Highest stored decimal odd, used as the ranking tie-break. */
function oddsScoreOfRow(row: MatchRow): number {
    const odds = row.odds;
    if (!odds) return 0;
    const values = [odds.home, odds.away, odds.draw]
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    return values.length > 0 ? Math.max(...values) : 0;
}

/** Country of a stored match from the details jsonb (undefined when unset). */
function storedCountry(row: MatchRow): string | undefined {
    const value = row.details?.country;
    return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The stored matches to analyse for a date: rows with an `af-` external id
 * and tier 'unassigned' that have no prediction yet and are not started. */
async function getStoredPendingMatches(db: SupabaseClient, date: string): Promise<StoredMatchContext[]> {
    const { data } = await db
        .from('matches')
        .select('*')
        .like('external_id', 'af-%')
        .eq('tier', 'unassigned')
        .is('ai_prediction', null)
        .eq('match_date', date)
        .order('kickoff', { ascending: true })
        .limit(MAX_PREDICTION_CALLS);

    const contexts: StoredMatchContext[] = [];
    for (const row of (data ?? []) as MatchRow[]) {
        const externalId = row.external_id ?? '';
        const id = Number(externalId.slice(3));
        if (!Number.isInteger(id) || id <= 0) continue;
        if (isStatusStarted(row.status)) continue;
        contexts.push({
            id,
            externalId,
            dbId: row.id,
            homeTeam: row.home_team,
            awayTeam: row.away_team,
            league: row.league,
            country: storedCountry(row),
            date: row.kickoff,
            status: row.status,
            oddsScore: oddsScoreOfRow(row),
        });
    }
    return contexts;
}

/** Picks proposed for publication when AUTO_PUBLISH is "false": they are
 * created as unassigned matches, and the Analysis page offers "Publish
 * all" to apply the proposed tiers. */
export interface ProposedPick {
    externalId: string;
    fixtureId: string;
    homeTeam: string;
    awayTeam: string;
    league: string;
    tier: PickTier;
    confidence: number;
    suggestedBet: string;
    market: PickMarket;
    selection: string;
    line: number | null;
    pickReason: string;
}

export interface RunAutomatedAnalysisResult {
    /** Stored af- matches for the date (read before analysis). */
    fixturesFound: number;
    /** Shortlisted matches (priority first), capped at MAX_PREDICTION_CALLS. */
    shortlisted: number;
    predictionsOk: number;
    predictionsFailed: number;
    /** Picks kept by the verifier with confidence ≥ MIN_CONFIDENCE and ranked. */
    analysed: number;
    published: { vip: number; paid: number; free: number; unassigned: number };
    autoPublished: boolean;
    proposedPicks: ProposedPick[];
    errors: string[];
    verified: boolean;
    removedCount: number;
}

/** Automated daily picks run: read the STORED af- matches for the date
 * (sync them via syncFixtures first when none are stored), shortlist
 * (priority matches first), fetch /predictions for each, send the shortlist
 * (with API percentages/advice/form) to the DeepSeek analyst + verifier in
 * ONE batched call, keep picks with confidence ≥ MIN_CONFIDENCE, rank them
 * (VIP_COUNT → vip, PAID_COUNT → paid, FREE_COUNT → free) and UPDATE the
 * existing stored rows (tier, ai_prediction) — no duplicate inserts. */
export async function runAutomatedAnalysis(
    db: SupabaseClient,
    input: { date: string },
): Promise<RunAutomatedAnalysisResult> {
    const deepSeekApiKey = process.env.DEEPSEEK_API_KEY?.trim();
    if (!deepSeekApiKey) throw new Error('DEEPSEEK_API_KEY is not configured');
    const errors: string[] = [];

    // 1. Read the STORED af- matches for the date (tier 'unassigned', no
    //    prediction yet, not started). Sync first only if none are stored.
    let stored = await getStoredPendingMatches(db, input.date);
    if (stored.length === 0) {
        const sync = await syncFixtures(db, input.date);
        errors.push(...sync.errors);
        stored = await getStoredPendingMatches(db, input.date);
    }
    const fixturesFound = stored.length;
    if (fixturesFound === 0) throw new Error(`No fixtures found for ${input.date}`);
    const byExternalId = new Map(stored.map((m) => [m.externalId, m]));

    // 2. Shortlist: priority matches first, then the rest; cap at
    //    MAX_PREDICTION_CALLS.
    const prioritySet = new Set(stored.filter(isPriorityStoredMatch).map((m) => m.id));
    const shortlist = [
        ...stored.filter((m) => prioritySet.has(m.id)),
        ...stored.filter((m) => !prioritySet.has(m.id)),
    ].slice(0, MAX_PREDICTION_CALLS);
    const shortlisted = shortlist.length;

    // 3. /predictions?fixture= for each shortlisted match (≤ MAX_PREDICTION_CALLS).
    const predictions = new Map<number, ApiFixturePrediction>();
    for (const match of shortlist) {
        const result = await fetchFixturePrediction(match.id, 'analysis');
        if (result.ok && result.prediction && hasPredictionData(result.prediction)) {
            predictions.set(match.id, result.prediction);
        } else {
            errors.push(`predictions ${match.id}: ${result.error ?? 'no prediction returned'}`);
        }
    }
    const predictionsOk = predictions.size;
    const predictionsFailed = shortlist.length - predictionsOk;

    // 4. ONE batched DeepSeek call: analyst, then verifier.
    const analystOut = await callDeepSeek(SYSTEM_PROMPT_API_ANALYST, buildAnalystPrompt(shortlist, predictions), deepSeekApiKey);
    const analystPicks = parsePicks(analystOut.picks);
    const verifierOut = await callDeepSeek(SYSTEM_PROMPT_API_VERIFIER, buildVerifierPrompt(analystPicks), deepSeekApiKey);
    const verifierPicks = parsePicks(verifierOut.adjustedRecommendations);
    const verified = typeof verifierOut.verified === 'boolean' ? verifierOut.verified : false;
    const removedCount = parseRemovedMatches(verifierOut.removedMatches).length;

    // 5. Keep picks with confidence ≥ MIN_CONFIDENCE; rank by confidence,
    //    then lower risk, then apply the tier budgets with the soft diversity
    //    rule (top VIP_COUNT → vip, next PAID_COUNT → paid, next FREE_COUNT
    //    → free).
    const seen = new Set<string>();
    const oddsById = new Map(stored.map((match) => [match.id, match.oddsScore]));
    const sorted: BatchedPick[] = [];
    for (const pick of verifierPicks) {
        if (pick.confidence < MIN_CONFIDENCE || seen.has(pick.fixtureId)) continue;
        seen.add(pick.fixtureId);
        sorted.push({ ...pick, oddsScore: oddsById.get(Number(pick.fixtureId)) ?? 0 });
    }
    const riskRank: Record<'low' | 'medium' | 'high', number> = { low: 0, medium: 1, high: 2 };
    sorted.sort(
        (a, b) =>
            b.confidence - a.confidence ||
            riskRank[a.riskLevel] - riskRank[b.riskLevel] ||
            b.oddsScore - a.oddsScore,
    );
    const rankedPicks: RankedPick[] = [];
    const remaining = [...sorted];
    const tierBudgets: Array<[PickTier, number]> = [['vip', VIP_COUNT], ['paid', PAID_COUNT], ['free', FREE_COUNT]];
    for (const [tier, budget] of tierBudgets) {
        const chosen = selectDiverse(
            remaining,
            budget,
            (pick) => pickKeyOf(pick.market, pick.selection),
            (pick) => pick.confidence,
        );
        for (const pick of chosen) {
            const index = remaining.indexOf(pick);
            if (index >= 0) remaining.splice(index, 1);
            rankedPicks.push({ ...pick, tier });
        }
    }

    // 6. UPDATE the stored rows (tier, ai_prediction) instead of inserting duplicates.
    const autoPublish = process.env.AUTO_PUBLISH?.toLowerCase() !== 'false';
    const updateOutcome = await updateStoredPicks(db, rankedPicks, autoPublish, byExternalId);
    errors.push(...updateOutcome.errors);

    // 7. At most one summary alert per run, only if SEND_SUMMARY_ALERT is "true".
    if (process.env.SEND_SUMMARY_ALERT?.toLowerCase() === 'true') {
        try {
            await createAlert(db, {
                title: 'Daily Picks Ready',
                body: `Analysed ${rankedPicks.length} fixtures — published ${updateOutcome.vip + updateOutcome.paid + updateOutcome.free} picks (VIP ${updateOutcome.vip}, Paid ${updateOutcome.paid}, Free ${updateOutcome.free}).`,
            });
        } catch (alertError) {
            errors.push(`summary alert: ${alertError instanceof Error ? alertError.message : String(alertError)}`);
        }
    }

    console.log(`[AnalysisRun] Done for ${input.date}: stored=${fixturesFound} shortlisted=${shortlisted} predictions=${predictionsOk}/${predictionsFailed} picks=${rankedPicks.length} updated=${updateOutcome.vip + updateOutcome.paid + updateOutcome.free + updateOutcome.unassigned}`);

    return {
        fixturesFound,
        shortlisted,
        predictionsOk,
        predictionsFailed,
        analysed: rankedPicks.length,
        published: {
            vip: updateOutcome.vip,
            paid: updateOutcome.paid,
            free: updateOutcome.free,
            unassigned: autoPublish ? 0 : updateOutcome.unassigned,
        },
        autoPublished: autoPublish,
        proposedPicks: autoPublish
            ? []
            : rankedPicks.map((pick) => ({
                externalId: `af-${pick.fixtureId}`,
                fixtureId: pick.fixtureId,
                homeTeam: pick.homeTeam,
                awayTeam: pick.awayTeam,
                league: pick.league,
                tier: pick.tier,
                confidence: pick.confidence,
                suggestedBet: pick.suggestedBet,
                market: pick.market,
                selection: pick.selection,
                line: pick.line,
                pickReason: pick.pickReason,
            })),
        errors,
        verified,
        removedCount,
    };
}

/** Outcome of updateStoredPicks. */
interface UpdatePicksOutcome {
    vip: number;
    paid: number;
    free: number;
    unassigned: number;
    errors: string[];
}

/** UPDATE the stored af-* rows (tier, ai_prediction) for the ranked picks.
 * The rows were stored by syncFixtures and are still tier 'unassigned', so
 * this updates rather than duplicating them. Rows that are missing are
 * skipped. */
async function updateStoredPicks(
    db: SupabaseClient,
    picks: RankedPick[],
    autoPublish: boolean,
    byExternalId: Map<string, StoredMatchContext>,
): Promise<UpdatePicksOutcome> {
    const outcome: UpdatePicksOutcome = { vip: 0, paid: 0, free: 0, unassigned: 0, errors: [] };
    const now = nowIso();

    for (const pick of picks) {
        const externalId = `af-${pick.fixtureId}`;
        const stored = byExternalId.get(externalId);
        if (!stored) {
            outcome.errors.push(`no stored match for ${externalId}`);
            continue;
        }
        const tier: MatchTier = autoPublish ? pick.tier : 'unassigned';
        const { error } = await db
            .from('matches')
            .update({
                tier,
                ai_prediction: {
                    prediction: `${pick.homeTeam} vs ${pick.awayTeam} — ${pick.suggestedBet}`,
                    confidence: pick.confidence,
                    reasoning: pick.reasoning,
                    suggestedBet: pick.suggestedBet,
                    risk: pick.riskLevel,
                    pick: pick.suggestedBet,
                    market: pick.market,
                    selection: pick.selection,
                    line: pick.line,
                    generatedAt: now,
                },
            })
            .eq('id', stored.dbId);
        if (error) {
            const message = error.message || 'unknown update error';
            outcome.errors.push(`update ${externalId}: ${message}`);
            console.error(`[AnalysisRun] Update failed for ${externalId}:`, message);
            continue;
        }
        if (autoPublish) outcome[pick.tier] += 1;
        else outcome.unassigned += 1;
    }
    return outcome;
}

/** Publish proposed picks: apply the proposed tier to matches that are still
 * 'unassigned' (the "Publish all" button on the Analysis page). */
export async function publishProposedPicks(
    db: SupabaseClient,
    picks: Array<{ externalId: string; tier: PickTier }>,
): Promise<{ applied: number; errors: string[] }> {
    const errors: string[] = [];
    let applied = 0;
    const byExternalId = new Map<string, PickTier>();
    for (const pick of picks) byExternalId.set(pick.externalId, pick.tier);

    for (const [externalId, tier] of byExternalId) {
        const existing = await getById(db, externalId);
        if (!existing) {
            errors.push(`match ${externalId} not found`);
            continue;
        }
        if (existing.matchType === 'unassigned') {
            const { error } = await db.from('matches').update({ tier }).eq('id', existing._id);
            if (error) errors.push(`${externalId}: ${error.message}`);
            else applied += 1;
        }
    }
    return { applied, errors };
}

/** Analysis tier applied by approveAnalysis (type tag written to matches). */
export type AnalysisTier = MatchTier;
