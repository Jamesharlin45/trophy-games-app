/**
 * Shared settlement pipeline used by the scheduled results sync, the older
 * `af-*` settle job, the admin single/bulk endpoints and manual result entry.
 *
 * Every path grades with the same deterministic engine, optionally asks
 * DeepSeek when the engine cannot decide, and writes the same audit fields
 * (`settled_by`, `settle_reason`, `details.settlement`).
 *
 * AI safety:
 *  - at most `SettlementAiBudget.max` (default 15) settlements per run,
 *  - a 401/402 from DeepSeek stops the run immediately,
 *  - a pick settled by an admin is never overwritten unless `force` is set.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { fetchFixtureResults, getRateLimitRemaining } from './api-football';
import { fixtureIdFromExternalId, isFinalStatus } from './match-utils';
import { recordAudit } from './db/audit';
import { loadMatchStats, upsertMatchStats } from './db/match-stats';
import type { MatchRow } from './db/types';
import {
    gradePickDetailed,
    pickText,
    type MatchScores,
    type MatchStatistics,
    type PickInput,
    type SettlementOutcome,
    type SettlementSource,
    type StatPair,
} from './grading';
import {
    createDeepSeekSettlementClient,
    isSettlementAiFatal,
    type SettlementAiClient,
    type SettlementAiRequest,
} from './settlement-ai';

export type { SettlementOutcome, SettlementSource } from './grading';

export type SettlementMode = 'auto' | 'ai' | 'admin';

export interface SettlementDecision {
    outcome: SettlementOutcome | null;
    source: SettlementSource | 'none';
    reason: string;
    market: string;
    model?: string;
}

/** Per-run AI budget. `max` settlements, not HTTP attempts. */
export class SettlementAiBudget {
    calls = 0;
    stopped = false;
    stoppedReason = '';

    constructor(readonly max = 15) {}

    get remaining(): number {
        return Math.max(0, this.max - this.calls);
    }

    canCall(): boolean {
        return !this.stopped && this.calls < this.max;
    }

    take(): void {
        this.calls += 1;
    }

    stop(reason: string): void {
        this.stopped = true;
        this.stoppedReason = reason;
    }
}

export function createSettlementBudget(max = 15): SettlementAiBudget {
    return new SettlementAiBudget(max);
}

export interface SettlementOptions {
    /** Injected for tests; when omitted a DeepSeek client is created if configured. */
    aiClient?: SettlementAiClient | null;
    /** Set false to leave ungradable picks for an admin without calling DeepSeek. */
    useAi?: boolean;
    now?: string;
    /** A cancelled/postponed fixture voids the pick without grading. */
    voidReason?: string | null;
    /** Force a re-grade of a row that already has a result. */
    force?: boolean;
    /** 'auto' = engine then AI, 'ai' = DeepSeek only. */
    mode?: 'auto' | 'ai';
    /** Shared across a run so the 15-call cap and fatal stop are global. */
    budget?: SettlementAiBudget;
    /** Test seam: fixture fetcher used by the auto-settle run. Defaults to lib/api-football. */
    fetchFixtureResults?: typeof fetchFixtureResults;
    /** Test seam: rate-limit reader used by the auto-settle budget guard. Defaults to lib/api-football. */
    getRateLimitRemaining?: typeof getRateLimitRemaining;
}

export interface SettlementFailure {
    id: string;
    market: string;
    reason: string;
}

export interface SettlementSummary {
    requested: number;
    found: number;
    settled: number;
    skipped: number;
    won: number;
    lost: number;
    void: number;
    aiUsed: number;
    aiStopped: string | null;
    errors: string[];
    /** Up to 10 picks that could not be settled, with their reason. */
    pending: SettlementFailure[];
}

function emptySummary(requested = 0): SettlementSummary {
    return {
        requested,
        found: 0,
        settled: 0,
        skipped: 0,
        won: 0,
        lost: 0,
        void: 0,
        aiUsed: 0,
        aiStopped: null,
        errors: [],
        pending: [],
    };
}

