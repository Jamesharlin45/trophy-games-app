import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { gradePick, type SettlementOutcome } from '../settle';
import type { MatchRow } from './types';

/** Manual result entry: an admin supplies final scores, or an explicit outcome
 * when a pick cannot be graded from the score. */
export interface SetResultInput {
    matchId: string;
    outcome?: 'WIN' | 'LOSS' | 'VOID';
    scoreHome?: number;
    scoreAway?: number;
}

export interface SetResultResult {
    id: string;
    outcome: SettlementOutcome;
    gradedAutomatically: boolean;
    ungradable: boolean;
    homeScore: number | null;
    awayScore: number | null;
}

export class SetResultRequestError extends Error {
    constructor(
        message: string,
        readonly status: number = 400,
    ) {
        super(message);
        this.name = 'SetResultRequestError';
    }
}

const OUTCOMES: Record<NonNullable<SetResultInput['outcome']>, SettlementOutcome> = {
    WIN: 'won',
    LOSS: 'lost',
    VOID: 'void',
};

function validScore(value: number | undefined, label: string): number | undefined {
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < 0 || value > 99) {
        throw new SetResultRequestError(`${label} must be a whole number between 0 and 99.`);
    }
    return value;
}

/**
 * Store a final score and grade the published pick. The admin can override the
 * computed outcome (needed for ungradable markets or cancelled matches). The
 * full settlement is also mirrored into details.settlement for the app's void
 * filtering.
 */
export async function setManualResult(
    db: SupabaseClient,
    input: SetResultInput,
): Promise<SetResultResult> {
    const matchId = input.matchId?.trim();
    if (!matchId) throw new SetResultRequestError('matchId is required.');

    const homeScore = validScore(input.scoreHome, 'scoreHome');
    const awayScore = validScore(input.scoreAway, 'scoreAway');
    if ((homeScore === undefined) !== (awayScore === undefined)) {
        throw new SetResultRequestError('Provide both scoreHome and scoreAway, or neither.');
    }

    const explicit = input.outcome ? OUTCOMES[input.outcome.toUpperCase() as keyof typeof OUTCOMES] : undefined;
    if (input.outcome && !explicit) {
        throw new SetResultRequestError('outcome must be WIN, LOSS or VOID.');
    }
    if (!explicit && homeScore === undefined) {
        throw new SetResultRequestError('Provide final scores or an explicit outcome.');
    }

    // Admin tables display `external_id` (af-*) as the match id, while manual
    // rows use the UUID row id. Resolve both, exactly like getById does.
    const byExternalId = await db
        .from('matches')
        .select('*')
        .eq('external_id', matchId)
        .maybeSingle();
    if (byExternalId.error) throw new Error(`Failed to load match: ${byExternalId.error.message}`);

    let row = byExternalId.data as MatchRow | null;
    if (!row) {
        const byRowId = await db.from('matches').select('*').eq('id', matchId).maybeSingle();
        if (byRowId.error) throw new Error(`Failed to load match: ${byRowId.error.message}`);
        row = byRowId.data as MatchRow | null;
    }
    if (!row) throw new SetResultRequestError('Match not found.', 404);

    const rowId = row.id;
    const market = row.ai_prediction?.suggestedBet?.trim() ?? '';
    const graded = !explicit && homeScore !== undefined && awayScore !== undefined && market
        ? gradePick(market, homeScore, awayScore)
        : null;
    const outcome = explicit ?? graded;
    if (!outcome) {
        throw new SetResultRequestError(
            market
                ? `The market "${market}" cannot be graded from the score. Choose WIN, LOSS or VOID.`
                : 'This tip has no market. Choose WIN, LOSS or VOID.',
            422,
        );
    }

    const previous = (row.details ?? {}) as Record<string, unknown>;
    const settlement = {
        ...(previous.settlement && typeof previous.settlement === 'object'
            ? (previous.settlement as Record<string, unknown>)
            : {}),
        outcome,
        market: market || null,
        homeScore: homeScore ?? null,
        awayScore: awayScore ?? null,
        status: 'FT',
        settledAt: nowIso(),
        source: 'manual',
    };

    const updates: Record<string, unknown> = {
        status: 'FINISHED',
        is_history: true,
        result: outcome === 'won' ? 'win' : outcome === 'lost' ? 'lose' : 'void',
        details: { ...previous, settlement },
    };
    if (homeScore !== undefined && awayScore !== undefined) {
        updates.score = `${homeScore}-${awayScore}`;
    }

    const { error: updateError } = await db.from('matches').update(updates).eq('id', rowId);
    if (updateError) throw new Error(`Failed to save result: ${updateError.message}`);

    return {
        id: matchId,
        outcome,
        gradedAutomatically: graded !== null,
        ungradable: graded === null && outcome !== 'void' && !market,
        homeScore: homeScore ?? null,
        awayScore: awayScore ?? null,
    };
}
