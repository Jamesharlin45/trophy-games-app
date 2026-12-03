/**
 * Server-side retention cleanup for the matches table.
 *
 * The selected date is a UTC calendar date (YYYY-MM-DD) and must be strictly
 * before today. "on_date" selects matches whose effective date equals it;
 * "before_date" selects every match strictly before it. The effective date is
 * match_date (text YYYY-MM-DD) with the UTC date of kickoff as a fallback.
 * Rows with neither are never deleted; they are reported in the preview.
 *
 * Every real delete:
 *   - re-validates the guard and scopes on the server,
 *   - requires the typed DELETE confirmation and a fresh expected count,
 *   - removes child rows first (with real per-table counts),
 *   - deletes at most 300 parent rows per request,
 *   - verifies that no selected row remains before reporting success.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { hasResult, isFinalStatus, isPublishedTier, isUnpublishedPick, PUBLISHED_TIERS } from '@/lib/match-utils';
import type { MatchTier } from './types';

export const CLEANUP_SCOPES = ['unpublished', 'published_finished', 'published_open'] as const;
export type CleanupScope = (typeof CLEANUP_SCOPES)[number];
export type CleanupScopes = CleanupScope[];
export type CleanupMode = 'on_date' | 'before_date';

export const CLEANUP_BATCH_SIZE = 300;
const MAX_SAMPLES = 5;
const PAGE_SIZE = 1000;

export interface CleanupSample {
    homeTeam: string;
    awayTeam: string;
    date: string | null;
    tier: string | null;
}

export interface CleanupScopeResult {
    count: number;
    samples: CleanupSample[];
}

export interface CleanupExplanations {
    /** Matches with an effective date strictly before today (UTC). */
    totalOldMatches: number;
    /** Matches with no usable match_date and no usable kickoff. */
    nullDateMatches: number;
    /** Matches dated today or in the future — never deletable. */
    protectedTodayFuture: number;
}

export interface DeleteOldMatchesInput {
    mode?: CleanupMode;
    /** The chosen UTC date (YYYY-MM-DD). `before` is accepted as a legacy alias. */
    date?: string;
    before?: string;
    scopes: CleanupScopes;
    dryRun: boolean;
    /** Required for a real run, exactly "DELETE". */
    confirm?: string;
    /** Fresh count for the current request (preview total on the first batch). */
    expectedCount?: number;
    /** At most CLEANUP_BATCH_SIZE; the UI repeats the request until remaining is 0. */
    limit?: number;
}

export interface DeleteOldMatchesResult {
    mode: CleanupMode;
    date: string;
    dryRun: boolean;
    scopes: Record<CleanupScope, CleanupScopeResult>;
    explanations: CleanupExplanations;
    total: number;
    /** Rows deleted by this request. */
    deleted: number;
    /** Rows still eligible after this request. */
    remaining: number;
    batches: number;
    /** Actual child rows removed, keyed by table. */
    childCounts: Record<string, number>;
}

export class CleanupRequestError extends Error {
    readonly status: 400 | 404 | 409;

    constructor(message: string, status: 400 | 404 | 409) {
        super(message);
        this.name = 'CleanupRequestError';
        this.status = status;
    }
}

/** Structured failure detail returned to the UI (never contains secrets). */
export interface CleanupFailureDetail {
    step: 'children' | 'parents' | 'verify';
    table: string;
    code: string;
    constraint: string | null;
    message: string;
}

export class CleanupFailure extends Error {
    readonly detail: CleanupFailureDetail;

    constructor(detail: CleanupFailureDetail) {
        super(`${detail.step} ${detail.table} failed (${detail.code})${detail.constraint ? ` on ${detail.constraint}` : ''}: ${detail.message}`);
        this.name = 'CleanupFailure';
        this.detail = detail;
    }
}

interface CleanupRow {
    id: string;
    external_id: string | null;
    home_team: string | null;
    away_team: string | null;
    match_date: string | null;
    kickoff: string | null;
    tier: MatchTier | null;
    status: string | null;
    result: string | null;
}

interface ChildTable {
    table: string;
    column: string;
    /** Also try the external string id (access_tokens.match_id is text). */
    includeExternalIds: boolean;
}

/** Delete order matters: no child may outlive its parent. access_tokens has a
 * logical (text) match_id rather than a foreign key, but is still cleaned. */
