import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { getById } from '@/lib/db/matches';
import { enforceMatchTierAccess, tierAccessHeaders, tierEnforcementEnabled } from '@/lib/tier-access';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
    triggerDueEmailsIfDue();
    const { searchParams } = new URL(request.url);
    const matchId = searchParams.get('matchId');
    if (!matchId) {
        return NextResponse.json({ error: 'matchId is required' }, { status: 400 });
    }

    const db = createDb();
    if (!db) return NextResponse.json(null);

    try {
        const match = await getById(db, matchId, { excludeUnpublishedPicks: true, excludeVoid: true });
        const gated = await enforceMatchTierAccess(db, request, match);
        const res = NextResponse.json(gated.match);
        if (gated.enforced) {
            const headers = tierAccessHeaders();
            for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
        }
        return res;
    } catch (error) {
        console.error('[API App Matches ById] Error:', error);
        return NextResponse.json({ error: 'Failed to load match' }, { status: 500 });
    }
}
