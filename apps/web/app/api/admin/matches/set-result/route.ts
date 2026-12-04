import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { SetResultRequestError, setManualResult } from '@/lib/db/set-result';
import { requireAdmin } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';

/** POST /api/admin/matches/set-result — enter a final score (auto-graded) or
 * an explicit WIN/LOSS/VOID outcome for a match the results sync could not
 * settle. Admin access is enforced by proxy.ts. */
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
        const outcome = typeof body.outcome === 'string'
            ? body.outcome.toUpperCase()
            : undefined;
        const result = await setManualResult(db, {
            matchId: String(body.matchId ?? ''),
            ...(outcome === 'WIN' || outcome === 'LOSS' || outcome === 'VOID' ? { outcome } : {}),
            ...(body.scoreHome !== undefined && body.scoreHome !== null && body.scoreHome !== ''
                ? { scoreHome: Number(body.scoreHome) }
                : {}),
            ...(body.scoreAway !== undefined && body.scoreAway !== null && body.scoreAway !== ''
                ? { scoreAway: Number(body.scoreAway) }
                : {}),
        });
        return NextResponse.json({ ok: true, ...result });
    } catch (error) {
        if (error instanceof SetResultRequestError) {
            return NextResponse.json({ error: error.message }, { status: error.status });
        }
        console.error('[Admin Set Result] Failed:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Failed to set result' },
            { status: 500 },
        );
    }
}
