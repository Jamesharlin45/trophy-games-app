import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso, toIso } from '@/lib/db/dates';
import { fetchFixtureResults, type ApiFootballFixtureResult } from './api-football';
import type { MatchRow } from './db/types';
import { loadMatchStats, upsertMatchStats } from './db/match-stats';
import { gradeMarket, type SettlementOutcome } from './grading';
import {
    createSettlementBudget,
    decideSettlement,
    settlementUpdates,
    type SettlementOptions,
} from './settlement';
import { fixtureIdFromExternalId } from './match-utils';

export type { SettlementOutcome } from './grading';

/** Fixtures whose picks are settled: full time, after extra time, or on
 * penalties. The score used for grading is always the 90-minute score. */
const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN']);

/** Postponed, cancelled and abandoned fixtures void the pick. */
const VOID_STATUSES = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO']);

/** Only settle picks whose kickoff is at least this old. */
export const SETTLE_AFTER_MS = 3 * 60 * 60 * 1000;

/** API-Football accepts at most 20 ids per request. */
const MAX_IDS_PER_REQUEST = 20;

/**
 * Grade a pick from its market and the 90-minute score.
 * Returns null when the market is not one the app can grade.
 * @deprecated use `gradePickDetailed` from lib/grading for structured fields.
 */
export function gradePick(
    market: string,
    homeScore: number,
    awayScore: number,
): SettlementOutcome | null {
    return gradeMarket(market, { home: homeScore, away: awayScore });
}

/** One settled match, as reported to the caller. */
export interface SettledMatch {
    externalId: string;
    market: string;
    outcome: SettlementOutcome;
    homeScore: number | null;
    awayScore: number | null;
    status: string;
}

/** Outcome of one settlement run. */
export interface SettleMatchesResult {
    /** af- picks older than the cutoff and not yet settled. */
    candidates: number;
    /** Fixtures returned by API-Football for those picks. */
    fetched: number;
    settled: number;
    won: number;
    lost: number;
    void: number;
    /** Picks settled by the DeepSeek fallback (included in `settled`). */
    aiSettled: number;
    /** Picks left for a later run (unfinished, missing fixture, bad market). */
    skipped: number;
    errors: string[];
    /** Up to 10 picks left pending, with a safe reason. */
    pending: Array<{ externalId: string; market: string; reason: string }>;
    matches: SettledMatch[];
}

/** Split a list into batches of at most `size` items. */
function chunk<T>(items: T[], size: number): T[][] {
    const out: T[][] = [];
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
    return out;
}

/**
 * Settle finished `af-*` picks.
 *
 * Finds matches with an external id starting `af-`, not in history, whose
 * kickoff is more than 3 hours ago; fetches their fixtures from API-Football
 * in batches of 20; and for FT/AET/PEN fixtures stores the status and the
 * 90-minute score, grades the pick with the shared pipeline (engine, then
 * DeepSeek fallback) and sets `is_history`.
 *
 * Postponed/cancelled/abandoned fixtures are voided. Unfinished fixtures are
 * left untouched for the next run. Rows settled by an admin are never
 * overwritten. Only unsettled matches are selected, so the routine is
 * idempotent.
 */