export const MATCH_CHILD_TABLES: readonly ChildTable[] = [
    { table: 'analysis_results', column: 'match_id', includeExternalIds: false },
    { table: 'alerts', column: 'match_id', includeExternalIds: false },
    { table: 'access_tokens', column: 'match_id', includeExternalIds: true },
];

function todayUtc(): string {
    return nowIso().slice(0, 10);
}

function validateMode(value: CleanupMode | undefined): CleanupMode {
    const mode: CleanupMode = value ?? 'before_date';
    if (mode !== 'on_date' && mode !== 'before_date') {
        throw new CleanupRequestError('mode must be on_date or before_date', 400);
    }
    return mode;
}

function validateChosenDate(raw: string | undefined, mode: CleanupMode): string {
    const date = typeof raw === 'string' ? raw.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))) {
        throw new CleanupRequestError('date must be a valid YYYY-MM-DD date', 400);
    }
    const normalized = new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10);
    if (normalized !== date) throw new CleanupRequestError('date must be a valid YYYY-MM-DD date', 400);
    if (date >= todayUtc()) {
        throw new CleanupRequestError(`${mode === 'on_date' ? 'date' : 'before'} must be earlier than today (UTC)`, 400);
    }
    return date;
}

function validateScopes(scopes: CleanupScopes): CleanupScope[] {
    if (!Array.isArray(scopes) || scopes.length === 0) {
        throw new CleanupRequestError('Select at least one cleanup scope', 400);
    }
    const unique = new Set<CleanupScope>();
    for (const scope of scopes) {
        if (!CLEANUP_SCOPES.includes(scope)) {
            throw new CleanupRequestError(`Unknown scope: ${String(scope)}`, 400);
        }
        unique.add(scope);
    }
    return [...unique];
}

/** Effective retention date: match_date, then the UTC date of kickoff. */
export function effectiveDate(row: CleanupRow): string | null {
    if (typeof row.match_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.match_date)) return row.match_date;
    if (typeof row.kickoff === 'string' && row.kickoff.trim() !== '') {
        const parsed = new Date(row.kickoff);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
    }
    return null;
}

function eligibleScopes(row: CleanupRow, mode: CleanupMode, date: string): CleanupScope[] {
    const effective = effectiveDate(row);
    if (effective === null) return [];
    if (mode === 'on_date' ? effective !== date : effective >= date) return [];
    const published = isPublishedTier(row.tier);
    const finished = isFinalStatus(row.status) || hasResult(row.result);
    const scopes: CleanupScope[] = [];
    if (isUnpublishedPick(row.tier, row.external_id)) scopes.push('unpublished');
    if (published && finished) scopes.push('published_finished');
    // A published tip is only "open" when it has no result and is not final,
    // so the three scopes never double-count or delete the same row twice.
    if (published && !hasResult(row.result) && !isFinalStatus(row.status)) scopes.push('published_open');
    return scopes;
}

function sampleOf(row: CleanupRow): CleanupSample {
    return {
        homeTeam: row.home_team ?? '',
        awayTeam: row.away_team ?? '',
        date: effectiveDate(row),
        tier: row.tier ?? null,
    };
}

function emptyScopes(): Record<CleanupScope, CleanupScopeResult> {
    return {
        unpublished: { count: 0, samples: [] },
        published_finished: { count: 0, samples: [] },
        published_open: { count: 0, samples: [] },
    };
}

async function loadRows(db: SupabaseClient): Promise<CleanupRow[]> {
    const rows: CleanupRow[] = [];
    let offset = 0;
    while (true) {
        const { data, error } = await db
            .from('matches')
            .select('id, external_id, home_team, away_team, match_date, kickoff, tier, status, result')
            .order('id', { ascending: true })
            .range(offset, offset + PAGE_SIZE - 1);
        if (error) throw new Error(`Failed to load matches for cleanup: ${error.message}`);
        const page = (data ?? []) as CleanupRow[];
        rows.push(...page);
        if (page.length < PAGE_SIZE) break;
        offset += PAGE_SIZE;
    }
    return rows;
}

interface PostgrestError {
    message?: string;
    code?: string;
    details?: string | null;
    constraint?: string | null;
}

function isMissingColumnError(error: PostgrestError): boolean {
    return error.code === '42703' || /does not exist|undefined column|unrecognized/i.test(error.message ?? '');
}

