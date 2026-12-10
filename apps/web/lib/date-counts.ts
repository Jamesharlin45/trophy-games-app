import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { getPublishedFinishedMatches } from '@/lib/db/matches';
import { localDayOf, parseTimezoneOffset, utcDayOf } from '@/lib/match-utils';
import type { DbMatch } from '@/lib/db/types';
import { clientIp } from '@/lib/admin-auth';
import { consumeRateLimit, hashValue, isLockdownEnabled, lockdownResponse, rateLimitedResponse } from '@/lib/public-api';

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 14;
const PUBLISHED_TIERS = ['free', 'vip', 'paid'] as const;
type PublishedTier = (typeof PUBLISHED_TIERS)[number];
type Scope = 'all' | 'free' | 'vip' | 'paid' | 'finished';

function isScope(value: string | null): value is Scope {
    return value === 'all' || value === 'free' || value === 'vip' || value === 'paid' || value === 'finished';
}

function parseDate(value: string | null): string | null {
    if (!value || !DATE_RE.test(value)) return null;
    const ms = Date.parse(`${value}T00:00:00Z`);
    if (!Number.isFinite(ms)) return null;
    // Round-trip guard (rejects impossible dates like 2026-02-31).
    return new Date(ms).toISOString().slice(0, 10) === value ? value : null;
}

function dayDiffInclusive(from: string, to: string): number {
    const a = Date.parse(`${from}T00:00:00Z`);
    const b = Date.parse(`${to}T00:00:00Z`);
    return Math.floor((b - a) / DAY_MS) + 1;
}

function addDays(date: string, days: number): string {
    const ms = Date.parse(`${date}T00:00:00Z`) + days * DAY_MS;
    return new Date(ms).toISOString().slice(0, 10);
}

function matchLocalDay(match: Pick<DbMatch, 'matchDate' | 'timestamp'>, tzMinutes: number | null): string | null {
    if (tzMinutes === null) return match.matchDate ?? utcDayOf(match.timestamp);
    return localDayOf(match.timestamp, tzMinutes) ?? match.matchDate ?? utcDayOf(match.timestamp);
}

function emptyCounts(from: string, to: string): Record<string, number> {
    const counts: Record<string, number> = {};
    let cursor = from;
    while (cursor <= to) {
        counts[cursor] = 0;
        cursor = addDays(cursor, 1);
    }
    return counts;
}

function tiersForScope(scope: Scope): PublishedTier[] {
    if (scope === 'all' || scope === 'finished') return [...PUBLISHED_TIERS];
    return [scope];
}

export interface DateCountsDeps {
    createDb: typeof createDb;
    getPublishedFinishedMatches: typeof getPublishedFinishedMatches;
    triggerDueEmailsIfDue: typeof triggerDueEmailsIfDue;
    clientIp: typeof clientIp;
    consumeRateLimit: typeof consumeRateLimit;
    hashValue: typeof hashValue;
    isLockdownEnabled: typeof isLockdownEnabled;
    lockdownResponse: () => Response;
    rateLimitedResponse: () => Response;
}

const defaultDeps: DateCountsDeps = {
    createDb,
    getPublishedFinishedMatches,
    triggerDueEmailsIfDue,
    clientIp,
    consumeRateLimit,
    hashValue,
    isLockdownEnabled,
    lockdownResponse,
    rateLimitedResponse,
};

/** Build the handler with explicit dependencies so route tests can inject fakes
 * without process-global module mocks (which leak into other test files). */
export function createDateCountsHandler(deps: DateCountsDeps = defaultDeps) {
    return async function GET(request: Request) {
        if (deps.isLockdownEnabled()) return deps.lockdownResponse();
        deps.triggerDueEmailsIfDue();

        const { searchParams } = new URL(request.url);
        const from = parseDate(searchParams.get('from'));
        const to = parseDate(searchParams.get('to'));
        const scopeRaw = searchParams.get('scope');
        const scope = isScope(scopeRaw) ? scopeRaw : null;
        const tz = parseTimezoneOffset(searchParams.get('tz'));

        if (!from || !to) {
            return NextResponse.json({ error: 'from and to must be YYYY-MM-DD' }, { status: 400 });
        }
        if (from > to) {
            return NextResponse.json({ error: 'from must be <= to' }, { status: 400 });
        }
        const days = dayDiffInclusive(from, to);
        if (days > MAX_DAYS) {
            return NextResponse.json({ error: `range must be at most ${MAX_DAYS} days` }, { status: 400 });
        }
        if (!scope) {
            return NextResponse.json({ error: 'scope must be one of: all, free, vip, paid, finished' }, { status: 400 });
        }

        const db = deps.createDb();
        if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 503 });

        const ipHash = await deps.hashValue(deps.clientIp(request));
        if (!(await deps.consumeRateLimit(db, `date-counts:ip:${ipHash}`, 60, 60))) {
            return deps.rateLimitedResponse();
        }

        try {
            const counts = emptyCounts(from, to);

            if (scope === 'finished') {
                const all = await deps.getPublishedFinishedMatches(db, { excludeVoid: true });
                for (const match of all) {
                    const day = matchLocalDay(match, tz);
                    if (day !== null && day >= from && day <= to) {
                        counts[day] = (counts[day] ?? 0) + 1;
                    }
                }
            } else {
                const tiers = tiersForScope(scope);
                // Widen by one day on both sides so a tz-shifted kickoff is not missed,
                // then filter by the computed local day.
                const fromPad = addDays(from, -1);
                const toPad = addDays(to, 1);
                const { data, error } = await db
                    .from('matches')
                    .select('id, kickoff, match_date, tier, ai_prediction, result')
                    .in('tier', tiers)
                    .gte('match_date', fromPad)
                    .lte('match_date', toPad)
                    .not('ai_prediction', 'is', null)
                    .limit(2000);
                if (error) throw new Error(`Failed to load date counts: ${error.message}`);

                for (const row of (data ?? []) as Array<{
                    id: string;
                    kickoff: string;
                    match_date: string | null;
                    tier: string | null;
                    ai_prediction: unknown;
                    result: string | null;
                }>) {
                    // Published tips only: free/vip/paid (never unassigned) with a prediction.
                    if (row.tier !== 'free' && row.tier !== 'vip' && row.tier !== 'paid') continue;
                    if (!row.ai_prediction) continue;
                    if (row.result === 'void') continue;
                    const day = matchLocalDay({ matchDate: row.match_date ?? undefined, timestamp: row.kickoff }, tz);
                    if (day !== null && day >= from && day <= to) {
                        counts[day] = (counts[day] ?? 0) + 1;
                    }
                }
            }

            const res = NextResponse.json({ counts });
            res.headers.set('Cache-Control', 'public, max-age=60');
            return res;
        } catch (error) {
            console.error('[API App Matches DateCounts] Error:', error);
            return NextResponse.json({ error: 'Failed to load date counts' }, { status: 500 });
        }
    };
}
