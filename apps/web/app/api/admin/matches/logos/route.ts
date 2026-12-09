import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { backfillMissingLogos } from '@/lib/db/logos';
import { requireAdmin } from '@/lib/admin-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** POST /api/admin/matches/logos — "Fix missing logos" action.
 * Idempotently fills crest/league logos for matches from the last N days
 * (default 60, max 365). Admin access is enforced by proxy.ts. */
export async function POST(req: Request) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const block = await getApiFootballBlockMessage(db);
    if (block) {
        return NextResponse.json({
            ok: true,
            skipped: true,
            reason: block.reason,
            message: block.message,
            updated: 0,
        });
    }

    let body: Record<string, unknown> = {};
    try {
        body = (await req.json()) as Record<string, unknown>;
    } catch {
        body = {};
    }
    const requested = Number(body.days);
    const days = Number.isSafeInteger(requested) && requested > 0
        ? Math.min(365, requested)
        : 60;

    try {
        const result = await backfillMissingLogos(db, { days, maxRows: 2000 });
        return NextResponse.json({ success: true, days, ...result });
    } catch (error) {
        console.error('[Admin Logos] Backfill failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Logo backfill failed' },
            { status: 500 },
        );
    }
}
