import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { getByDate } from '@/lib/db/analysis';
import { MAX_MATCHES, MAX_MATCHES_LIMIT, TOTAL_QUOTA, exactTierQuotas } from '@/lib/db/analysis-run';
import { requireAdmin } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';

/** Quota settings the admin form and the split display need. */
function analysisConfig() {
    return {
        quotas: { ...exactTierQuotas(), total: TOTAL_QUOTA },
        maxMatches: MAX_MATCHES,
        maxMatchesLimit: MAX_MATCHES_LIMIT,
    };
}

// GET /api/analysis?date=YYYY-MM-DD - Get analysis for a specific date
export async function GET(req: Request) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
    const db = createDb();
    if (!db) {
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    }

    try {
        const { searchParams } = new URL(req.url);
        const date = searchParams.get('date');

        if (!date) {
            return NextResponse.json({ error: 'Missing date parameter' }, { status: 400 });
        }

        const result = await getByDate(db, date);
        return NextResponse.json(result ? { ...result, config: analysisConfig() } : { notFound: true, config: analysisConfig() });
    } catch (error) {
        console.error('[Analysis API] Get failed:', error);
        return NextResponse.json({ error: error instanceof Error ? error.message : 'Failed to fetch analysis' }, { status: 500 });
    }
}
