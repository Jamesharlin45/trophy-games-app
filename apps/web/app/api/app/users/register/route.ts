import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { registerUser } from '@/lib/db/users';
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
    userRegisterSchema,
} from '@/lib/public-api';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function POST(request: Request) {
    if (isLockdownEnabled()) return lockdownResponse();
    triggerDueEmailsIfDue();

    const db = createDb();
    if (!db) {
        return NextResponse.json({ success: false, reason: 'Supabase not configured' }, { status: 500 });
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = userRegisterSchema.safeParse(body.data);
    if (!parsed.success) return invalidRequestResponse(firstIssue(parsed.error));

    const deviceHash = await hashValue(parsed.data.deviceId);
    const ipHash = await hashValue(clientIp(request));
    if (!(await consumeRateLimit(db, `register:device:${deviceHash}`, 10, 3600))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `register:ip:${ipHash}`, 30, 3600))) {
        return rateLimitedResponse();
    }

    try {
        return NextResponse.json(
            await registerUser(db, parsed.data.username, parsed.data.deviceId),
        );
    } catch (error) {
        console.error('[API App Users Register] Error:', error);
        return NextResponse.json({ error: 'Failed to register user' }, { status: 500 });
    }
}