function parsePair(value: unknown): { home: number | null; away: number | null } {
    if (typeof value !== 'string') return { home: null, away: null };
    const parts = value.split('-');
    if (parts.length !== 2) return { home: null, away: null };
    const home = Number(parts[0]);
    const away = Number(parts[1]);
    return {
        home: Number.isFinite(home) ? home : null,
        away: Number.isFinite(away) ? away : null,
    };
}

function detailNumber(details: Record<string, unknown>, ...keys: string[]): number | null {
    for (const key of keys) {
        const value = details[key];
        if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return null;
}

function statPairFromDetails(details: Record<string, unknown>, pattern: RegExp): StatPair | null {
    const stats = details.stats;
    if (!Array.isArray(stats)) return null;
    for (const entry of stats) {
        if (!entry || typeof entry !== 'object') continue;
        const object = entry as Record<string, unknown>;
        const label = typeof object.label === 'string' ? object.label : '';
        const home = typeof object.home === 'number' ? object.home : null;
        const away = typeof object.away === 'number' ? object.away : null;
        if (pattern.test(label) && home !== null && away !== null) return { home, away };
    }
    return null;
}

function statisticsFromRow(row: MatchRow): MatchStatistics | null {
    const details = (row.details ?? {}) as Record<string, unknown>;
    const corners = statPairFromDetails(details, /corner/i);
    const cards = statPairFromDetails(details, /card/i);
    if (!corners && !cards) return null;
    return {
        ...(corners ? { corners } : {}),
        ...(cards ? { cards } : {}),
    };
}

function statisticsText(stats: MatchStatistics | null | undefined): string | null {
    if (!stats) return null;
    const parts: string[] = [];
    if (stats.corners) parts.push(`corners ${stats.corners.home}-${stats.corners.away}`);
    if (stats.cards) parts.push(`cards ${stats.cards.home}-${stats.cards.away}`);
    return parts.length > 0 ? parts.join(', ') : null;
}

/** Scores from the stored row (used by admin/manual settlement). */
export function scoresFromRow(row: MatchRow, storedStats?: MatchStatistics | null): MatchScores {
    const score = parsePair(row.score);
    const details = (row.details ?? {}) as Record<string, unknown>;
    return {
        home: score.home,
        away: score.away,
        htHome: detailNumber(details, 'htHomeScore', 'halfTimeHomeScore'),
        htAway: detailNumber(details, 'htAwayScore', 'halfTimeAwayScore'),
        stats: storedStats ?? statisticsFromRow(row),
    };
}

/** Structured AI fields are preferred; free text stays supported. */
export function pickInputOf(row: MatchRow): PickInput {
    const ai = row.ai_prediction;
    return {
        text: ai?.pick ?? ai?.suggestedBet ?? ai?.prediction ?? '',
        market: ai?.market ?? '',
        selection: ai?.selection ?? '',
        line: typeof ai?.line === 'number' && Number.isFinite(ai.line) ? ai.line : null,
        homeName: row.home_team,
        awayName: row.away_team,
    };
}

export function hasResult(row: MatchRow): boolean {
    return row.result !== null && row.result !== undefined && String(row.result).trim() !== '' && row.result !== 'pending';
}

function reasonOf(value: unknown, fallback: string): string {
    return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 300) : fallback;
}

function aiRequestFor(row: MatchRow, scores: MatchScores, market: string): SettlementAiRequest {
    return {
        market,
        homeTeam: row.home_team,
        awayTeam: row.away_team,
        homeScore: typeof scores.home === 'number' ? scores.home : null,
        awayScore: typeof scores.away === 'number' ? scores.away : null,
        htHomeScore: typeof scores.htHome === 'number' ? scores.htHome : null,
        htAwayScore: typeof scores.htAway === 'number' ? scores.htAway : null,
        status: row.status,
        statistics: statisticsText(scores.stats),
    };
}

