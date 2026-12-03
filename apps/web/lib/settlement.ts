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
import { isFinalStatus } from '@/lib/match-utils';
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
export function scoresFromRow(row: MatchRow): MatchScores {
    const score = parsePair(row.score);
    const details = (row.details ?? {}) as Record<string, unknown>;
    return {
        home: score.home,
        away: score.away,
        htHome: detailNumber(details, 'htHomeScore', 'halfTimeHomeScore'),
        htAway: detailNumber(details, 'htAwayScore', 'halfTimeAwayScore'),
        stats: statisticsFromRow(row),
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
    let engineReason = '';
    if (mode === 'auto') {
        const graded = gradePickDetailed(input, scores);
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
    for (const row of rows) {
        // Admin results are authoritative: never overwrite them unless forced.
        if (!options.force && (hasResult(row) || row.settled_by === 'admin')) {
            summary.skipped += 1;
            continue;
        }
        const scores = scoresFromRow(row);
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

/**
 * Bulk "Settle all pending": every published finished tip without a result.
 * Uses the shared engine first and the AI fallback where needed.
 */
export async function settlePendingMatches(
    db: SupabaseClient,
    options: SettlementOptions = {},
    limit = 200,
): Promise<SettlementSummary> {
    const { data, error } = await db
        .from('matches')
        .select('*')
        .in('tier', ['free', 'paid', 'vip'])
        .or('status.eq.Finished,status.eq.FT,status.eq.finished,is_history.eq.true')
        .limit(Math.max(1, Math.min(500, limit)));
    if (error) throw new Error(`Failed to load pending settlements: ${error.message}`);
    const rows = ((data ?? []) as MatchRow[]).filter((row) => !hasResult(row) && row.settled_by !== 'admin');
    return settleRows(db, rows, { mode: 'auto', ...options }, undefined);
}
