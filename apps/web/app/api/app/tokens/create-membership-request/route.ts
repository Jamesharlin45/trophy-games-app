import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { requestMembership } from '@/lib/db/tokens';
import { clientIp } from '@/lib/admin-auth';
import {
    consumeRateLimit,
    firstIssue,
    hashValue,
    invalidRequestResponse,
    isLockdownEnabled,
    lockdownResponse,
    membershipRequestSchema,
    rateLimitedResponse,
    readJsonBody,
} from '@/lib/public-api';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// POST /api/app/tokens/create-membership-request — alias of request-membership
// with the same JSON output.
export async function POST(request: Request) {
    if (isLockdownEnabled()) return lockdownResponse();
    triggerDueEmailsIfDue();

    const db = createDb();
    if (!db) {
        return NextResponse.json({ success: false, reason: 'Supabase not configured' }, { status: 500 });
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = membershipRequestSchema.safeParse(body.data);
    if (!parsed.success) return invalidRequestResponse(firstIssue(parsed.error));

    const deviceHash = await hashValue(parsed.data.deviceId);
    const ipHash = await hashValue(clientIp(request));
    const emailHash = await hashValue(parsed.data.email);
    if (!(await consumeRateLimit(db, `membership:device:${deviceHash}`, 5, 3600))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `membership:email:${emailHash}`, 5, 86_400))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `membership:ip:${ipHash}`, 20, 3600))) {
        return rateLimitedResponse();
    }

    try {
        return NextResponse.json(await requestMembership(db, parsed.data));
    } catch (error) {
        console.error('[API App Tokens CreateMembershipRequest] Error:', error);
        return NextResponse.json({ error: 'Failed to send request' }, { status: 500 });
    }
}
