import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { runGoalsPredictions } from '@/lib/goals/run';
import {
    getApiFootballBlockMessage,
    getApiFootballBudgetSnapshot,
} from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';

function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
}

// POST /api/admin/goals/run — compute the model for the selected fixtures.
export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    let body: unknown;
    try {
        body = await request.json();
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const record = body as Record<string, unknown>;
    const date = typeof record.date === 'string' ? record.date.trim() : '';
    const matchIds = stringArray(record.matchIds);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return NextResponse.json({ error: 'A date (YYYY-MM-DD) is required' }, { status: 400 });
    }
    if (matchIds.length === 0) {
        return NextResponse.json({ error: 'Select at least one fixture' }, { status: 400 });
    }

    const block = await getApiFootballBlockMessage(db);
    if (block) {
        const snapshot = await getApiFootballBudgetSnapshot(db);
        return NextResponse.json({
            ok: true,
            skipped: true,
            reason: block.reason,
            message: block.message,
            cards: [],
            apiRequestsUsed: 0,
            requestEstimate: 0,
            sequenceSource: record.exactSequences === true ? 'exact' : 'predictions',
            remaining: snapshot.effectiveRemaining,
            budgetStopped: block.message,
            errors: [block.message],
        });
    }

    try {
        const result = await runGoalsPredictions(db, {
            date,
            matchIds,
            useAi: record.useAi !== false,
            sameLeagueOnly: record.sameLeagueOnly === true,
            exactSequences: record.exactSequences === true,
        });
        return NextResponse.json(result);
    } catch (error) {
        console.error('[Admin Goals Run API] Failed to run the model:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Failed to run the goals model' },
            { status: 500 },
        );
    }
}
