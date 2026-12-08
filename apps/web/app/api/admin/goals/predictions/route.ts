import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import {
    listGoalPredictions,
    parseGoalDraftInput,
    publishGoalPrediction,
    removeGoalPrediction,
    saveGoalDraft,
    type GoalPublishTier,
} from '@/lib/db/goals';
import type { GoalHeadline } from '@/lib/goals/types';

export const dynamic = 'force-dynamic';

function isTier(value: unknown): value is GoalPublishTier {
    return value === 'free' || value === 'paid' || value === 'vip';
}

function headlineOf(value: unknown): GoalHeadline {
    return value === 'over_under' ? 'over_under' : 'correct_score';
}

// GET /api/admin/goals/predictions?date=YYYY-MM-DD — stored drafts/picks.
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const { searchParams } = new URL(request.url);
    const date = searchParams.get('date');
    try {
        const predictions = await listGoalPredictions(db, {
            ...(date ? { date } : {}),
            limit: 100,
        });
        return NextResponse.json({ predictions });
    } catch (error) {
        console.error('[Admin Goals Predictions API] GET failed:', error);
        return NextResponse.json({ error: 'Failed to list goals predictions' }, { status: 500 });
    }
}

// POST /api/admin/goals/predictions — save-draft | publish | remove.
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
    const action = typeof record.action === 'string' ? record.action : '';

    try {
        if (action === 'save-draft') {
            const draft = parseGoalDraftInput(record.draft);
            if (!draft) return NextResponse.json({ error: 'Invalid draft payload' }, { status: 400 });
            const prediction = await saveGoalDraft(db, draft);
            return NextResponse.json({ success: true, prediction });
        }

        if (action === 'publish') {
            const tier = record.tier;
            if (!isTier(tier)) {
                return NextResponse.json({ error: 'tier must be free, paid or vip' }, { status: 400 });
            }
            const headline = headlineOf(record.headline);
            let predictionId = typeof record.predictionId === 'string' ? record.predictionId.trim() : '';

            if (!predictionId) {
                const draft = parseGoalDraftInput(record.draft);
                if (!draft) {
                    return NextResponse.json(
                        { error: 'predictionId or a valid draft payload is required' },
                        { status: 400 },
                    );
                }
                const saved = await saveGoalDraft(db, draft);
                predictionId = saved.id;
            }

            const result = await publishGoalPrediction(db, {
                predictionId,
                tier,
                headline,
                replace: record.replace === true,
            });
            const status = result.ok ? 200 : result.status === 'needs_confirmation' ? 409 : 500;
            return NextResponse.json(result, { status });
        }

        if (action === 'remove') {
            const predictionId = typeof record.predictionId === 'string' ? record.predictionId.trim() : '';
            if (!predictionId) {
                return NextResponse.json({ error: 'predictionId is required' }, { status: 400 });
            }
            await removeGoalPrediction(db, predictionId);
            return NextResponse.json({ success: true });
        }

        return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
    } catch (error) {
        console.error('[Admin Goals Predictions API] POST failed:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Failed to save goals prediction' },
            { status: 500 },
        );
    }
}