function pendingReason(budget: SettlementAiBudget | undefined, fallback: string): string {
    if (budget?.stopped) return budget.stoppedReason || 'AI settlement stopped';
    if (budget && !budget.canCall()) return 'AI settlement budget reached (max 15 per run)';
    return fallback;
}

/**
 * Decide an outcome without writing to the database. The AI step is optional
 * and never blocks grading: a failed/ungradable AI answer leaves the pick for
 * an admin with a reason that is safe to display.
 */
export async function decideSettlement(
    row: MatchRow,
    scores: MatchScores,
    options: SettlementOptions = {},
): Promise<SettlementDecision> {
    const input = pickInputOf(row);
    const market = pickText(input);
    if (options.voidReason) {
        return {
            outcome: 'void',
            source: 'auto',
            reason: `fixture status ${options.voidReason}`,
            market,
        };
    }

    const mode = options.mode ?? 'auto';
    const graded = gradePickDetailed(input, scores);
    // Corners/cards can only be graded from real fixture statistics. When the
    // API did not return them, leave the pick pending instead of asking the AI
    // to guess a total — even in an explicit AI mode.
    if (/statistics unavailable/i.test(graded.reason)) {
        return { outcome: null, source: 'none', reason: graded.reason, market: graded.market };
    }
    let engineReason = '';
    if (mode === 'auto') {
        if (graded.outcome !== null) {
            return {
                outcome: graded.outcome,
                source: 'auto',
                reason: graded.reason,
                market: graded.market,
            };
        }
        engineReason = graded.reason;
        if (options.useAi === false) {
            return { outcome: null, source: 'none', reason: engineReason, market };
        }
    }

    const client = options.aiClient === undefined ? createDeepSeekSettlementClient() : options.aiClient;
    if (!client) {
        return {
            outcome: null,
            source: 'none',
            reason: pendingReason(options.budget, 'AI settlement is not configured'),
            market,
        };
    }
    if (options.budget && !options.budget.canCall()) {
        return {
            outcome: null,
            source: 'none',
            reason: pendingReason(options.budget, 'AI settlement budget reached (max 15 per run)'),
            market,
        };
    }
    options.budget?.take();
    try {
        const answer = await client.settle(aiRequestFor(row, scores, market));
        if (answer.outcome !== null) {
            return {
                outcome: answer.outcome,
                source: 'ai',
                reason: reasonOf(answer.reason, 'AI settled the pick'),
                market,
                ...(answer.model ? { model: answer.model } : {}),
            };
        }
        return {
            outcome: null,
            source: 'none',
            reason: reasonOf(answer.reason, engineReason || 'AI could not settle the pick'),
            market,
        };
    } catch (error) {
        if (isSettlementAiFatal(error)) {
            options.budget?.stop(error.message);
            return { outcome: null, source: 'none', reason: error.message, market };
        }
        return {
            outcome: null,
            source: 'none',
            reason: error instanceof Error ? error.message : 'AI settlement failed',
            market,
        };
    }
}

/** Database columns shared by every settlement path. */
export function settlementUpdates(
    row: MatchRow,
    decision: SettlementDecision,
    scores: MatchScores,
    options: SettlementOptions = {},
    forcedSource?: SettlementSource,
): Record<string, unknown> | null {
    if (decision.outcome === null) return null;
    const source: SettlementSource = forcedSource
        ?? (decision.source === 'none' ? 'admin' : decision.source);
    const previous = (row.details ?? {}) as Record<string, unknown>;
    const previousSettlement = previous.settlement && typeof previous.settlement === 'object'
        ? (previous.settlement as Record<string, unknown>)
        : {};
    const settlement = {
        ...previousSettlement,
        outcome: decision.outcome,
        market: decision.market || null,
        reason: decision.reason,
        source,
        homeScore: typeof scores.home === 'number' ? scores.home : null,
        awayScore: typeof scores.away === 'number' ? scores.away : null,
        htHomeScore: typeof scores.htHome === 'number' ? scores.htHome : null,
        htAwayScore: typeof scores.htAway === 'number' ? scores.htAway : null,
        settledAt: options.now ?? nowIso(),
        ...(decision.model ? { model: decision.model } : {}),
    };
    return {
        result: decision.outcome === 'won' ? 'win' : decision.outcome === 'lost' ? 'lose' : 'void',
        is_history: true,
        settled_by: source,
        settle_reason: decision.reason,
        settled_at: settlement.settledAt,
        details: { ...previous, settlement },
    };
}