function failureDetail(step: CleanupFailureDetail['step'], table: string, error: PostgrestError): CleanupFailureDetail {
    const constraint = error.constraint
        ?? (typeof error.details === 'string' ? error.details.match(/"([^"]+)"/)?.[1] ?? null : null)
        ?? (error.message ?? '').match(/constraint\s+["`]?([\w-]+)/i)?.[1]
        ?? null;
    return {
        step,
        table,
        code: error.code ?? 'UNKNOWN',
        constraint,
        message: (error.message ?? 'unknown database error').slice(0, 400),
    };
}

/** Delete child rows first and return actual per-table counts. */
export async function deleteMatchChildren(
    db: SupabaseClient,
    ids: string[],
    externalIds: string[] = [],
): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const child of MATCH_CHILD_TABLES) {
        const values = child.includeExternalIds ? [...new Set([...ids, ...externalIds])] : ids;
        if (values.length === 0) {
            counts[child.table] = 0;
            continue;
        }
        const { data, error } = await db
            .from(child.table)
            .delete()
            .in(child.column, values)
            .select('id');
        if (error) {
            if (isMissingColumnError(error)) {
                counts[child.table] = 0;
                continue;
            }
            throw new CleanupFailure(failureDetail('children', child.table, error));
        }
        counts[child.table] = Array.isArray(data) ? data.length : 0;
    }
    return counts;
}

/**
 * The single safe delete primitive shared by retention cleanup, the single-row
 * delete and "Delete selected". Children first, parents second, verification
 * last. Never reports success while a selected row remains.
 */
export async function deleteMatchRows(
    db: SupabaseClient,
    ids: string[],
    externalIds: string[] = [],
): Promise<{ deleted: number; childCounts: Record<string, number>; remaining: number }> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return { deleted: 0, childCounts: {}, remaining: 0 };
    if (uniqueIds.length > CLEANUP_BATCH_SIZE) {
        throw new CleanupRequestError(`At most ${CLEANUP_BATCH_SIZE} rows may be deleted per request`, 400);
    }
    const childCounts = await deleteMatchChildren(db, uniqueIds, externalIds);
    const { data, error } = await db.from('matches').delete().in('id', uniqueIds).select('id');
    if (error) throw new CleanupFailure(failureDetail('parents', 'matches', error));
    const deleted = Array.isArray(data) ? data.length : 0;
    const { data: left, error: verifyError } = await db
        .from('matches')
        .select('id')
        .in('id', uniqueIds);
    if (verifyError) throw new CleanupFailure(failureDetail('verify', 'matches', verifyError));
    const remaining = Array.isArray(left) ? left.length : 0;
    if (remaining > 0) {
        throw new CleanupFailure({
            step: 'verify',
            table: 'matches',
            code: 'DELETE_INCOMPLETE',
            constraint: null,
            message: `${remaining} of ${uniqueIds.length} matches still exist after deletion`,
        });
    }
    return { deleted, childCounts, remaining };
}

/** CSV for the rows that would be deleted. Only public match fields — no
 * tokens, emails, keys or other secrets are read or emitted. */
export function buildCleanupCsv(rows: CleanupRow[]): string {
    const header = ['id', 'external_id', 'date', 'kickoff', 'home_team', 'away_team', 'status', 'tier', 'result'];
    const escape = (value: unknown): string => {
        const text = value === null || value === undefined ? '' : String(value);
        return `"${text.replace(/"/g, '""')}"`;
    };
    const lines = rows.map((row) => [
        row.id,
        row.external_id,
        effectiveDate(row),
        row.kickoff,
        row.home_team,
        row.away_team,
        row.status,
        row.tier,
        row.result,
    ].map(escape).join(','));
    return [header.join(','), ...lines].join('\n');
}

interface CleanupSelection {
    rows: CleanupRow[];
    counts: Record<CleanupScope, CleanupScopeResult>;
    doomed: CleanupRow[];
    explanations: CleanupExplanations;
}

