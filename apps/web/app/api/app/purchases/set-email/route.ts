import { NextResponse } from 'next/server';
import { scheduleDueEmails } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { setPurchaseEmail } from '@/lib/db/email-outbox';
import { clientIp } from '@/lib/admin-auth';
import {
    consumeRateLimit,
    firstIssue,
    hashValue,
    invalidRequestResponse,
    isLockdownEnabled,
    lockdownResponse,
    rateLimitedResponse,
    readJsonBody,
    setEmailSchema,
} from '@/lib/public-api';

export const dynamic = 'force-dynamic';

// POST /api/app/purchases/set-email — the mobile app calls this right after a
// verified Google Play purchase so the buyer can receive their token by email.
//
// The schedule is always EMAIL_DELAY_MINUTES: the old `dueNow` shortcut is
// gone. Calls are rate limited per device and per recipient address, and only
// verified, non-revoked purchases can queue an email.
export async function POST(request: Request) {
    if (isLockdownEnabled()) return lockdownResponse();

    const db = createDb();
    if (!db) {
        return NextResponse.json({ success: false, reason: 'Supabase not configured' }, { status: 500 });
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = setEmailSchema.safeParse(body.data);
    if (!parsed.success) return invalidRequestResponse(firstIssue(parsed.error));

    const deviceHash = await hashValue(parsed.data.deviceId);
    const emailHash = await hashValue(parsed.data.email);
    const ipHash = await hashValue(clientIp(request));

    if (!(await consumeRateLimit(db, `email:device:${deviceHash}`, 5, 3600))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `email:address:${emailHash}`, 3, 86_400))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `email:ip:${ipHash}`, 15, 3600))) {
        return rateLimitedResponse();
    }

    try {
        const result = await setPurchaseEmail(db, parsed.data);
        // Try the send after the response is flushed. Vercel keeps after()
        // work alive; a plain detached promise used to be frozen mid-send.
        if (result.success) scheduleDueEmails();
        return NextResponse.json(result);
    } catch (error) {
        console.error('[API App Purchases SetEmail] Error:', error);
        return NextResponse.json({ success: false, reason: 'Failed to set email' }, { status: 500 });
    }
}
