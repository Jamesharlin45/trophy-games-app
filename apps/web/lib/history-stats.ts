/**
 * Pure helpers for the app history endpoint.
 *
 * The route already returns a 30-day strike rate; the mobile Home stats row
 * additionally needs the raw win/loss counts, so this keeps the arithmetic in
 * one testable place.
 */

export interface HistoryStats {
    /** Finished tips graded as a win. */
    wins: number;
    /** Finished tips graded as a loss. */
    losses: number;
    /** wins / (wins + losses) as a percentage; void/pending excluded. */
    strikeRate: number;
}

/**
 * Summarise an iterable of app result values (`win` | `lose` | anything else).
 * Void, pending and unknown values are ignored, matching the strike-rate rule.
 */
export function summarizeHistoryResults(
    results: Iterable<string | null | undefined>,
): HistoryStats {
    let wins = 0;
    let losses = 0;

    for (const result of results) {
        if (result === 'win') wins += 1;
        else if (result === 'lose') losses += 1;
    }

    const denominator = wins + losses;
    return {
        wins,
        losses,
        strikeRate: denominator > 0 ? Math.round((wins / denominator) * 100) : 0,
    };
}
