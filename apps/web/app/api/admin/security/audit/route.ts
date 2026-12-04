import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { createDb } from '@/lib/db/client';
import { getAuditLog } from '@/lib/db/audit';

export const dynamic = 'force-dynamic';

// GET /api/admin/security/audit?limit=&action=&since=
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;

    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const { searchParams } = new URL(request.url);
    const limitRaw = Number(searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(limitRaw) ? limitRaw : 100;
    const action = searchParams.get('action') ?? undefined;
    const since = searchParams.get('since') ?? undefined;

    try {
        const entries = await getAuditLog(db, { limit, action, since });
        return NextResponse.json({ entries });
    } catch (error) {
        console.error('[Admin Security Audit] Failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to load audit log' }, { status: 500 });
    }
}
