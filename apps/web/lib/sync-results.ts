/**
 * Server-only: settle finished fixture results into the matches table.
 *
 * For stored matches with an API-Football external id (`af-<id>`, legacy
 * `fixture-<id>` also accepted) whose fixture is finished (FT/AET/PEN) we set
 * the finished status, store the final score and flag `is_history = true`.
 * Postponed/cancelled/abandoned fixtures void the pick. Published manual rows
 * without an external id are linked to exactly one API fixture when the date,
 * kickoff (within three hours) and both normalised team names agree.
 *
 * Budget: the API-Football free plan allows yesterday/today/tomorrow and 100
 * requests/day. The observed x-ratelimit-requests-remaining header (or a
 * conservative local estimate before one is seen) gates every fetch; no run
 * starts when fewer than 15 calls remain.
 *
 * Throttle: sync_state.results_synced_at records the last run. Opportunistic
 * runs are at most once per 15 minutes and only when a published tip is
 * actually awaiting a result. Force (daily cron / admin button) ignores the
 * throttle but never the budget guard.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
    fetchFixtures,
    getRateLimitRemaining,
    type ApiFootballFixture,
} from './api-football';
import type { MatchRow } from './db/types';
import { evaluatePick } from './evaluate-pick';
import {
    findUniqueFixtureLink,
    fixtureExternalId,
    fixtureIdFromExternalId,
    isFinalStatus,
    resultsSyncDates,
    utcDayOf,
} from './match-utils';

/** Statuses whose picks are settled: full time, after extra time, penalties. */
const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN']);

/** Postponed, cancelled and abandoned fixtures void the pick. */
const VOID_STATUSES = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO']);

const VOID_STATUS_LABELS: Record<string, string> = {
    PST: 'Postponed',
    AWD: 'Postponed',
    CANC: 'Cancelled',
    WO: 'Cancelled',
    ABD: 'Abandoned',
};

function finishedStatusLabel(status: string): string {
    return status === 'FT' ? 'FT' : 'Finished';
}

function voidStatusLabel(status: string): string {
    return VOID_STATUS_LABELS[status] ?? status;
}

const PLAN_MAX_CALLS_PER_DAY = 100;
const BUDGET_MIN_REMAINING = 15;

let callsUsed = 0;
let callsDay = '';

function currentUtcDay(): string {
    return new Date().toISOString().slice(0, 10);
}

function remainingCalls(): number {
    const day = currentUtcDay();
    if (day !== callsDay) {
        callsDay = day;
        callsUsed = 0;
    }
    // The API's own header wins once it has been seen today.
    return getRateLimitRemaining() ?? PLAN_MAX_CALLS_PER_DAY - callsUsed;
}

/** Minimum time between opportunistic sync runs (15 minutes). */
export const RESULTS_SYNC_MIN_INTERVAL_MS = 15 * 60 * 1000;

/** A published tip is only "awaiting a result" once its kickoff is this old. */
export const AWAITING_RESULT_AFTER_MS = 100 * 60 * 1000;

export interface SyncResultsResult {
    /** True when the throttle, budget guard or due-tip check skipped the run. */
    throttled: boolean;
    /** Reason for a skipped run (safe to show in the admin response). */
    skippedReason?: 'recently-synced' | 'budget' | 'no-due-tip';
    /** Dates the helper was called for. */
    dates: string[];
    /** Fixtures returned by the API for those dates. */
    fetched: number;
    /** Stored rows considered for a fixture result. */
    checked: number;
    /** Stored rows updated (finished + voided). */
    updated: number;
    /** Rows updated for finished fixtures. */
    finishedUpdated: number;
    /** Voided rows. */
    voided: number;
    /** Results set by grading (won/lost/void). */
    graded: number;
    /** Finished rows that could not be graded from their pick text. */
    ungradable: number;
    /** Up to five ungradeable pick texts (no tokens or addresses). */
    ungradablePicks: string[];
    /** Published manual rows given a canonical external id. */
    linked: number;
    /** Published candidates still without an external id after linking. */
    noExternalId: number;
    errors: string[];
}

