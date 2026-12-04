import { NextResponse } from 'next/server';
import { triggerDueEmailsIfDue } from '@/lib/email-opportunistic';
import { createDb } from '@/lib/db/client';
import { recordPurchase } from '@/lib/db/purchases';
import { hashIp } from '@/lib/db/audit';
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
    recordPurchaseSchema,
} from '@/lib/public-api';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// POST /api/app/purchases/record-purchase
// Verifies the Google Play subscription before creating any purchase or token.
export async function POST(request: Request) {
    if (isLockdownEnabled()) return lockdownResponse();
    triggerDueEmailsIfDue();

    const db = createDb();
    if (!db) {
        return NextResponse.json({ success: false, reason: 'Supabase not configured' }, { status: 500 });
    }

    const body = await readJsonBody(request);
    if (!body.ok) return body.response;

    const parsed = recordPurchaseSchema.safeParse(body.data);
    if (!parsed.success) return invalidRequestResponse(firstIssue(parsed.error));

    const deviceHash = await hashValue(parsed.data.deviceId);
    const ipHash = await hashIp(clientIp(request));
    if (!(await consumeRateLimit(db, `purchase:device:${deviceHash}`, 10, 3600))) {
        return rateLimitedResponse();
    }
    if (!(await consumeRateLimit(db, `purchase:ip:${ipHash}`, 30, 3600))) {
        return rateLimitedResponse();
    }

    try {
        return NextResponse.json(
            await recordPurchase(db, { ...parsed.data, creatorIpHash: ipHash }),
        );
    } catch (error) {
        console.error('[API App Purchases RecordPurchase] Error:', error);
        return NextResponse.json({ error: 'Failed to record purchase' }, { status: 500 });
    }
}
