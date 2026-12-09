import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { settlePendingMatches } from '@/lib/settlement';
import { isCronRequestAuthorized } from '@/lib/cron-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// GET /api/cron/settle — auto-settle published matches using API-Football.
// Auth: Authorization: Bearer <CRON_SECRET> (constant-time compare), GET only.
export async function GET(req: Request) {
    if (!isCronRequestAuthorized(req)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const db = createDb();
    if (!db) {
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    }

    const block = await getApiFootballBlockMessage(db);
    if (block) {
        return NextResponse.json({
            ok: true,
            skipped: true,
            reason: block.reason,
            message: block.message,
            checked: 0,
            settled: 0,
            apiRequestsUsed: 0,
        });
    }

    try {
        const result = await settlePendingMatches({ db, now: new Date().toISOString() });
        return NextResponse.json({ ok: true, ...result });
    } catch (error) {
        console.error('[Cron Settle] Settlement failed:', error);
        return NextResponse.json(
            { ok: false, error: 'Settlement failed' },
            { status: 500 },
        );
    }
}
