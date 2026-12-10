import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import type { MatchStatistics } from '@/lib/grading';

interface MatchStatsRow {
    match_id: string;
    stats: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function statPair(value: unknown): { home: number; away: number } | null {
    if (!isRecord(value)) return null;
    const home = value.home;
    const away = value.away;
    return typeof home === 'number' && Number.isFinite(home)
        && typeof away === 'number' && Number.isFinite(away)
        ? { home, away }
        : null;
}

/** Parse the stored jsonb stats, ignoring malformed entries. */
export function parseMatchStatistics(value: unknown): MatchStatistics | null {
    if (!isRecord(value)) return null;
    const corners = statPair(value.corners);
    const cards = statPair(value.cards);
    const yellowCards = statPair(value.yellowCards);
    if (!corners && !cards && !yellowCards) return null;
    return {
        ...(corners ? { corners } : {}),
        ...(cards ? { cards } : {}),
        ...(yellowCards ? { yellowCards } : {}),
    };
}

/** Upsert the fixture statistics used by corners/cards settlement. */
export async function upsertMatchStats(
    db: SupabaseClient,
    matchId: string,
    stats: MatchStatistics | null | undefined,
    at: string = nowIso(),
): Promise<void> {
    if (!stats) return;
    const { error } = await db
        .from('match_stats')
        .upsert({ match_id: matchId, stats, fetched_at: at }, { onConflict: 'match_id' });
    if (error) throw new Error(`Failed to store match statistics: ${error.message}`);
}

/** Load stored statistics for a set of matches, keyed by match id. */
export async function loadMatchStats(
    db: SupabaseClient,
    matchIds: string[],
): Promise<Map<string, MatchStatistics>> {
    const out = new Map<string, MatchStatistics>();
    const ids = [...new Set(matchIds.filter((id) => id.trim() !== ''))];
    for (let index = 0; index < ids.length; index += 200) {
        const batch = ids.slice(index, index + 200);
        const { data, error } = await db
            .from('match_stats')
            .select('match_id, stats')
            .in('match_id', batch);
        if (error) throw new Error(`Failed to load match statistics: ${error.message}`);
        for (const row of (data ?? []) as MatchStatsRow[]) {
            const parsed = parseMatchStatistics(row.stats);
            if (parsed) out.set(row.match_id, parsed);
        }
    }
    return out;
}
