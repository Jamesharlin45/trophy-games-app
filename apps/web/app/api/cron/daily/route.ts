import { NextResponse } from 'next/server';
import { nowIso } from '@/lib/db/dates';
import { createDb } from '@/lib/db/client';
import { runAutomatedAnalysis } from '@/lib/db/analysis';
import { markExpiredGrantsAsExpired } from '@/lib/db/tokens';
import { syncFixtures, type SyncFixturesResult } from '@/lib/sync-fixtures';
import { settleMatches } from '@/lib/settle';
import { backfillMissingLogos } from '@/lib/db/logos';
import { isCronRequestAuthorized } from '@/lib/cron-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// GET /api/cron/daily — once-a-day job (Vercel Cron, 05:00 UTC):
//   1. sync today's fixtures into the matches table (new rows start as
//      tier 'unassigned' af-* matches)
//   2. settle finished af-* picks from past matches
//   2b. mark expired grants as expired (is_active = false)
//   3. run the same automatic analysis as the "Run Analysis" button for today
//      (runAutomatedAnalysis reads the stored matches; it syncs itself when
//      none are stored)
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
            sync: null,
            settle: null,
            analysis: null,
        });
    }

    const date = nowIso().split('T')[0];

    // 1. Sync today's fixtures (best effort: analysis syncs when needed).
    let sync: SyncFixturesResult | null = null;
    let syncError: string | null = null;
    try {
        sync = await syncFixtures(db, date);
    } catch (error) {
        syncError = error instanceof Error ? error.message : String(error);
        console.error('[Cron Daily] Sync failed:', error);
    }

    let settle;
    try {
        settle = await settleMatches(db);
    } catch (error) {
        console.error('[Cron Daily] Settlement failed:', error);
        return NextResponse.json(
            {
                date,
                error: 'Settlement failed',
                detail: 'Internal error',
                sync,
                syncError,
            },
            { status: 500 },
        );
    }

    // 2b. Mark expired grants as expired (is_active = false) so the app
    // endpoints count them as inactive even before anyone revokes them.
    let expiredMarked = 0;
    try {
        expiredMarked = await markExpiredGrantsAsExpired(db);
    } catch (error) {
        console.error('[Cron Daily] Marking expired grants failed:', error);
    }

    // Idempotent logo backfill for the last three days: every settled or
    // published match keeps a crest and league logo.
    let logos: Awaited<ReturnType<typeof backfillMissingLogos>> | null = null;
    let logoError: string | null = null;
    try {
        logos = await backfillMissingLogos(db, { days: 3 });
    } catch (error) {
        logoError = error instanceof Error ? error.message : String(error);
        console.error('[Cron Daily] Logo backfill failed:', error);
    }

    let analysis: Awaited<ReturnType<typeof runAutomatedAnalysis>> | null = null;
    let analysisError: string | null = null;
    try {
        analysis = await runAutomatedAnalysis(db, { date });
    } catch (error) {
        analysisError = error instanceof Error ? error.message : String(error);
        console.error('[Cron Daily] Analysis failed:', error);
    }

    return NextResponse.json({
        date,
        ok: analysisError === null,
        sync,
        syncError,
        settle,
        expiredMarked,
        logos,
        logoError,
        analysis,
        analysisError,
    });
}