export async function settleMatches(
    db: SupabaseClient,
    options: SettlementOptions = {},
): Promise<SettleMatchesResult> {
    const errors: string[] = [];
    const pending: SettleMatchesResult['pending'] = [];
    const settled: SettledMatch[] = [];
    let skipped = 0;
    let aiSettled = 0;
    const budget = options.budget ?? createSettlementBudget(15);
    const runOptions: SettlementOptions = { mode: 'auto', ...options, budget };

    const cutoff = toIso(Date.now() - SETTLE_AFTER_MS);
    const { data, error } = await db
        .from('matches')
        .select('*')
        .or('external_id.like.af-*,external_id.like.fixture-*')
        .eq('is_history', false)
        .lt('kickoff', cutoff)
        .order('kickoff', { ascending: true })
        .limit(500);

    if (error) throw new Error(`Failed to load picks to settle: ${error.message}`);

    const rows = (data ?? []) as MatchRow[];
    const candidates = rows.length;
    if (candidates === 0) {
        return {
            candidates: 0, fetched: 0, settled: 0, won: 0, lost: 0, void: 0,
            aiSettled: 0, skipped: 0, errors, pending, matches: settled,
        };
    }

    // Fetch all fixtures, 20 ids per request.
    const idToRow = new Map<number, MatchRow>();
    for (const row of rows) {
        if (row.settled_by === 'admin' && !options.force) {
            skipped += 1;
            continue;
        }
        const id = fixtureIdFromExternalId(row.external_id);
        if (id === null) {
            skipped += 1;
            errors.push(`${row.external_id ?? row.id}: invalid external id`);
            continue;
        }
        idToRow.set(id, row);
    }

    const fixtures = new Map<number, ApiFootballFixtureResult>();
    const ids = [...idToRow.keys()];
    for (const batch of chunk(ids, MAX_IDS_PER_REQUEST)) {
        try {
            const results = await fetchFixtureResults(batch, 'settlement');
            for (const fixture of results) fixtures.set(fixture.id, fixture);
        } catch (fetchError) {
            errors.push(
                `fixtures ${batch.join('-')}: ${fetchError instanceof Error ? fetchError.message : String(fetchError)}`,
            );
        }
    }

    const now = nowIso();
    const storedStats = await loadMatchStats(db, rows.map((row) => row.id));

    for (const [id, row] of idToRow) {
        const fixture = fixtures.get(id);
        if (!fixture) {
            skipped += 1;
            errors.push(`${row.external_id}: fixture not returned by API-Football`);
            continue;
        }

        const status = fixture.status.trim().toUpperCase();
        const isVoid = VOID_STATUSES.has(status);
        const isFinished = FINISHED_STATUSES.has(status);
        if (!isVoid && !isFinished) {
            // Not finished yet: leave it for a later run.
            skipped += 1;
            continue;
        }

        if (fixture.statistics) {
            try {
                await upsertMatchStats(db, row.id, fixture.statistics, now);
                storedStats.set(row.id, fixture.statistics);
            } catch (statsError) {
                errors.push(`${row.external_id}: ${statsError instanceof Error ? statsError.message : String(statsError)}`);
            }
        }

        const market = row.ai_prediction?.suggestedBet ?? row.ai_prediction?.pick ?? '';
        const scores = {
            home: fixture.homeScore,
            away: fixture.awayScore,
            htHome: fixture.htHomeScore ?? null,
            htAway: fixture.htAwayScore ?? null,
            stats: fixture.statistics ?? storedStats.get(row.id) ?? null,
        };
        const decision = await decideSettlement(row, scores, isVoid
            ? { ...runOptions, voidReason: status }
            : runOptions);
        const updates = settlementUpdates(row, decision, scores, { now });
        if (!updates) {
            skipped += 1;
            errors.push(`${row.external_id}: ${decision.reason}`);
            if (pending.length < 10) pending.push({ externalId: row.external_id ?? row.id, market: market || '(no market)', reason: decision.reason });
            continue;
        }

        updates.status = status;
        // Display the final score (extra time included, penalties excluded);
        // grading above used the 90-minute score.
        if (fixture.finalHomeScore !== null && fixture.finalAwayScore !== null) {
            updates.score = `${fixture.finalHomeScore}-${fixture.finalAwayScore}`;
        } else if (fixture.homeScore !== null && fixture.awayScore !== null) {
            updates.score = `${fixture.homeScore}-${fixture.awayScore}`;
        }

        const { error: updateError } = await db.from('matches').update(updates).eq('id', row.id);
        if (updateError) {
            errors.push(`${row.external_id}: ${updateError.message}`);
            continue;
        }

        if (decision.source === 'ai') aiSettled += 1;
        settled.push({
            externalId: row.external_id ?? row.id,
            market: decision.market || market,
            outcome: decision.outcome ?? 'void',
            homeScore: fixture.homeScore,
            awayScore: fixture.awayScore,
            status,
        });
    }

    return {
        candidates,
        fetched: fixtures.size,
        settled: settled.length,
        won: settled.filter((m) => m.outcome === 'won').length,
        lost: settled.filter((m) => m.outcome === 'lost').length,
        void: settled.filter((m) => m.outcome === 'void').length,
        aiSettled,
        skipped,
        errors,
        pending,
        matches: settled,
    };
}
