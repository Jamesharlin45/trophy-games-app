import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { getEmailStatusSummary } from '@/lib/db/email-outbox';
import { requireAdmin } from '@/lib/admin-auth';
import {
    redactSmtpSecrets,
    smtpConfigFlags,
    smtpDiagnostics,
} from '@/lib/email-diagnostics';

export const dynamic = 'force-dynamic';

/** GET /api/admin/email-status — deployment/SMTP diagnostics, queue counts
 * and the five most recent failures. Admin auth is enforced by proxy.ts.
 * Only booleans, masked addresses and redacted strings are returned. */
export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) {
        return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    }
    try {
        const summary = await getEmailStatusSummary(db);
        return NextResponse.json({
            ...summary,
            lastErrors: summary.lastErrors.map(redactSmtpSecrets),
            lastFailures: summary.lastFailures.map((failure) => ({
                ...failure,
                error: redactSmtpSecrets(failure.error),
                providerResponse: redactSmtpSecrets(failure.providerResponse),
            })),
            config: smtpConfigFlags(),
            smtp: smtpDiagnostics(),
        });
    } catch (error) {
        console.error('[API] Email status failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to load email status' }, { status: 500 });
    }
}
