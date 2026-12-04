import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import {
    enqueueTokenEmail,
    getEmailStatusesForTokens,
    getStoredEmailForToken,
    isValidEmail,
    maskEmail,
    normalizeEmail,
    recordEmailFailure,
    sendDueEmails,
} from '@/lib/db/email-outbox';
import { redactSmtpSecrets } from '@/lib/email-diagnostics';
import { requireAdmin } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

interface AccessTokenRow {
    type: 'vip' | 'paid';
    expires_at: string | null;
}

/** POST /api/admin/tokens/email — Send token by email / Resend.
 * The address is supplied by the admin (prefilled from the request or the
 * purchase). The token value is never logged. */
export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    let body: { token?: unknown; email?: unknown } = {};
    try {
        body = (await request.json()) as { token?: unknown; email?: unknown };
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const adminEmail = typeof body.email === 'string' ? normalizeEmail(body.email) : '';
    if (!token) return NextResponse.json({ error: 'token is required' }, { status: 400 });

    try {
        // A resend must go to the recipient already stored for this token,
        // not an address typed into the admin dialog at resend time.
        const storedEmail = await getStoredEmailForToken(db, token);
        const recipient = storedEmail || adminEmail;
        if (!recipient) {
            return NextResponse.json({ error: 'No stored email for this token' }, { status: 400 });
        }
        if (!isValidEmail(recipient)) {
            return NextResponse.json({ error: 'Invalid stored email address' }, { status: 400 });
        }

        const { data, error } = await db
            .from('access_tokens')
            .select('type, expires_at')
            .eq('token', token)
            .limit(1);
        if (error) throw new Error(error.message);
        const row = (data ?? [])[0] as AccessTokenRow | undefined;
        if (!row) return NextResponse.json({ error: 'Token not found' }, { status: 404 });

        let queued: Awaited<ReturnType<typeof enqueueTokenEmail>>;
        try {
            queued = await enqueueTokenEmail(db, {
                token,
                toEmail: recipient,
                tier: row.type,
                expiresAt: row.expires_at,
                dueNow: true,
                allowResend: true,
            });
        } catch (error) {
            const reason = redactSmtpSecrets(
                error instanceof Error ? error.message : 'Failed to queue email',
            );
            await recordEmailFailure(db, {
                token,
                toEmail: recipient,
                tier: row.type,
                expiresAt: row.expires_at,
                reason,
            }).catch(() => undefined);
            queued = { success: false, reason };
        }
        if (!queued.success) {
            return NextResponse.json({
                error: redactSmtpSecrets(queued.reason),
                emailStatus: 'failed',
                email: maskEmail(recipient),
                emailError: redactSmtpSecrets(queued.reason),
            }, { status: 500 });
        }

        try {
            await sendDueEmails(db, { token, limit: 5 });
        } catch (error) {
            const reason = redactSmtpSecrets(
                error instanceof Error ? error.message : 'Failed to send email',
            );
            await recordEmailFailure(db, {
                token,
                toEmail: recipient,
                tier: row.type,
                expiresAt: row.expires_at,
                reason,
            }).catch(() => undefined);
            return NextResponse.json({
                error: reason,
                emailStatus: 'failed',
                email: maskEmail(recipient),
                emailError: reason,
            }, { status: 500 });
        }

        const statuses = await getEmailStatusesForTokens(db, [token]);
        const status = statuses.get(token)?.status;
        if (status === 'sent') {
            return NextResponse.json({
                success: true,
                action: queued.action,
                email: maskEmail(recipient),
                emailStatus: 'sent',
            });
        }

        const reason = redactSmtpSecrets(statuses.get(token)?.lastError ?? 'Email was not accepted by the mail server');
        return NextResponse.json({
            error: reason,
            emailStatus: 'failed',
            email: maskEmail(recipient),
            emailError: reason,
        }, { status: 500 });
    } catch (error) {
        console.error('[API] Queue token email failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to queue email' }, { status: 500 });
    }
}
