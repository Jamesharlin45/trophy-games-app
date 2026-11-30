/**
 * Server-side retention cleanup for the matches table.
 *
 * The cutoff is a UTC calendar date (YYYY-MM-DD) and only rows strictly before
 * it are eligible. A row without `match_date` falls back to the UTC date of its
 * kickoff; a row with neither is skipped. There is deliberately no client-side
 * way to override this guard — the validation here runs again for every real
 * delete, including the automatic daily retention job.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { hasResult, isFinalStatus, isPublishedTier, isUnpublishedPick, PUBLISHED_TIERS } from '@/lib/match-utils';
import type { MatchTier } from './types';

export const CLEANUP_SCOPES = ['unpublished', 'published_finished', 'published_open'] as const;
export type CleanupScope = (typeof CLEANUP_SCOPES)[number];
export type CleanupScopes = CleanupScope[];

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

export interface DeleteOldMatchesInput {
    before: string;
    scopes: CleanupScopes;
    dryRun: boolean;
    /** Required for a real run, exactly "DELETE". */
    confirm?: string;
    /** Fresh dry-run total, required for a real run. */
    expectedCount?: number;
}

export interface DeleteOldMatchesResult {
    before: string;
    dryRun: boolean;
    scopes: Record<CleanupScope, CleanupScopeResult>;
    total: number;
    deleted: number;
    batches: number;
    /** Child rows removed from tables with a match_id foreign key. */
    childrenDeleted: number;
}

export class CleanupRequestError extends Error {
    readonly status: 400 | 409;

    constructor(message: string, status: 400 | 409) {
        super(message);
        this.name = 'CleanupRequestError';
        this.status = status;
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

/** Tables that can reference matches.id. Deleted children first; a column
 * that does not exist in an older deployment is ignored (the SQL migration
 * adds the columns with ON DELETE CASCADE). */
const MATCH_CHILD_TABLES = ['analysis_results', 'alerts'] as const;
const BATCH_SIZE = 200;
const MAX_SAMPLES = 5;

function todayUtc(): string {
    return nowIso().slice(0, 10);
}

function validateBefore(before: string): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(before) || Number.isNaN(Date.parse(`${before}T00:00:00Z`))) {
        throw new CleanupRequestError('before must be a valid YYYY-MM-DD date', 400);
    }
    const normalized = new Date(`${before}T00:00:00Z`).toISOString().slice(0, 10);
    if (normalized !== before) {
        throw new CleanupRequestError('before must be a valid YYYY-MM-DD date', 400);
    }
    if (before > todayUtc()) {
        throw new CleanupRequestError('before cannot be in the future (UTC)', 400);
    }
    return before;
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
function effectiveDate(row: CleanupRow): string | null {
    if (typeof row.match_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.match_date)) return row.match_date;
    if (typeof row.kickoff === 'string' && row.kickoff.trim() !== '') {
        const parsed = new Date(row.kickoff);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
    }
    return null;
}

function eligibleScopes(row: CleanupRow, before: string): CleanupScope[] {
    const date = effectiveDate(row);
    if (date === null || date >= before) return [];
    const published = isPublishedTier(row.tier);
    const finished = isFinalStatus(row.status) || hasResult(row.result);
    const scopes: CleanupScope[] = [];
    if (isUnpublishedPick(row.tier, row.external_id)) scopes.push('unpublished');
    if (published && finished) scopes.push('published_finished');
    // An open tip has no result and is not finished: partition the published
    // scopes so a row is never double-counted or deleted twice.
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
    // PostgREST caps a single response, so page through every row. Ordering by
    // id keeps pagination stable while the dry run computes its count.
    const rows: CleanupRow[] = [];
    const PAGE_SIZE = 1000;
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

function isMissingColumnError(error: { message?: string; code?: string }): boolean {
    return error.code === '42703' || /does not exist|undefined column|unrecognized/i.test(error.message ?? '');
}

/** Remove child rows by match_id before deleting the parents. */
async function deleteChildren(db: SupabaseClient, ids: string[]): Promise<number> {
    let deleted = 0;
    for (const table of MATCH_CHILD_TABLES) {
        const { error } = await db.from(table).delete().in('match_id', ids);
        if (error && !isMissingColumnError(error)) {
            throw new Error(`Failed to delete ${table} children: ${error.message}`);
        }
        if (!error) deleted += ids.length;
    }
    return deleted;
}

async function deleteParents(db: SupabaseClient, ids: string[]): Promise<number> {
    const { error } = await db.from('matches').delete().in('id', ids);
    if (error) throw new Error(`Failed to delete matches: ${error.message}`);
    return ids.length;
}

/**
 * Preview or execute the cleanup. `dryRun: true` only reads. A real run needs
 * `confirm === 'DELETE'` and `expectedCount` to match a fresh preview exactly,
 * otherwise it throws CleanupRequestError (400 / 409).
 */
export async function deleteOldMatches(
    db: SupabaseClient,
    input: DeleteOldMatchesInput,
): Promise<DeleteOldMatchesResult> {
    const before = validateBefore(input.before);
    const scopes = validateScopes(input.scopes);
    const selected = new Set(scopes);
    const rows = await loadRows(db);

    const counts = emptyScopes();
    const doomed: string[] = [];
    for (const row of rows) {
        const matchesScopes = eligibleScopes(row, before).filter((scope) => selected.has(scope));
        if (matchesScopes.length === 0) continue;
        for (const scope of matchesScopes) {
            counts[scope].count += 1;
            if (counts[scope].samples.length < MAX_SAMPLES) counts[scope].samples.push(sampleOf(row));
        }
        doomed.push(row.id);
    }

    const total = doomed.length;
    const preview: DeleteOldMatchesResult = {
        before,
        dryRun: true,
        scopes: counts,
        total,
        deleted: 0,
        batches: 0,
        childrenDeleted: 0,
    };
    if (input.dryRun) return preview;

    if (input.confirm !== 'DELETE') {
        throw new CleanupRequestError('Type DELETE to confirm a real cleanup', 400);
    }
    if (!Number.isSafeInteger(input.expectedCount) || input.expectedCount !== total) {
        throw new CleanupRequestError(
            `Expected count changed (preview ${total}, received ${String(input.expectedCount)}). Preview again.`,
            409,
        );
    }

    let deleted = 0;
    let childrenDeleted = 0;
    let batches = 0;
    for (let i = 0; i < doomed.length; i += BATCH_SIZE) {
        const batch = doomed.slice(i, i + BATCH_SIZE);
        childrenDeleted += await deleteChildren(db, batch);
        deleted += await deleteParents(db, batch);
        batches += 1;
    }

    return { ...preview, dryRun: false, deleted, batches, childrenDeleted };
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
    published_open: 'Published — open',
};

export { PUBLISHED_TIERS };
