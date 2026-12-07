import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { getByTypeAndDate } from '@/lib/db/matches';
import type { MatchTier } from '@/lib/db/types';
import { enforceMatchesTierAccess, tierAccessHeaders } from '@/lib/tier-access';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MATCH_TIERS: readonly MatchTier[] = ['free', 'paid', 'vip', 'unassigned'];

function isMatchTier(value: string | null): value is MatchTier {
    return value !== null && MATCH_TIERS.some((tier) => tier === value);
}

export async function GET(request: Request) {
    triggerDueEmailsIfDue();
    const { searchParams } = new URL(request.url);
    const matchType = searchParams.get('matchType');
    const date = searchParams.get('date');

    if (!isMatchTier(matchType)) {
        return NextResponse.json(
            { error: 'matchType must be one of: free, paid, vip, unassigned' },
            { status: 400 },
        );
    }
    if (!date) {
        return NextResponse.json({ error: 'date is required' }, { status: 400 });
    }

    const rawLimit = searchParams.get('limit');
    let limit: number | undefined;
    if (rawLimit !== null && rawLimit !== '') {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1) {
            return NextResponse.json({ error: 'limit must be a positive integer' }, { status: 400 });
        }
        limit = parsed;
    }

    const db = createDb();
    if (!db) {
        console.error('[API App Matches ByTypeAndDate] Supabase not configured');
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 503 });
    }

    try {
        const matches = await getByTypeAndDate(db, matchType, date, limit, {
            excludeUnpublishedPicks: matchType === 'unassigned',
            excludeVoid: true,
        });
        const gated = await enforceMatchesTierAccess(db, request, matches);
        const res = NextResponse.json(gated.matches);
        if (gated.enforced) {
            const headers = tierAccessHeaders();
            for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
        }
        return res;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[API App Matches ByTypeAndDate] Error:', message);
        return NextResponse.json({ error: 'Failed to load matches', details: 'Internal error' }, { status: 500 });
    }
}
