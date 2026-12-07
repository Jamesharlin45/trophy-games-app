import { NextResponse } from 'next/server';
import { nowIso } from '@/lib/db/dates';
import { after } from '@/lib/server-after';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { getPublishedFinishedMatches, toAppResult } from '@/lib/db/matches';
import type { DbMatch } from '@/lib/db/types';
import { maybeSyncResultsAfter } from '@/lib/sync-results';
import { enforceMatchesTierAccess, tierAccessHeaders } from '@/lib/tier-access';
import {
    localDayOf,
    parseTimezoneOffset,
    todayLocalDay,
    utcDayOf,
} from '@/lib/match-utils';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** Response vocabulary of this endpoint — the app vocabulary
 * ('pending' | 'win' | 'lose' | 'draw'); void outcomes are excluded via
 * excludeVoid, so they never appear here. */
function historyResult(match: DbMatch) {
    return toAppResult(match.result);
}

/** Strike rate = won / (won + lost); void and pending are excluded. */
function strikeRateOf(matches: DbMatch[]): number {
    let won = 0;
    let lost = 0;
    for (const match of matches) {
        const result = historyResult(match);
        if (result === 'win') won += 1;
        else if (result === 'lose') lost += 1;
    }
    const denominator = won + lost;
    return denominator > 0 ? Math.round((won / denominator) * 100) : 0;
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
        const all = await getPublishedFinishedMatches(db, { excludeVoid: true });
        const since30 = addDaysUtc(date, -30);
        const dateMatches = all.filter((m) => matchLocalDay(m, tz) === date);
        const recentMatches = all.filter((m) => {
            const day = matchLocalDay(m, tz);
            return day !== null && day >= since30 && day <= date;
        });
        const gatedDate = await enforceMatchesTierAccess(db, request, dateMatches.map((m) => ({ ...m, result: historyResult(m) })));
        const res = NextResponse.json({
            matches: gatedDate.matches,
            strikeRate: strikeRateOf(dateMatches),
            strikeRate30d: strikeRateOf(recentMatches),
        });
        if (gatedDate.enforced) {
            const headers = tierAccessHeaders();
            for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
        }
        return res;
    } catch (error) {
        console.error('[API App Matches History] Error:', error);
        return NextResponse.json({ error: 'Failed to load matches' }, { status: 500 });
    }
}
