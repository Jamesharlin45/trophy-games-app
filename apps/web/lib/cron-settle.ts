import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { settlePendingMatches } from '@/lib/settlement';
import { isCronRequestAuthorized } from '@/lib/cron-auth';
import { getApiFootballBlockMessage } from '@/lib/api-football-hub';

export interface CronSettleDeps {
    createDb: typeof createDb;
    settlePendingMatches: typeof settlePendingMatches;
    getApiFootballBlockMessage: typeof getApiFootballBlockMessage;
}

const defaultDeps: CronSettleDeps = {
    createDb,
    settlePendingMatches,
    getApiFootballBlockMessage,
};

/** Build the GET /api/cron/settle handler with explicit dependencies so route
 * tests can inject fakes without process-global module mocks (which leak into
 * other test files). Kept out of the route file because Next.js typedRoutes
 * requires route files to export only handlers and route configuration. */
export function createCronSettleHandler(deps: CronSettleDeps = defaultDeps) {
    // Auto-settle published matches using API-Football.
    // Auth: Authorization: Bearer <CRON_SECRET> (constant-time compare), GET only.
    return async function GET(req: Request) {
        if (!isCronRequestAuthorized(req)) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const db = deps.createDb();
        if (!db) {
            return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
        }

        const block = await deps.getApiFootballBlockMessage(db);
        if (block) {
            return NextResponse.json({
                ok: true,
                skipped: true,
                reason: block.reason,
                message: block.message,
                checked: 0,
                settled: 0,
                apiRequestsUsed: 0,
            });
        }

        try {
            const result = await deps.settlePendingMatches({ db, now: new Date().toISOString() });
            return NextResponse.json({ ok: true, ...result });
        } catch (error) {
            console.error('[Cron Settle] Settlement failed:', error);
            return NextResponse.json(
                { ok: false, error: 'Settlement failed' },
                { status: 500 },
            );
        }
    };
}