async function selectRows(
    db: SupabaseClient,
    mode: CleanupMode,
    date: string,
    scopes: CleanupScope[],
): Promise<CleanupSelection> {
    const rows = await loadRows(db);
    const counts = emptyScopes();
    const doomed: CleanupRow[] = [];
    const today = todayUtc();
    const explanations: CleanupExplanations = {
        totalOldMatches: 0,
        nullDateMatches: 0,
        protectedTodayFuture: 0,
    };
    for (const row of rows) {
        const effective = effectiveDate(row);
        if (effective === null) {
            explanations.nullDateMatches += 1;
            continue;
        }
        if (effective < today) explanations.totalOldMatches += 1;
        if (effective >= today) explanations.protectedTodayFuture += 1;
        const matchesScopes = eligibleScopes(row, mode, date).filter((scope) => scopes.includes(scope));
        if (matchesScopes.length === 0) continue;
        for (const scope of matchesScopes) {
            counts[scope].count += 1;
            if (counts[scope].samples.length < MAX_SAMPLES) counts[scope].samples.push(sampleOf(row));
        }
        doomed.push(row);
    }
    return { rows, counts, doomed, explanations };
}

/**
 * Preview or execute the cleanup. A real run needs confirm === 'DELETE' and an
 * expectedCount equal to the number currently eligible (the preview total on
 * the first batch, the remaining total on later batches). Batches are capped
 * at 300 parent rows; the caller repeats the request until remaining === 0.
 */
export async function deleteOldMatches(
    db: SupabaseClient,
    input: DeleteOldMatchesInput,
): Promise<DeleteOldMatchesResult> {
    const mode = validateMode(input.mode);
    const date = validateChosenDate(input.date ?? input.before, mode);
    const scopes = validateScopes(input.scopes);
    const limit = typeof input.limit === 'number' && Number.isSafeInteger(input.limit)
        ? Math.max(1, Math.min(CLEANUP_BATCH_SIZE, input.limit))
        : CLEANUP_BATCH_SIZE;
    const selected = await selectRows(db, mode, date, scopes);
    const total = selected.doomed.length;

    const preview: DeleteOldMatchesResult = {
        mode,
        date,
        dryRun: true,
        scopes: selected.counts,
        explanations: selected.explanations,
        total,
        deleted: 0,
        remaining: total,
        batches: 0,
        childCounts: {},
    };
    if (input.dryRun) return preview;

    if (input.confirm !== 'DELETE') {
        throw new CleanupRequestError('Type DELETE to confirm a real cleanup', 400);
    }
    if (!Number.isSafeInteger(input.expectedCount) || input.expectedCount !== total) {
        throw new CleanupRequestError(
            `Expected count changed (currently ${total}, received ${String(input.expectedCount)}). Preview again.`,
            409,
        );
    }
    if (total === 0) return { ...preview, dryRun: false };

    const batch = selected.doomed.slice(0, limit);
    const { deleted, childCounts, remaining: batchRemaining } = await deleteMatchRows(
        db,
        batch.map((row) => row.id),
        batch.map((row) => row.external_id ?? ''),
    );
    if (batchRemaining > 0 || deleted !== batch.length) {
        throw new CleanupFailure({
            step: 'verify',
            table: 'matches',
            code: 'DELETE_INCOMPLETE',
            constraint: null,
            message: `Requested ${batch.length} rows, deleted ${deleted}, ${batchRemaining} still exist`,
        });
    }

    // Recompute eligibility after the delete so "remaining" is a fact, not an
    // estimate, and success is never reported while rows are left.
    const after = await selectRows(db, mode, date, scopes);
    return {
        ...preview,
        dryRun: false,
        deleted,
        remaining: after.doomed.length,
        batches: 1,
        childCounts,
    };
}

/** Rows that would be deleted by the given preview (for the backup CSV). */
export async function cleanupRowsForBackup(
    db: SupabaseClient,
    input: DeleteOldMatchesInput,
): Promise<CleanupRow[]> {
    const mode = validateMode(input.mode);
    const date = validateChosenDate(input.date ?? input.before, mode);
    const scopes = validateScopes(input.scopes);
    const selected = await selectRows(db, mode, date, scopes);
    return selected.doomed;
}

/** Counts used by the automatic retention job; no samples, no tokens. */
export function cleanupCounts(result: DeleteOldMatchesResult): Record<CleanupScope, number> {
    return {
        unpublished: result.scopes.unpublished.count,
        published_finished: result.scopes.published_finished.count,
        published_open: result.scopes.published_open.count,
    };
}

export const CLEANUP_SCOPE_LABELS: Record<CleanupScope, string> = {
    unpublished: 'Unpublished fixtures',
    published_finished: 'Published — finished',
    published_open: 'Published — open (not settled)',
};

export { PUBLISHED_TIERS };
