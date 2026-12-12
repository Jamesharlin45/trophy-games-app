import { NextResponse } from 'next/server';
import { nowIso } from '@/lib/db/dates';
import { after } from '@/lib/server-after';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { getPublishedFinishedMatches, isVoidOutcome, toAppResult } from '@/lib/db/matches';
import type { DbMatch } from '@/lib/db/types';
import { maybeSyncResultsAfter } from '@/lib/sync-results';
import { enforceMatchesTierAccess } from '@/lib/tier-access';
import { summarizeHistoryResults } from '@/lib/history-stats';
import {
    localDayOf,
    parseTimezoneOffset,
    todayLocalDay,
    utcDayOf,
} from '@/lib/match-utils';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Result exposed to history clients. Void is settled history (visible to all)
 * so preserve it instead of collapsing it to pending. */
function historyResult(match: DbMatch): 'pending' | 'win' | 'lose' | 'draw' | 'void' {
    if (isVoidOutcome(match) || match.result === 'void') return 'void';
    return toAppResult(match.result);
}

function addDaysUtc(iso: string, days: number): string {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

/** Calendar day of a match in the requesting phone's timezone. Without `tz`
 * this preserves the old UTC behaviour (match_date, then kickoff). */
function matchLocalDay(match: DbMatch, tzMinutes: number | null): string | null {
    if (tzMinutes === null) return match.matchDate ?? utcDayOf(match.timestamp);
    return localDayOf(match.timestamp, tzMinutes) ?? match.matchDate ?? utcDayOf(match.timestamp);
}

export async function GET(request: Request) {
    triggerDueEmailsIfDue();
    const db = createDb();
    if (!db) return NextResponse.json([]);

    const { searchParams } = new URL(request.url);
    const tz = parseTimezoneOffset(searchParams.get('tz'));
    const rawDate = searchParams.get('date');
    const defaultDate = tz === null
        ? nowIso().slice(0, 10)
        : todayLocalDay(new Date(), tz);
    const date = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : defaultDate;

    // Opportunistic results sync: at most once per 15 minutes, only when a
    // published tip is actually waiting for a result and the API budget is
    // healthy. after() keeps the response fast.
    after(async () => {
        try {
            await maybeSyncResultsAfter(db);
        } catch (error) {
            console.error('[API App Matches History] Opportunistic results sync failed:', error);
        }
    });

    try {
        // Settled history includes won/lost/draw/void; void must not be excluded.
        const all = await getPublishedFinishedMatches(db, { excludeVoid: false });
        const since30 = addDaysUtc(date, -30);
        const dateMatches = all.filter((m) => matchLocalDay(m, tz) === date);
        const recentMatches = all.filter((m) => {
            const day = matchLocalDay(m, tz);
            return day !== null && day >= since30 && day <= date;
        });
        const gatedDate = await enforceMatchesTierAccess(db, request, dateMatches.map((m) => ({ ...m, result: historyResult(m) })));
        const dateStats = summarizeHistoryResults(dateMatches.map(historyResult));
        const recentStats = summarizeHistoryResults(recentMatches.map(historyResult));
        const res = NextResponse.json({
            matches: gatedDate.matches,
            strikeRate: dateStats.strikeRate,
            strikeRate30d: recentStats.strikeRate,
            wins30d: recentStats.wins,
            losses30d: recentStats.losses,
        });
        // Always private/no-store: response may contain tier-gated unsettled data
        // when enforcement is on, and must never be served across device identities.
        res.headers.set('Cache-Control', 'private, no-store');
        res.headers.set('Vary', 'X-Device-Id');
        return res;
    } catch (error) {
        console.error('[API App Matches History] Error:', error);
        return NextResponse.json({ error: 'Failed to load matches' }, { status: 500 });
    }
}
