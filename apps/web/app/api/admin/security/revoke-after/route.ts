import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { createDb } from '@/lib/db/client';
import { recordAudit, revokeAllTokensCreatedAfter } from '@/lib/db/audit';

export const dynamic = 'force-dynamic';

// POST /api/admin/security/revoke-after — emergency stop: deactivate every
// active token created strictly after the supplied ISO timestamp.
export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;

    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    let body: { cutoff?: unknown };
    try {
        body = (await request.json()) as { cutoff?: unknown };
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const cutoff = typeof body.cutoff === 'string' ? body.cutoff : '';
    const parsed = Date.parse(cutoff);
    if (!cutoff || Number.isNaN(parsed)) {
        return NextResponse.json({ error: 'cutoff must be an ISO timestamp' }, { status: 400 });
    }
    if (parsed > Date.now() + 60_000) {
        return NextResponse.json({ error: 'cutoff cannot be in the future' }, { status: 400 });
    }

    try {
        const result = await revokeAllTokensCreatedAfter(db, new Date(parsed).toISOString());
        await recordAudit(db, {
            action: 'revoke_all_after',
            targetType: 'access_token',
            metadata: { cutoff: result.cutoff, revoked: result.revoked },
        });
        return NextResponse.json({ success: true, ...result });
    } catch (error) {
        console.error('[Admin Security RevokeAfter] Failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to revoke tokens' }, { status: 500 });
    }
}
