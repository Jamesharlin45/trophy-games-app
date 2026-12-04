import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { getPublishingCheck } from '@/lib/db/publish-check';
import { requireAdmin } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';

// GET /api/analysis/publish-check?date=YYYY-MM-DD[&deviceId=...&username=...]
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) {
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    }

    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date');
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NextResponse.json({ error: 'A valid date is required' }, { status: 400 });
    }
    const deviceId = searchParams.get('deviceId') ?? undefined;
    const username = searchParams.get('username') ?? undefined;

    try {
        return NextResponse.json(await getPublishingCheck(db, { date, deviceId, username }));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Analysis API] Publishing check failed:', message);
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
