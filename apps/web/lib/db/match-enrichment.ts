import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import type { ApiFixturePrediction } from '@/lib/api-football-predictions';

/** The odds snapshot stored next to an external prediction. */
export interface StoredEnrichmentOdds {
    bookmakers: number;
    fetchedAt: string;
    marketOdds1x2?: { home: number; away: number; draw: number } | null;
}

export interface MatchEnrichmentInput {
    predictions: ApiFixturePrediction | null;
    odds?: StoredEnrichmentOdds | null;
    fetchedAt?: string;
}

/**
 * Upsert the API-Football enrichment for one analysis match. Predictions are
 * evidence only: they are never published as our pick.
 */
export async function storeMatchEnrichment(
    db: SupabaseClient,
    matchId: string,
    input: MatchEnrichmentInput,
): Promise<void> {
    if (!input.predictions && !input.odds) return;
    const fetchedAt = input.fetchedAt ?? nowIso();
    const { error } = await db
        .from('match_enrichment')
        .upsert(
            {
                match_id: matchId,
                predictions: input.predictions ?? {},
                odds: input.odds ?? {},
                fetched_at: fetchedAt,
            },
            { onConflict: 'match_id' },
        );
    if (error) throw new Error(`Failed to store match enrichment: ${error.message}`);
}
