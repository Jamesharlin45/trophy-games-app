import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { createDb } from '@/lib/db/client';
import { getSuspiciousReport } from '@/lib/db/audit';

export const dynamic = 'force-dynamic';

// GET /api/admin/security/suspicious — ranked token-creation volume by device
// over the last 30 days, with legacy ids and no-purchase tokens first.
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;

    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    try {
        const devices = await getSuspiciousReport(db, 30);
        return NextResponse.json({ devices });
    } catch (error) {
        console.error('[Admin Security Suspicious] Failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to build report' }, { status: 500 });
    }
}
