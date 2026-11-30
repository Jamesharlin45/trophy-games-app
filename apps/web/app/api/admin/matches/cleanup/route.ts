import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import {
    CleanupRequestError,
    deleteOldMatches,
    type CleanupScopes,
} from '@/lib/db/cleanup';

export const dynamic = 'force-dynamic';

/** POST /api/admin/matches/cleanup — preview (dryRun) or delete old matches.
 * Admin access is enforced by proxy.ts; no token value is ever returned. */
export async function POST(req: Request) {
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    let body: Record<string, unknown>;
    try {
        body = (await req.json()) as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    try {
        const dryRun = body.dryRun !== false;
        const scopes = Array.isArray(body.scopes)
            ? (body.scopes.filter(
                (s): s is CleanupScopes[number] =>
                    s === 'unpublished' || s === 'published_finished' || s === 'published_open',
            ) as CleanupScopes)
            : [];
        const result = await deleteOldMatches(db, {
            before: String(body.before ?? ''),
            scopes,
            dryRun,
            ...(typeof body.confirm === 'string' ? { confirm: body.confirm } : {}),
            ...(typeof body.expectedCount === 'number' ? { expectedCount: body.expectedCount } : {}),
        });
        return NextResponse.json(result);
    } catch (error) {
        if (error instanceof CleanupRequestError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error('[Admin Cleanup] Failed:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Cleanup failed' },
            { status: 500 },
        );
    }
}