function emptyResult(): SyncResultsResult {
    return {
        throttled: false,
        dates: [],
        fetched: 0,
        checked: 0,
        updated: 0,
        finishedUpdated: 0,
        voided: 0,
        graded: 0,
        ungradable: 0,
        ungradablePicks: [],
        linked: 0,
        noExternalId: 0,
        errors: [],
    };
}

function pickTextOf(row: MatchRow): string {
    const ai = row.ai_prediction;
    if (!ai) return '';
    return ai.pick ?? ai.suggestedBet ?? ai.prediction ?? '';
}

function isEmptyResult(result: MatchRow['result']): boolean {
    return result == null || String(result).trim() === '' || result === 'pending';
}

async function lastResultsSyncedAt(db: SupabaseClient): Promise<string | null> {
    const { data, error } = await db
        .from('sync_state')
        .select('results_synced_at')
        .eq('id', 1)
        .limit(1);
    if (error) {
        console.warn('[SyncResults] sync_state read failed:', error.message);
        return null;
    }
    return data?.[0]?.results_synced_at ?? null;
}

async function resultsRecentlySynced(db: SupabaseClient): Promise<boolean> {
    const last = await lastResultsSyncedAt(db);
    if (!last) return false;
    return Date.now() - new Date(String(last)).getTime() < RESULTS_SYNC_MIN_INTERVAL_MS;
}

async function recordResultsSynced(db: SupabaseClient): Promise<void> {
    const now = new Date().toISOString();
    const { error } = await db
        .from('sync_state')
        .upsert({ id: 1, last_synced_at: now, results_synced_at: now }, { onConflict: 'id' });
    if (error) console.warn('[SyncResults] sync_state write failed:', error.message);
}

/** A published free/paid/vip tip, not yet settled, whose kickoff is old enough. */
export function isAwaitingResult(row: MatchRow, nowMs: number): boolean {
    if (!['free', 'paid', 'vip'].includes(row.tier ?? '')) return false;
    if (row.is_history === true || !isEmptyResult(row.result)) return false;
    if (isFinalStatus(row.status)) return false;
    const kickoff = new Date(row.kickoff).getTime();
    return Number.isFinite(kickoff) && nowMs - kickoff > AWAITING_RESULT_AFTER_MS;
}

/** Cheap due-tip check used by the opportunistic after() triggers. */
export async function hasPublishedTipAwaitingResult(db: SupabaseClient): Promise<boolean> {
    const cutoff = new Date(Date.now() - AWAITING_RESULT_AFTER_MS).toISOString();
    const { data, error } = await db
        .from('matches')
        .select('id, status')
        .in('tier', ['free', 'paid', 'vip'])
        .or('result.is.null,result.eq.pending')
        .not('is_history', 'eq', true)
        .lt('kickoff', cutoff)
        .limit(100);
    if (error) throw new Error(`Failed to check for due results: ${error.message}`);
    // A finished status with no gradeable result is not "awaiting": counting it
    // would make the guarded after() trigger fire every 15 minutes forever.
    return (data ?? []).some((row) => !isFinalStatus((row as { status?: string | null }).status));
}

/**
 * Opportunistic trigger for history / admin pages. Never runs more than once
 * per 15 minutes, never when the API budget is low, and only when a published
 * tip is actually waiting for a result.
 */
export async function maybeSyncResultsAfter(db: SupabaseClient): Promise<SyncResultsResult> {
    const skipped = (reason: 'recently-synced' | 'budget' | 'no-due-tip'): SyncResultsResult => ({
        ...emptyResult(),
        throttled: true,
        skippedReason: reason,
    });
    if (await resultsRecentlySynced(db)) return skipped('recently-synced');
    if (remainingCalls() < BUDGET_MIN_REMAINING) return skipped('budget');
    try {
        if (!(await hasPublishedTipAwaitingResult(db))) return skipped('no-due-tip');
    } catch (error) {
        console.error('[SyncResults] Due-tip check failed:', error);
        return skipped('no-due-tip');
    }
    return syncResults(db);
}