export interface AppliedSettlement {
    decision: SettlementDecision;
    updates: Record<string, unknown>;
}

/** Decide and build the update without writing (all callers use one update). */
export async function prepareSettlement(
    row: MatchRow,
    scores: MatchScores,
    options: SettlementOptions = {},
    forcedSource?: SettlementSource,
): Promise<AppliedSettlement | null> {
    const decision = await decideSettlement(row, scores, options);
    const updates = settlementUpdates(row, decision, scores, options, forcedSource);
    return updates ? { decision, updates } : null;
}

async function loadRowsByIds(db: SupabaseClient, ids: string[]): Promise<MatchRow[]> {
    const rows: MatchRow[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < ids.length; i += 200) {
        const batch = ids.slice(i, i + 200);
        for (const column of ['id', 'external_id'] as const) {
            const { data, error } = await db.from('matches').select('*').in(column, batch);
            if (error) throw new Error(`Failed to load matches for settlement: ${error.message}`);
            for (const candidate of (data ?? []) as MatchRow[]) {
                if (!seen.has(candidate.id)) {
                    seen.add(candidate.id);
                    rows.push(candidate);
                }
            }
        }
    }
    return rows;
}

function recordDecision(summary: SettlementSummary, decision: SettlementDecision): void {
    if (decision.outcome === 'won') summary.won += 1;
    else if (decision.outcome === 'lost') summary.lost += 1;
    else if (decision.outcome === 'void') summary.void += 1;
    if (decision.source === 'ai') summary.aiUsed += 1;
}

function pushPending(summary: SettlementSummary, row: MatchRow, decision: SettlementDecision): void {
    if (summary.pending.length >= 10) return;
    summary.pending.push({
        id: row.external_id ?? row.id,
        market: decision.market || '(no market)',
        reason: decision.reason,
    });
}

/** Settle an explicit set of rows with the shared pipeline. */
async function settleRows(
    db: SupabaseClient,
    rows: MatchRow[],
    options: SettlementOptions,
    forcedSource: SettlementSource | undefined,
): Promise<SettlementSummary> {
    const summary = emptySummary(rows.length);
    summary.found = rows.length;
    const storedStats = await loadMatchStats(db, rows.map((row) => row.id));
    for (const row of rows) {
        // Admin results are authoritative: never overwrite them unless forced.
        if (!options.force && (hasResult(row) || row.settled_by === 'admin')) {
            summary.skipped += 1;
            continue;
        }
        const scores = scoresFromRow(row, storedStats.get(row.id) ?? null);
        const decision = await decideSettlement(row, scores, options);
        const updates = settlementUpdates(row, decision, scores, options, forcedSource);
        if (!updates) {
            summary.skipped += 1;
            summary.errors.push(`${row.external_id ?? row.id}: ${decision.reason}`);
            pushPending(summary, row, decision);
            continue;
        }
        if (!isFinalStatus(row.status)) updates.status = 'Finished';
        const { error } = await db.from('matches').update(updates).eq('id', row.id);
        if (error) {
            summary.errors.push(`${row.external_id ?? row.id}: ${error.message}`);
            continue;
        }
        summary.settled += 1;
        recordDecision(summary, decision);
    }
    if (options.budget) {
        summary.aiStopped = options.budget.stopped ? options.budget.stoppedReason : null;
    }
    return summary;
}

/**
 * Admin single/bulk settlement for explicit ids. `mode` selects the engine
 * ('auto' = engine then AI, 'ai' = DeepSeek only). Existing results and
 * admin-settled rows are skipped unless `force` is set.
 */
