import { NextResponse } from 'next/server';
import { toIso } from '@/lib/db/dates';
import { createDb } from '@/lib/db/client';
import { deleteOldMatches } from '@/lib/db/cleanup';
import { backfillMissingLogos } from '@/lib/db/logos';
import { syncResults } from '@/lib/sync-results';
import { isCronRequestAuthorized } from '@/lib/cron-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

interface RetentionResult {
    enabled: boolean;
    days: number;
    before: string | null;
    deleted: number;
    error?: string;
}

/** Automatic retention: unpublished rows older than MATCH_RETENTION_DAYS
 * (default 3; 0 disables). Published tips are never auto-deleted. Uses the
 * same guarded deleteOldMatches function as the admin cleanup card. */
async function runRetention(db: NonNullable<ReturnType<typeof createDb>>): Promise<RetentionResult> {
    const raw = process.env.MATCH_RETENTION_DAYS ?? '3';
    const parsed = Number(raw);
    const days = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 3;
    if (days === 0) return { enabled: false, days, before: null, deleted: 0 };
    const before = toIso(Date.now() - days * 24 * 60 * 60 * 1000).slice(0, 10);
    try {
        const preview = await deleteOldMatches(db, {
            mode: 'before_date',
            date: before,
            scopes: ['unpublished'],
            dryRun: true,
        });
        const result = await deleteOldMatches(db, {
            mode: 'before_date',
            date: before,
            scopes: ['unpublished'],
            dryRun: false,
            confirm: 'DELETE',
            expectedCount: preview.total,
        });
        return { enabled: true, days, before, deleted: result.deleted };
    } catch (error) {
        return {
            enabled: true,
            days,
            before,
            deleted: 0,
            error: error instanceof Error ? error.message : 'Retention failed',
        };
    }
}

// GET /api/cron/sync-results — once-a-day job (Vercel Cron, registered in
// vercel.json). Settles finished fixture results into the matches table.
// Same auth as the other cron routes (Authorization: Bearer <CRON_SECRET>).
export async function GET(req: Request) {
    if (!process.env.CRON_SECRET) {
        return NextResponse.json({ error: 'CRON_SECRET is not configured' }, { status: 503 });
    }
    if (!isCronRequestAuthorized(req)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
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
        });
    }

    // Keep retention independent of a results-sync failure: stale unpublished
    // rows still need pruning even when the API/database hiccups.
    let result: Awaited<ReturnType<typeof syncResults>> | null = null;
    let syncError: string | null = null;
    try {
        result = await syncResults(db, { force: true });
    } catch (error) {
        syncError = error instanceof Error ? error.message : String(error);
        console.error('[Cron Sync Results] Failed:', error);
    }
    const retention = await runRetention(db);
    let logos: Awaited<ReturnType<typeof backfillMissingLogos>> | null = null;
    let logoError: string | null = null;
    try {
        logos = await backfillMissingLogos(db, { days: 3 });
    } catch (error) {
        logoError = error instanceof Error ? error.message : String(error);
        console.error('[Cron Sync Results] Logo backfill failed:', error);
    }
    const errors = [...(result?.errors ?? []), syncError, retention.error, logoError].filter(
        (message): message is string => typeof message === 'string' && message.length > 0,
    );
    return NextResponse.json(
        {
            ok: errors.length === 0,
            ...(result ?? {}),
            retention,
            logos,
            ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
        },
        { status: errors.length > 0 ? 500 : 200 },
    );
}