async function loadRowsByExternalIds(db: SupabaseClient, ids: string[]): Promise<MatchRow[]> {
    if (ids.length === 0) return [];
    const rows: MatchRow[] = [];
    for (let i = 0; i < ids.length; i += 200) {
        const { data, error } = await db
            .from('matches')
            .select('*')
            .in('external_id', ids.slice(i, i + 200));
        if (error) throw new Error(`Failed to load stored fixtures: ${error.message}`);
        rows.push(...((data ?? []) as MatchRow[]));
    }
    return rows;
}

/** Published rows with no external id whose kickoff/match_date is in the sync
 * dates (yesterday/today). Only these can be linked to a fresh API fixture. */
async function loadUnlinkedPublished(db: SupabaseClient, dates: string[]): Promise<MatchRow[]> {
    const { data, error } = await db
        .from('matches')
        .select('*')
        .in('tier', ['free', 'paid', 'vip'])
        .or('external_id.is.null,external_id.eq.')
        .limit(1000);
    if (error) throw new Error(`Failed to load unlinked published tips: ${error.message}`);
    const rows = (data ?? []) as MatchRow[];
    return rows.filter((row) => {
        const date = utcDayOf(row.kickoff, row.match_date);
        return date !== null && dates.includes(date);
    });
}

async function linkUnlinkedRows(
    db: SupabaseClient,
    rows: MatchRow[],
    fixtures: ApiFootballFixture[],
    dates: string[],
    result: SyncResultsResult,
): Promise<void> {
    const linkable = fixtures.map((fixture) => ({
        id: fixture.id,
        date: fixture.date,
        homeTeam: fixture.homeTeam.name,
        awayTeam: fixture.awayTeam.name,
    }));
    for (const row of rows) {
        const link = findUniqueFixtureLink(
            {
                id: row.id,
                matchDate: row.match_date,
                kickoff: row.kickoff,
                homeTeam: row.home_team,
                awayTeam: row.away_team,
            },
            linkable,
            dates,
        );
        if (!link) continue;
        const { error } = await db
            .from('matches')
            .update({ external_id: link.externalId })
            .eq('id', link.matchId);
        if (error) result.errors.push(`${row.id}: linking failed: ${error.message}`);
        else {
            result.linked += 1;
            row.external_id = link.externalId;
        }
    }
}

async function updateRow(
    db: SupabaseClient,
    stored: MatchRow,
    updates: Record<string, unknown>,
    errors: string[],
): Promise<boolean> {
    const { error } = await db.from('matches').update(updates).eq('id', stored.id);
    if (error) {
        errors.push(`${stored.external_id ?? stored.id}: ${error.message}`);
        return false;
    }
    return true;
}

/**
 * Sync yesterday + today. At most one API request per date (cached helper),
 * with an absolute budget floor of 15 remaining calls.
 */
