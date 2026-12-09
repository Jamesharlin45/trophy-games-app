import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { recordAudit } from '@/lib/db/audit';
import {
    createSettlementBudget,
    settlePendingMatches,
    settleSelectedMatches,
    type SettlementOptions,
} from '@/lib/settlement';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function readMode(value: unknown): 'auto' | 'ai' {
    return value === 'ai' ? 'ai' : 'auto';
}

function readIds(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.trim() !== ''))];
}

/** POST /api/admin/matches/settle — settle one or more picks.
 * Body:
 *   { ids: string[], mode?: 'auto' | 'ai', force?: boolean }
 *   { pending: true, mode?: 'auto' | 'ai' }
 *
 * `auto` runs the deterministic engine first and only asks DeepSeek when the
 * market cannot be graded; `ai` asks DeepSeek directly. Each request has a
 * 15-call AI budget and stops immediately on 401/402. Admin results are never
 * overwritten unless `force` is true. */
export async function POST(req: Request) {
    const denied = await requireAdmin(req);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const block = await getApiFootballBlockMessage(db);
    if (block) {
        // The Matches page surfaces `error`, so it shows the pause/cap reason
        // instead of a misleading "settled 0" toast.
        return NextResponse.json({
            success: false,
            skipped: true,
            reason: block.reason,
            message: block.message,
            error: block.message,
            requested: 0,
            found: 0,
            settled: 0,
            won: 0,
            lost: 0,
            void: 0,
            aiUsed: 0,
            apiRequestsUsed: 0,
        });
    }

    let body: Record<string, unknown>;
    try {
        body = (await req.json()) as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const mode = readMode(body.mode);
    const options: SettlementOptions = {
        mode,
        force: body.force === true,
        budget: createSettlementBudget(15),
    };

    try {
        if (body.pending === true) {
            const summary = await settlePendingMatches(db, options, 500);
            await recordAudit(db, { action: 'settle', targetType: 'matches', metadata: { mode, pending: true } });
            return NextResponse.json({ success: summary.errors.length === 0, ...summary });
        }
        const ids = readIds(body.ids);
        if (ids.length === 0) {
            return NextResponse.json({ error: 'Provide at least one match id or pending: true' }, { status: 400 });
        }
        const summary = await settleSelectedMatches(db, ids, options);
        await recordAudit(db, { action: 'settle', targetType: 'matches', metadata: { mode, count: ids.length } });
        return NextResponse.json({ success: summary.errors.length === 0, ...summary });
    } catch (error) {
        console.error('[Admin Settle Matches] Failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Settlement failed' },
            { status: 500 },
        );
    }
}
