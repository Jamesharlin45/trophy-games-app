import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { loadGoalFixtures } from '@/lib/goals/run';

export const dynamic = 'force-dynamic';

// GET /api/admin/goals/fixtures?date=YYYY-MM-DD — stored, non-finished
// fixtures for the date (DB only; no API-Football fixture sync during prediction flows).
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NextResponse.json({ error: 'A date (YYYY-MM-DD) is required' }, { status: 400 });
    }

    try {
        const fixtures = await loadGoalFixtures(db, date);
        return NextResponse.json({ date, fixtures });
    } catch (error) {
        console.error('[Admin Goals Fixtures API] Failed to load fixtures:', error);
        return NextResponse.json({ error: 'Failed to load fixtures' }, { status: 500 });
    }
}
