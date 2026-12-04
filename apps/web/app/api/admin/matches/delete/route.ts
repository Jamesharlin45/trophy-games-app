import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import {
    CleanupFailure,
    CleanupRequestError,
    CLEANUP_BATCH_SIZE,
    deleteMatchRows,
} from '@/lib/db/cleanup';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

interface MatchIdRow {
    id: string;
    external_id: string | null;
}

/** POST /api/admin/matches/delete — single-row and "Delete selected" action.
 * Uses the same child-first, verified delete primitive as retention cleanup. */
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
    try {
        if (body.confirm !== 'DELETE') {
            throw new CleanupRequestError('Type DELETE to confirm', 400);
        }
        const requested = Array.isArray(body.ids)
            ? body.ids.filter((id): id is string => typeof id === 'string' && id.trim() !== '')
            : [];
        if (requested.length === 0) throw new CleanupRequestError('Select at least one match', 400);
        if (requested.length > CLEANUP_BATCH_SIZE) {
            throw new CleanupRequestError(`At most ${CLEANUP_BATCH_SIZE} matches may be deleted at once`, 400);
        }

        const byRowId = await db.from('matches').select('id, external_id').in('id', requested);
        if (byRowId.error) throw new Error(`Failed to resolve matches: ${byRowId.error.message}`);
        const byExternalId = await db.from('matches').select('id, external_id').in('external_id', requested);
        if (byExternalId.error) throw new Error(`Failed to resolve matches: ${byExternalId.error.message}`);
        const rows = [...(byRowId.data ?? []), ...(byExternalId.data ?? [])] as MatchIdRow[];
        const ids = [...new Set(rows.map((row) => row.id))];
        const externalIds = [...new Set(rows.map((row) => row.external_id ?? '').filter(Boolean))];
        if (ids.length === 0) throw new CleanupRequestError('No matching matches found', 404);
        if (typeof body.expectedCount === 'number' && body.expectedCount !== ids.length) {
            throw new CleanupRequestError('Selection changed. Refresh the list and try again.', 409);
        }

        const result = await deleteMatchRows(db, ids, externalIds);
        return NextResponse.json({ success: result.remaining === 0, ...result });
    } catch (error) {
        if (error instanceof CleanupRequestError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        if (error instanceof CleanupFailure) {
            return NextResponse.json({ error: error.message, detail: error.detail }, { status: 500 });
        }
        console.error('[Admin Delete Match] Failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Delete failed' },
            { status: 500 },
        );
    }
}