export async function settleSelectedMatches(
    db: SupabaseClient,
    ids: string[],
    options: SettlementOptions = {},
): Promise<SettlementSummary> {
    const requested = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
    if (requested.length === 0) return emptySummary(0);
    const rows = await loadRowsByIds(db, requested);
    return settleRows(db, rows, options, undefined);
}

const SETTLE_AFTER_MS = 105 * 60 * 1000;
const NEEDS_REVIEW_AFTER_MS = 4 * 60 * 60 * 1000;
const FINAL_STATUSES = new Set(['FT', 'AET', 'PEN']);
const VOID_STATUSES = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO']);
const API_FOOTBALL_BATCH_SIZE = 20;
const BUDGET_MIN_REMAINING = 15;

export interface AutoSettleOptions {
    db: SupabaseClient;
    now?: string | Date;
    maxMatches?: number;
    dryRun?: boolean;
    matchIds?: string[];
    aiClient?: SettlementAiClient | null;
    useAi?: boolean;
    budget?: SettlementAiBudget;
    mode?: 'auto' | 'ai';
    force?: boolean;
    /** Test seam: fixture fetcher used by the auto-settle run. Defaults to lib/api-football. */
    fetchFixtureResults?: typeof fetchFixtureResults;
    /** Test seam: rate-limit reader used by the auto-settle budget guard. Defaults to lib/api-football. */
    getRateLimitRemaining?: typeof getRateLimitRemaining;
}

export interface AutoSettlePending {
    id: string;
    reason: string;
}

export interface AutoSettleResult {
    checked: number;
    settled: number;
    won: number;
    lost: number;
    void: number;
    needsReview: number;
    leftPending: AutoSettlePending[];
    apiRequestsUsed: number;
    budgetStopped: string | null;
    dryRun: boolean;
    errors: string[];
}

function toNowMs(now?: string | Date): number {
    if (now instanceof Date) return now.getTime();
    if (typeof now === 'string') {
        const parsed = Date.parse(now);
        if (Number.isFinite(parsed)) return parsed;
    }
    return Date.now();
}

function hasPick(row: MatchRow): boolean {
    const ai = row.ai_prediction;
    const text = ai?.pick ?? ai?.suggestedBet ?? ai?.prediction ?? '';
    return typeof text === 'string' && text.trim() !== '';
}

function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

async function markNeedsReview(
    db: SupabaseClient,
    row: MatchRow,
    reason: string,
    dryRun: boolean,
): Promise<boolean> {
    if (row.needs_review === true) return false;
    if (dryRun) return true;
    const details = (row.details ?? {}) as Record<string, unknown>;
    const { error } = await db
        .from('matches')
        .update({
            needs_review: true,
            settle_reason: reason.slice(0, 300),
            details: { ...details, needsReview: { at: nowIso(), reason: reason.slice(0, 300) } },
        })
        .eq('id', row.id)
        .or('result.is.null,result.eq.pending');
    return !error;
}

function asSettlementSummary(result: AutoSettleResult, requested = 0): SettlementSummary {
    return {
        requested,
        found: result.checked,
        settled: result.settled,
        skipped: Math.max(0, result.checked - result.settled - result.needsReview),
        won: result.won,
        lost: result.lost,
        void: result.void,
        aiUsed: 0,
        aiStopped: result.budgetStopped,
        errors: result.errors,
        pending: result.leftPending.slice(0, 10).map((p) => ({ id: p.id, market: '(auto settle)', reason: p.reason })),
    };
}

/**
 * Auto-settle published matches. Canonical API used by the cron endpoint and
 * admin "Run now" action: settlePendingMatches({ db, now, maxMatches, dryRun }).
 * Also accepts the legacy (db, options, limit) signature for existing callers.
 */
