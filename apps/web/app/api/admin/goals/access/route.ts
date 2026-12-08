import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { fetchApiAccessStatus } from '@/lib/goals/recent-results';

export const dynamic = 'force-dynamic';

// GET /api/admin/goals/access — plan and request allowance reported by
// API-Football /status. The key itself is never returned or logged.
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;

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
