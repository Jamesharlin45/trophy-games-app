import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { recordAudit } from '@/lib/db/audit';
import {
    buildCleanupCsv,
    CleanupFailure,
    CleanupRequestError,
    cleanupRowsForBackup,
    deleteOldMatches,
    type CleanupMode,
    type CleanupScopes,
} from '@/lib/db/cleanup';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function scopesOf(body: Record<string, unknown>): CleanupScopes {
    if (!Array.isArray(body.scopes)) return [];
    return body.scopes.filter(
        (scope): scope is CleanupScopes[number] =>
            scope === 'unpublished' || scope === 'published_finished' || scope === 'published_open',
    );
}

function errorResponse(error: unknown): NextResponse {
    if (error instanceof CleanupRequestError) {
        return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof CleanupFailure) {
        return NextResponse.json({ error: error.message, detail: error.detail }, { status: 500 });
    }
    console.error('[Admin Cleanup] Failed:', error instanceof Error ? error.message : 'unknown error');
    return NextResponse.json(
        { error: error instanceof Error ? error.message : 'Cleanup failed' },
        { status: 500 },
    );
}

/** POST /api/admin/matches/cleanup — preview, CSV backup or a delete batch.
 * Admin access is enforced by proxy.ts; no token value is ever returned. */
export async function POST(req: Request) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    let body: Record<string, unknown>;
    try {
        body = (await req.json()) as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const input = {
        mode: (body.mode === 'on_date' ? 'on_date' : 'before_date') as CleanupMode,
        date: String(body.date ?? body.before ?? ''),
        scopes: scopesOf(body),
        dryRun: body.dryRun !== false,
        ...(typeof body.confirm === 'string' ? { confirm: body.confirm } : {}),
        ...(typeof body.expectedCount === 'number' ? { expectedCount: body.expectedCount } : {}),
        ...(typeof body.limit === 'number' ? { limit: body.limit } : {}),
    };

    try {
        if (body.csv === true) {
            const rows = await cleanupRowsForBackup(db, input);
            return new NextResponse(buildCleanupCsv(rows), {
                status: 200,
                headers: {
                    'Content-Type': 'text/csv; charset=utf-8',
                    'Content-Disposition': 'attachment; filename="deleted-matches-backup.csv"',
                },
            });
        }
        const result = await deleteOldMatches(db, input);
        if (!input.dryRun) {
            await recordAudit(db, {
                action: 'cleanup',
                targetType: 'matches',
                metadata: { mode: input.mode, date: input.date },
            });
        }
        return NextResponse.json(result);
    } catch (error) {
        return errorResponse(error);
    }
}
