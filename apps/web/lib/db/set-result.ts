import type { SupabaseClient } from '@supabase/supabase-js';
import { gradePickDetailed, pickText, type MatchScores, type SettlementOutcome } from '../grading';
import {
    pickInputOf,
    scoresFromRow,
    settlementUpdates,
    type SettlementDecision,
} from '../settlement';import type { MatchRow } from './types';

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
    reason: string;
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
 * filtering, and settled_by/settle_reason record the admin as the source.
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

    const storedScores = scoresFromRow(row);
    const scores: MatchScores = {
        home: homeScore ?? storedScores.home,
        away: awayScore ?? storedScores.away,
        htHome: storedScores.htHome,
        htAway: storedScores.htAway,
        stats: storedScores.stats,
    };
    const input2 = pickInputOf(row);
    const market = pickText(input2);

    let gradedAutomatically = false;
    let decision: SettlementDecision;    if (explicit) {
        decision = {
            outcome: explicit,
            source: 'admin',
            reason: `Admin set ${input.outcome}${market ? ` for "${market}"` : ''}`,
            market,
        };
    } else {
        const graded = gradePickDetailed(input2, scores);
        if (graded.outcome === null) {
            throw new SetResultRequestError(
                graded.reason === 'market not recognised from the score'
                    ? `The market "${market}" cannot be graded from the score. Choose WIN, LOSS or VOID.`
                    : `Cannot grade this pick automatically: ${graded.reason}. Choose WIN, LOSS or VOID.`,
                422,
            );
        }
        gradedAutomatically = true;
        decision = {
            outcome: graded.outcome,
            source: 'admin',
            reason: `Admin score entry: ${graded.reason}`,
            market: graded.market,
        };
    }

    const updates = settlementUpdates(row, decision, scores, {}, 'admin');
    if (!updates) {
        throw new SetResultRequestError('The result could not be stored.', 422);
    }
    updates.status = 'Finished';
    updates.is_history = true;
    if (homeScore !== undefined && awayScore !== undefined) {
        updates.score = `${homeScore}-${awayScore}`;
    }

    const { error: updateError } = await db.from('matches').update(updates).eq('id', row.id);
    if (updateError) throw new Error(`Failed to save result: ${updateError.message}`);

    return {
        id: matchId,
        outcome: decision.outcome ?? 'void',
        gradedAutomatically,
        ungradable: false,
        homeScore: typeof scores.home === 'number' ? scores.home : null,
        awayScore: typeof scores.away === 'number' ? scores.away : null,
        reason: decision.reason,
    };
}