export async function syncResults(
    db: SupabaseClient,
    options: { force?: boolean } = {},
): Promise<SyncResultsResult> {
    if (!options.force && (await resultsRecentlySynced(db))) {
        return { ...emptyResult(), throttled: true, skippedReason: 'recently-synced' };
    }
    if (remainingCalls() < BUDGET_MIN_REMAINING) {
        return { ...emptyResult(), throttled: true, skippedReason: 'budget' };
    }

    const result = emptyResult();
    const dates = resultsSyncDates(new Date());
    result.dates = dates;

    const fixturesByDate = new Map<string, ApiFootballFixture[]>();
    for (const date of dates) {
        if (remainingCalls() < BUDGET_MIN_REMAINING) break;
        try {
            const fixtures = await fetchFixtures(date);
            callsUsed += 1;
            fixturesByDate.set(date, fixtures);
            result.fetched += fixtures.length;
        } catch (error) {
            callsUsed += 1;
            result.errors.push(`fixtures ${date}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    const allFixtures = [...new Map([...fixturesByDate.values()].flat().map((f) => [f.id, f])).values()];
    const externalIds = allFixtures.map((f) => fixtureExternalId(f.id));
    const storedRows = await loadRowsByExternalIds(db, [
        ...new Set([...externalIds, ...allFixtures.map((f) => `fixture-${f.id}`)]),
    ]);
    const unlinked = await loadUnlinkedPublished(db, dates);
    await linkUnlinkedRows(db, unlinked, allFixtures, dates, result);
    result.noExternalId = unlinked.filter((row) => !fixtureIdFromExternalId(row.external_id)).length;

    const rowsByFixture = new Map<number, MatchRow[]>();
    for (const row of [...storedRows, ...unlinked]) {
        const fixtureId = fixtureIdFromExternalId(row.external_id);
        if (fixtureId === null) continue;
        const existing = rowsByFixture.get(fixtureId) ?? [];
        existing.push(row);
        rowsByFixture.set(fixtureId, existing);
    }

    for (const fixture of allFixtures) {
        const rows = rowsByFixture.get(fixture.id) ?? [];
        for (const stored of rows) {
            result.checked += 1;
            const status = (fixture.status || '').trim().toUpperCase();

            if (FINISHED_STATUSES.has(status)) {
                const homeScore = fixture.homeScore;
                const awayScore = fixture.awayScore;
                const finalHome = fixture.finalHomeScore ?? homeScore;
                const finalAway = fixture.finalAwayScore ?? awayScore;
                const market = pickTextOf(stored);
                const updates: Record<string, unknown> = {
                    status: finishedStatusLabel(status),
                    is_history: true,
                };
                if (finalHome !== null && finalHome !== undefined && finalAway !== null && finalAway !== undefined) {
                    updates.score = `${finalHome}-${finalAway}`;
                }

                if (isEmptyResult(stored.result)) {
                    const outcome = evaluatePick(
                        market,
                        stored.home_team,
                        stored.away_team,
                        homeScore ?? finalHome ?? null,
                        awayScore ?? finalAway ?? null,
                    );
                    if (outcome !== null) {
                        updates.result = outcome === 'won' ? 'win' : outcome === 'lost' ? 'lose' : 'void';
                        // The history endpoint's excludeVoid filter reads
                        // details.settlement, so mirror every graded outcome.
                        updates.details = {
                            ...(stored.details ?? {}),
                            settlement: {
                                outcome,
                                market: market || null,
                                homeScore: homeScore ?? null,
                                awayScore: awayScore ?? null,
                                finalHomeScore: finalHome ?? null,
                                finalAwayScore: finalAway ?? null,
                                status,
                                settledAt: new Date().toISOString(),
                                source: 'results-sync',
                            },
                        };
                        result.graded += 1;
                    } else {
                        result.ungradable += 1;
                        if (result.ungradablePicks.length < 5) {
                            result.ungradablePicks.push(market || '(no pick text)');
                        }
                    }
                }

                if (!(await updateRow(db, stored, updates, result.errors))) continue;
                result.updated += 1;
                result.finishedUpdated += 1;
            } else if (VOID_STATUSES.has(status)) {
                const updates: Record<string, unknown> = { status: voidStatusLabel(status) };
                if (isEmptyResult(stored.result)) {
                    updates.result = 'void';
                    updates.is_history = true;
                    updates.details = {
                        ...(stored.details ?? {}),
                        settlement: {
                            outcome: 'void',
                            market: pickTextOf(stored) || null,
                            homeScore: null,
                            awayScore: null,
                            status,
                            reason: voidStatusLabel(status),
                            settledAt: new Date().toISOString(),
                            source: 'results-sync',
                        },
                    };
                    result.graded += 1;
                }
                if (!(await updateRow(db, stored, updates, result.errors))) continue;
                result.updated += 1;
                result.voided += 1;
            }
        }
    }

    await recordResultsSynced(db);
    return result;
}
