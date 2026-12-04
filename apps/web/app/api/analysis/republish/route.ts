import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { republishApprovedResults } from '@/lib/db/analysis';
import { requireAdmin } from '@/lib/admin-auth';

// POST /api/analysis/republish — re-apply an approved split to matches for a date.
export async function POST(req: Request) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
    const db = createDb();
    if (!db) {
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    }

    try {
        const { date, resultId } = (await req.json()) as { date?: string; resultId?: string };
        if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return NextResponse.json({ error: 'A valid date is required' }, { status: 400 });
        }

        const report = await republishApprovedResults(db, { date, resultId });
        return NextResponse.json(report, { status: report.success ? 200 : 500 });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error('[Analysis API] Re-publish failed:', message);
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
