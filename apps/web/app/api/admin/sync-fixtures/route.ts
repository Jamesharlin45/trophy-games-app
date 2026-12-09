import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { readLastSyncedAt, syncFixtures, type FixturesSyncSummary } from '@/lib/sync-fixtures';
import { requireAdmin } from '@/lib/admin-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// GET — Run the fixture sync now (the same function the cron route and the
// admin Matches page's auto-sync use). The page reads matches from the
// database first, so new rows are visible as soon as the sync lands.
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    const block = await getApiFootballBlockMessage(db);
    if (block) {
        return NextResponse.json({
            ok: true,
            skipped: true,
            reason: block.reason,
            message: block.message,
        });
    }
    try {
        const summary = await syncFixtures();
        const lastSyncedAt = await readLastSyncedAt();
        const hasErrors = summary.errors.length > 0;
        return NextResponse.json(
            { ...summary, lastSyncedAt, ok: !hasErrors },
            { status: hasErrors ? 500 : 200 },
        );
    } catch (error) {
        console.error('[Admin Sync Fixtures API] GET failed:', error);
        const message = error instanceof Error ? error.message : 'Failed to sync fixtures';
        return NextResponse.json({ error: message, errors: [message], ok: false }, { status: 500 });
    }
}

// POST /api/admin/sync-fixtures — sync one date's fixtures into the matches
// table ("fixtures first" style). Idempotent and throttled to once per 3
// hours per date by syncFixtures.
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
        });
    }

    try {
        const body = (await req.json()) as { date?: string };
        const date = body.date?.trim();
        if (!date) {
            return NextResponse.json({ error: 'date is required' }, { status: 400 });
        }
        const result: FixturesSyncSummary = await syncFixtures(db, date);
        const hasErrors = result.errors.length > 0;
        return NextResponse.json(
            {
                ...result,
                ok: !hasErrors,
                ...(hasErrors ? { error: result.errors.join('; ') } : {}),
            },
            { status: hasErrors ? 500 : 200 },
        );
    } catch (error) {
        console.error('[Admin Sync Fixtures API] Failed to sync fixtures:', error);
        const message = error instanceof Error ? error.message : 'Failed to sync fixtures';
        return NextResponse.json({ error: message, errors: [message], ok: false }, { status: 500 });
    }
}
