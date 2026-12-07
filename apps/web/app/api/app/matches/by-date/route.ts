import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { getByDate } from '@/lib/db/matches';
import { enforceMatchesTierAccess, tierAccessHeaders } from '@/lib/tier-access';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
    triggerDueEmailsIfDue();
    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date');
    if (!date) {
        return NextResponse.json({ error: 'date is required' }, { status: 400 });
    }

    const db = createDb();
    if (!db) return NextResponse.json([]);

    try {
        const matches = await getByDate(db, date, { excludeUnpublishedPicks: true, excludeVoid: true });
        const gated = await enforceMatchesTierAccess(db, request, matches);
        const res = NextResponse.json(gated.matches);
        if (gated.enforced) {
            const headers = tierAccessHeaders();
            for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
        }
        return res;
    } catch (error) {
        console.error('[API App Matches ByDate] Error:', error);
        return NextResponse.json({ error: 'Failed to load matches' }, { status: 500 });
    }
}
