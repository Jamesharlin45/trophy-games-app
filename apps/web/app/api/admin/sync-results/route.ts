import { NextResponse, after } from 'next/server';
import { createDb } from '@/lib/db/client';
import { maybeSyncResultsAfter, syncResults } from '@/lib/sync-results';
import { requireAdmin } from '@/lib/admin-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

// GET /api/admin/sync-results — the "Refresh results" button on the admin
// Matches page. Forces the run (the opportunistic in-app trigger is throttled
// to once per 15 minutes; admins expect an immediate refresh).
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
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
            errors: [],
            updated: 0,
            checked: 0,
        });
    }

    // Register the same guarded opportunistic sync used by the mobile app.
    // The forced run below stamps sync_state, so this normally skips (recent
    // sync); it only runs when the forced fetch was itself skipped.
    after(async () => {
        try {
            await maybeSyncResultsAfter(db);
        } catch (error) {
            console.error('[Admin Sync Results] Opportunistic sync failed:', error);
        }
    });

    try {
        const result = await syncResults(db, { force: true });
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
        console.error('[Admin Sync Results] Failed:', error);
        const message = error instanceof Error ? error.message : 'Failed to sync results';
        return NextResponse.json({ error: message, errors: [message], ok: false }, { status: 500 });
    }
}
