import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { registerPushToken } from '@/lib/db/devices';
import { clientIp } from '@/lib/admin-auth';
import {
    consumeRateLimit,
    firstIssue,
    hashValue,
    invalidRequestResponse,
    isLockdownEnabled,
    lockdownResponse,
    pushTokenSchema,
    rateLimitedResponse,
    readJsonBody,
} from '@/lib/public-api';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Port of the Convex `devices.registerPushToken` mutation the mobile app calls.
export async function POST(request: Request) {
    if (isLockdownEnabled()) return lockdownResponse();
    triggerDueEmailsIfDue();

    const db = createDb();
    if (!db) {
        return NextResponse.json({ success: false, reason: 'Supabase not configured' }, { status: 500 });
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = pushTokenSchema.safeParse(body.data);
    if (!parsed.success) return invalidRequestResponse(firstIssue(parsed.error));

    const deviceHash = await hashValue(parsed.data.deviceId);
    const ipHash = await hashValue(clientIp(request));
    if (!(await consumeRateLimit(db, `push:device:${deviceHash}`, 10, 3600))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `push:ip:${ipHash}`, 30, 3600))) {
        return rateLimitedResponse();
    }

    try {
        await registerPushToken(db, parsed.data);
        return NextResponse.json(null);
    } catch (error) {
        console.error('[API App Devices RegisterPushToken] Error:', error);
        return NextResponse.json({ error: 'Failed to register push token' }, { status: 500 });
    }
}
