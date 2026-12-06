import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { adjustAnalysisPick, type TierName } from '@/lib/db/analysis-run';
import { requireAdmin } from '@/lib/admin-auth';

// POST /api/analysis/adjust - Move a pick to another tier or replace it with
// the match's next-best candidate. Only the analysis_result row changes;
// Approve remains the only writer of matches.
export async function POST(req: Request) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
    const db = createDb();
    if (!db) {
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    }

    try {
        const body = (await req.json()) as {
            resultId?: string;
            matchId?: string;
            action?: 'move' | 'replace';
            targetTier?: TierName;
        };
        if (!body.resultId || !body.matchId) {
            return NextResponse.json({ error: 'Missing resultId or matchId' }, { status: 400 });
        }
        if (body.action !== 'move' && body.action !== 'replace') {
            return NextResponse.json({ error: 'action must be "move" or "replace"' }, { status: 400 });
        }
        if (body.action === 'move' && body.targetTier !== 'free' && body.targetTier !== 'vip' && body.targetTier !== 'paid') {
            return NextResponse.json({ error: 'A valid targetTier is required for a move' }, { status: 400 });
        }

        const result = await adjustAnalysisPick(db, {
            resultId: body.resultId,
            matchId: body.matchId,
            action: body.action,
            ...(body.targetTier ? { targetTier: body.targetTier } : {}),
        });
        return NextResponse.json(result);
    } catch (error) {
        console.error('[Analysis API] Adjust failed:', error);
        return NextResponse.json({ error: error instanceof Error ? error.message : 'Adjust failed' }, { status: 400 });
    }
}
