import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { settlePendingMatches } from '@/lib/settlement';
import { requireAdmin } from '@/lib/admin-auth';
import { recordAudit } from '@/lib/db/audit';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// POST /api/admin/settle — admin auto-settle (optional matchIds, dryRun).
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const { data, error } = await db
        .from('sync_state')
        .select('auto_settle_at, auto_settle_result')
        .eq('id', 1)
        .limit(1);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    const row = (data?.[0] ?? {}) as { auto_settle_at?: string | null; auto_settle_result?: unknown };
    return NextResponse.json({
        lastRunAt: row.auto_settle_at ?? null,
        lastResult: row.auto_settle_result ?? null,
    });
}

export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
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

    let body: Record<string, unknown> = {};
    try {
        body = (await request.json()) as Record<string, unknown>;
    } catch {
        // Empty body is fine for "settle all pending".
    }

    const matchIds = Array.isArray(body.matchIds)
        ? body.matchIds.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
        : undefined;
    const dryRun = body.dryRun === true;
    const maxMatches = typeof body.maxMatches === 'number' && Number.isFinite(body.maxMatches)
        ? Math.max(1, Math.min(500, Math.floor(body.maxMatches)))
        : 200;

    try {
        const result = await settlePendingMatches({
            db,
            now: new Date().toISOString(),
            maxMatches,
            dryRun,
            matchIds: matchIds && matchIds.length > 0 ? matchIds : undefined,
        });
        await recordAudit(db, {
            action: 'settle',
            targetType: 'matches',
            metadata: { source: 'admin', dryRun, count: matchIds?.length ?? 0 },
        });
        return NextResponse.json({
            ...result,
            // Backward-compatible fields for the Analysis page settle report.
            candidates: result.checked,
            fetched: result.apiRequestsUsed,
            skipped: Math.max(0, result.checked - result.settled - result.needsReview),
        });
    } catch (error) {
        console.error('[Admin Settle API] Settlement failed:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Settlement failed' },
            { status: 500 },
        );
    }
}
