import { NextResponse } from 'next/server';
import {
    emailAddressOf,
    normalizeRecipient,
    sendMail,
    verifySmtp,
} from '@/lib/mailer';
import { isValidEmail, maskEmail } from '@/lib/db/email-outbox';
import { gmailFromMismatchWarning, maskAddress } from '@/lib/email-diagnostics';
import { requireAdmin } from '@/lib/admin-auth';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/** POST /api/admin/email-test { to } — verify the SMTP connection/login
 * first, then send one short test email through the same mailer as token
 * emails. All returned addresses are masked and provider text is redacted. */
export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    let body: { to?: unknown } = {};
    try {
        body = (await request.json()) as { to?: unknown };
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const to = normalizeRecipient(typeof body.to === 'string' ? body.to : '');
    if (!isValidEmail(to)) {
        return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    }

    const warnings = gmailFromMismatchWarning() ? [gmailFromMismatchWarning() as string] : [];

    // Verify first so a refused connection, bad login or wrong port/TLS is
    // explained before a send is attempted.
    const verification = await verifySmtp();
    if (!verification.ok) {
        return NextResponse.json(
            { success: false, error: verification.error, to: maskEmail(to), warnings },
            { status: 500 },
        );
    }

    const result = await sendMail({
        to,
        subject: 'Trophy Games test email',
        text: 'This is a test email from the Trophy Games admin dashboard. Token emails use the same SMTP settings.',
    });
    if (!result.ok) {
        return NextResponse.json({
            success: false,
            error: result.error,
            response: result.response,
            to: maskEmail(to),
            warnings,
        }, { status: 500 });
    }

    return NextResponse.json({
        success: true,
        to: maskEmail(to),
        accepted: result.accepted.map((entry) => maskAddress(emailAddressOf(entry))),
        rejected: result.rejected.map((entry) => maskAddress(emailAddressOf(entry))),
        response: result.response,
        messageId: result.messageId,
        warnings,
    });
}
