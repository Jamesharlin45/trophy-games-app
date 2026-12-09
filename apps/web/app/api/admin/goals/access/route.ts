import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { fetchApiAccessStatus } from '@/lib/goals/recent-results';
import {
    getApiFootballBlockMessage,
    getApiFootballBudgetSnapshot,
} from '@/lib/api-football-hub';

export const dynamic = 'force-dynamic';

// GET /api/admin/goals/access — plan and request allowance reported by
// API-Football /status. The key itself is never returned or logged. While the
// gateway is paused/exhausted/disabled the call is skipped and the remaining
// budget is still reported so the page can disable the run buttons.
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;

    const block = await getApiFootballBlockMessage();
    if (block) {
        const snapshot = await getApiFootballBudgetSnapshot();
        return NextResponse.json({
            plan: null,
            active: null,
            requestsToday: null,
            dailyLimit: null,
            remaining: snapshot.effectiveRemaining,
            notes: [
                block.message,
                `Today's cap: ${snapshot.used}/${snapshot.cap} used.`,
            ],
            errors: [],
            skipped: true,
            reason: block.reason,
        });
    }

    try {
        const status = await fetchApiAccessStatus();
        return NextResponse.json(status);
    } catch (error) {
        console.error('[Admin Goals Access API] Failed to read API access:', error);
        return NextResponse.json(
            { error: error instanceof Error ? error.message : 'Failed to read API access' },
            { status: 502 },
        );
    }
}