export async function settlePendingMatches(
    argsOrDb: AutoSettleOptions | SupabaseClient,
    legacyOptions: SettlementOptions = {},
    legacyLimit = 200,
): Promise<SettlementSummary & AutoSettleResult> {
    // Legacy signature: settlePendingMatches(db, options, limit)
    if (typeof (argsOrDb as SupabaseClient).from === 'function') {
        const db = argsOrDb as SupabaseClient;
        const options = legacyOptions;
        const limit = legacyLimit;
        const result = await settlePendingMatchesInternal({
            db,
            maxMatches: limit,
            aiClient: options.aiClient,
            useAi: options.useAi,
            budget: options.budget,
            mode: options.mode,
            force: options.force,
            now: options.now,
            fetchFixtureResults: options.fetchFixtureResults,
            getRateLimitRemaining: options.getRateLimitRemaining,
        });
        return { ...asSettlementSummary(result, result.checked), ...result };
    }

    const args = argsOrDb as AutoSettleOptions;
    const result = await settlePendingMatchesInternal(args);
    return { ...asSettlementSummary(result, result.checked), ...result };
}

async function settlePendingMatchesInternal(args: AutoSettleOptions): Promise<AutoSettleResult> {
    const db = args.db;
    const nowMs = toNowMs(args.now);
    const now = new Date(nowMs).toISOString();
    const maxMatches = Math.max(1, Math.min(500, args.maxMatches ?? 200));
    const dryRun = args.dryRun === true;
    const budget = args.budget ?? createSettlementBudget(15);
    // Test seams: production callers use the lib/api-football implementations.
    const fetchResults = args.fetchFixtureResults ?? fetchFixtureResults;
    const rateRemaining = args.getRateLimitRemaining ?? getRateLimitRemaining;
    // Requirement: never overwrite an admin result.
    const force = false;

    const result: AutoSettleResult = {
        checked: 0,
        settled: 0,
        won: 0,
        lost: 0,
        void: 0,
        needsReview: 0,
        leftPending: [],
        apiRequestsUsed: 0,
        budgetStopped: null,
        dryRun,
        errors: [],
    };

    const selectedIds = args.matchIds && args.matchIds.length > 0
        ? [...new Set(args.matchIds.map((id) => String(id).trim()).filter(Boolean))]
        : null;

    const queryResult = selectedIds
        ? await db.from('matches').select('*').in('id', selectedIds).limit(maxMatches)
        : await db
            .from('matches')
            .select('*')
            .in('tier', ['free', 'paid', 'vip'])
            .not('external_id', 'is', null)
            .or('result.is.null,result.eq.pending')
            .order('kickoff', { ascending: true })
            .limit(maxMatches);

    const { data, error } = queryResult;
    if (error) throw new Error(`Failed to load pending settlements: ${error.message}`);

    const rows = ((data ?? []) as MatchRow[]).filter((row) => {
        if (hasResult(row)) return false;
        if (row.settled_by === 'admin') return false;
        if (!row.external_id) return false;
        if (!['free', 'paid', 'vip'].includes(row.tier ?? '')) return false;
        if (!hasPick(row)) return false;
        const kickoff = Date.parse(row.kickoff);
        if (!Number.isFinite(kickoff)) return false;
        return nowMs - kickoff >= SETTLE_AFTER_MS;
    });

    const candidates = args.matchIds && args.matchIds.length > 0
        ? rows
        : rows.filter((row) => row.needs_review !== true);

    result.checked = candidates.length;
    if (candidates.length === 0) {
        result.budgetStopped = budget.stopped ? budget.stoppedReason : null;
        return result;
    }
    const storedStats = await loadMatchStats(db, candidates.map((row) => row.id));

    // Group fixture ids into batches of 20 for fixtures?ids=id-id-...
    const idToRows = new Map<number, MatchRow[]>();
    for (const row of candidates) {
        const fixtureId = fixtureIdFromExternalId(row.external_id);
        if (fixtureId === null) {
            result.leftPending.push({ id: row.external_id ?? row.id, reason: 'invalid external_id' });
            continue;
        }
        const list = idToRows.get(fixtureId) ?? [];
        list.push(row);
        idToRows.set(fixtureId, list);
    }

    const fixtureIds = [...idToRows.keys()];
    const fixturesById = new Map<number, Awaited<ReturnType<typeof fetchFixtureResults>>[number]>();
    for (const batch of chunk(fixtureIds, API_FOOTBALL_BATCH_SIZE)) {
        const remaining = rateRemaining();
        if (remaining !== null && remaining < BUDGET_MIN_REMAINING) {
            result.budgetStopped = `API-Football budget guard: ${remaining} requests remaining (< ${BUDGET_MIN_REMAINING})`;
            break;
        }
        try {
            const fixtures = await fetchResults(batch, 'settlement');
            result.apiRequestsUsed += 1;
            for (const fixture of fixtures) fixturesById.set(fixture.id, fixture);
        } catch (err) {
            result.apiRequestsUsed += 1;
            result.errors.push(`fixtures ${batch.join('-')}: ${err instanceof Error ? err.message : String(err)}`);
        }
        const remainingAfter = rateRemaining();
        if (remainingAfter !== null && remainingAfter < BUDGET_MIN_REMAINING) {
            result.budgetStopped = `API-Football budget guard: ${remainingAfter} requests remaining (< ${BUDGET_MIN_REMAINING})`;
            break;
        }
    }

    for (const [fixtureId, rowsForFixture] of idToRows) {
        const fixture = fixturesById.get(fixtureId);
        for (const row of rowsForFixture) {
            if (hasResult(row) || row.settled_by === 'admin') continue;

            if (!fixture) {
                const kickoff = Date.parse(row.kickoff);
                if (Number.isFinite(kickoff) && nowMs - kickoff >= NEEDS_REVIEW_AFTER_MS) {
                    const reason = 'Needs review: fixture not returned by API-Football after 4 hours';
                    const marked = await markNeedsReview(db, row, reason, dryRun);
                    if (marked) result.needsReview += 1;
                    result.leftPending.push({ id: row.external_id ?? row.id, reason });
                } else {
                    result.leftPending.push({ id: row.external_id ?? row.id, reason: 'fixture not returned by API-Football' });
                }
                continue;
            }

            const status = (fixture.status || '').trim().toUpperCase();
            const isFinal = FINAL_STATUSES.has(status);
            const isVoid = VOID_STATUSES.has(status);

            if (!isFinal && !isVoid) {
                const kickoff = Date.parse(row.kickoff);
                if (Number.isFinite(kickoff) && nowMs - kickoff >= NEEDS_REVIEW_AFTER_MS) {
                    const reason = `Needs review: fixture status ${status || 'unknown'} not final after 4 hours`;
                    const marked = await markNeedsReview(db, row, reason, dryRun);
                    if (marked) result.needsReview += 1;
                    result.leftPending.push({ id: row.external_id ?? row.id, reason });
                } else {
                    result.leftPending.push({ id: row.external_id ?? row.id, reason: `not finished (${status || 'unknown'})` });
                }
                continue;
            }

            const scores: MatchScores = {
                home: fixture.homeScore,
                away: fixture.awayScore,
                htHome: fixture.htHomeScore ?? null,
                htAway: fixture.htAwayScore ?? null,
                stats: fixture.statistics ?? storedStats.get(row.id) ?? statisticsFromRow(row),
            };

            if (fixture.statistics && !dryRun) {
                try {
                    await upsertMatchStats(db, row.id, fixture.statistics, now);
                    storedStats.set(row.id, fixture.statistics);
                } catch (statsError) {
                    result.errors.push(`${row.external_id ?? row.id}: ${statsError instanceof Error ? statsError.message : String(statsError)}`);
                }
            }

            const decision = await decideSettlement(row, scores, {
                mode: args.mode ?? 'auto',
                useAi: args.useAi,
                aiClient: args.aiClient,
                budget,
                now,
                ...(isVoid ? { voidReason: status } : {}),
            });
            const updates = settlementUpdates(row, decision, scores, { now });
            if (!updates) {
                result.leftPending.push({ id: row.external_id ?? row.id, reason: decision.reason });
                result.errors.push(`${row.external_id ?? row.id}: ${decision.reason}`);
                continue;
            }

            updates.status = status;
            updates.needs_review = false;
            if (fixture.finalHomeScore !== null && fixture.finalAwayScore !== null) {
                updates.score = `${fixture.finalHomeScore}-${fixture.finalAwayScore}`;
            } else if (fixture.homeScore !== null && fixture.awayScore !== null) {
                updates.score = `${fixture.homeScore}-${fixture.awayScore}`;
            }

            if (dryRun) {
                result.settled += 1;
                recordDecision({ won: 0, lost: 0, void: 0, aiUsed: 0 } as SettlementSummary, decision);
                if (decision.outcome === 'won') result.won += 1;
                else if (decision.outcome === 'lost') result.lost += 1;
                else if (decision.outcome === 'void') result.void += 1;
                continue;
            }

            // Atomic update: never overwrite admin result and only settle when still unresolved.
            let updateQuery = db
                .from('matches')
                .update(updates)
                .eq('id', row.id);
            updateQuery = updateQuery.or('result.is.null,result.eq.pending').neq('settled_by', 'admin');
            const { data: updated, error: updateError } = await updateQuery.select('id');

            if (updateError) {
                result.errors.push(`${row.external_id ?? row.id}: ${updateError.message}`);
                continue;
            }
            if (!updated || updated.length === 0) {
                // Another run/admin settled it first - idempotent no-op.
                continue;
            }

            result.settled += 1;
            if (decision.outcome === 'won') result.won += 1;
            else if (decision.outcome === 'lost') result.lost += 1;
            else if (decision.outcome === 'void') result.void += 1;

            try {
                await recordAudit(db, {
                    action: 'settle',
                    targetType: 'match',
                    targetId: row.id,
                    metadata: {
                        externalId: row.external_id ?? undefined,
                        outcome: decision.outcome,
                        source: decision.source,
                        status,
                    },
                });
            } catch {
                // Audit must not break settlement.
            }

            if (process.env.NOTIFY_ON_SETTLE === 'true') {
                try {
                    const { createAlert } = await import('./db/alerts');
                    await createAlert(db, {
                        title: `Tip settled: ${decision.outcome?.toUpperCase() ?? 'VOID'}`,
                        body: `${row.home_team} vs ${row.away_team} — ${decision.reason}`.slice(0, 180),
                        data: { matchId: row.external_id ?? row.id, outcome: decision.outcome, status },
                    });
                } catch {
                    // Optional notification; settlement already persisted.
                }
            }
        }
    }

    result.budgetStopped = result.budgetStopped ?? (budget.stopped ? budget.stoppedReason : null);
    await recordAutoSettleRun(db, now, result);
    return result;
}

async function recordAutoSettleRun(db: SupabaseClient, at: string, result: AutoSettleResult): Promise<void> {
    const payload = {
        auto_settle_at: at,
        auto_settle_result: {
            checked: result.checked,
            settled: result.settled,
            won: result.won,
            lost: result.lost,
            void: result.void,
            needsReview: result.needsReview,
            leftPending: result.leftPending.slice(0, 20),
            apiRequestsUsed: result.apiRequestsUsed,
            budgetStopped: result.budgetStopped,
            dryRun: result.dryRun,
            errors: result.errors.slice(0, 20),
        },
    };
    try {
        const { data, error } = await db
            .from('sync_state')
            .update(payload)
            .eq('id', 1)
            .select('id');
        if (error) throw error;
        if (!data || data.length === 0) {
            await db.from('sync_state').upsert({ id: 1, last_synced_at: at, ...payload }, { onConflict: 'id' });
        }
    } catch {
        // Status recording should not fail the settle run.
    }
}
