import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import {
    deleteRequestHard,
    extendMembershipRequestToken,
    getAllRequests,
    rejectMembershipRequest,
    revokeMembershipRequest,
} from '@/lib/db/tokens';
import { getEmailStatusesForTokens, isValidEmail, maskEmail, normalizeEmail } from '@/lib/db/email-outbox';
import { approveRequest } from '@/lib/approve-request';
import { scheduleTokenEmail } from '@/lib/email-opportunistic';
import { redactSmtpSecrets } from '@/lib/email-diagnostics';
import { recordAudit } from '@/lib/db/audit';
import { requireAdmin } from '@/lib/admin-auth';
import { isPlanId, planMatchesTier } from '@/lib/plans';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

function generateToken(type: string): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const prefix = type === 'vip' ? 'VIP' : 'PAD';
    let token = prefix + '-';
    for (let i = 0; i < 4; i++) {
        for (let j = 0; j < 4; j++) {
            token += chars[Math.floor(Math.random() * chars.length)];
        }
        if (i < 3) token += '-';
    }
    return token;
}

export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json([]);
    try {
        const requests = await getAllRequests(db);
        const issuedTokens = requests
            .map((request) => request.issuedToken)
            .filter((token): token is string => Boolean(token));
        const statuses = await getEmailStatusesForTokens(db, issuedTokens);
        // End date of an approved request is the expiry of the token it issued.
        const { data: issuedTokenRows } = issuedTokens.length > 0
            ? await db.from('access_tokens').select('token, expires_at').in('token', issuedTokens)
            : { data: [] };
        const issuedExpiry = new Map(
            ((issuedTokenRows ?? []) as Array<{ token: string; expires_at: string | null }>).map(
                (row) => [row.token, row.expires_at],
            ),
        );
        return NextResponse.json(
            requests.map((request) => {
                const status = request.issuedToken ? statuses.get(request.issuedToken) : undefined;
                return {
                    ...request,
                    planEndsAt: request.issuedToken ? issuedExpiry.get(request.issuedToken) ?? null : null,
                    emailStatus: status?.status ?? 'none',
                    emailError: status?.lastError
                        ? redactSmtpSecrets(status.lastError)
                        : undefined,
                };
            }),
        );
    } catch (error) {
        console.error('[API] Get requests failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to load requests' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    try {
        const body = (await request.json()) as {
            requestId?: string;
            action?: string;
            matchId?: string;
            expiresAt?: string;
            days?: 7 | 30;
            email?: string;
            /** Explicit admin override of the plan stored on the request. */
            planId?: string | null;
        };
        const { requestId, action, matchId, expiresAt, days } = body;

        if (!requestId || !action) {
            return NextResponse.json({ error: 'requestId and action required' }, { status: 400 });
        }

        if (action === 'approve') {
            const allRequests = await getAllRequests(db);
            const req = allRequests.find((row) => row._id === requestId);
            if (!req) return NextResponse.json({ error: 'Request not found' }, { status: 404 });

            // The recipient is ALWAYS the address on this request. An admin
            // may supply one only when the request has none. Never the admin's
            // address and never the SMTP_FROM/SMTP_USER address.
            const storedEmail = normalizeEmail(req.email ?? '');
            const typedEmail = typeof body.email === 'string' ? normalizeEmail(body.email) : '';
            // Never replace a stored address with one typed into the dialog:
            // a bad address on the request must be corrected at its source.
            const recipient = storedEmail || typedEmail;
            if (!recipient) {
                return NextResponse.json(
                    { error: 'No email on this request', needsEmail: true, requestId, requestDeviceId: req.deviceId },
                    { status: 400 },
                );
            }
            if (!isValidEmail(recipient)) {
                return NextResponse.json(
                    { error: 'Invalid email address', needsEmail: true, requestId },
                    { status: 400 },
                );
            }

            const token = generateToken(req.type);
            const overridePlanId = typeof body.planId === 'string' && body.planId ? body.planId : undefined;
            if (overridePlanId && !isPlanId(overridePlanId)) {
                return NextResponse.json({ error: 'Unknown plan' }, { status: 400 });
            }
            if (overridePlanId && !planMatchesTier(overridePlanId, req.type)) {
                return NextResponse.json(
                    { error: 'Plan does not match the request access type' },
                    { status: 400 },
                );
            }
            const result = await approveRequest(db, {
                requestId,
                token,
                recipient,
                matchId,
                expiresAt,
                planId: overridePlanId ?? req.planId ?? null,
            });

            if (!result.success || !result.token) {
                return NextResponse.json({
                    success: false,
                    error: redactSmtpSecrets(result.error ?? 'Failed to approve request'),
                    requestId,
                    deviceId: req.deviceId,
                    username: req.username,
                    type: req.type,
                    planId: result.planId ?? req.planId,
                    email: maskEmail(recipient),
                    emailStatus: 'failed',
                    needsEmail: false,
                }, { status: 500 });
            }

            // after() keeps the retry alive after the response is flushed. The
            // synchronous send above already produced the honest status below.
            scheduleTokenEmail(result.token);
            await recordAudit(db, {
                action: 'request.approved',
                targetType: 'membership_request',
                targetId: requestId,
                metadata: {
                    tier: result.type ?? req.type,
                    planId: result.planId ?? null,
                    emailStatus: result.emailStatus,
                },
            });

            const masked = maskEmail(recipient);
            const emailError = result.emailError ? redactSmtpSecrets(result.emailError) : undefined;
            return NextResponse.json({
                success: true,
                token: result.token,
                requestId,
                deviceId: result.deviceId ?? req.deviceId,
                username: result.username,
                type: result.type ?? req.type,
                planId: result.planId,
                expiresAt: result.expiresAt,
                email: masked,
                emailStatus: result.emailStatus,
                ...(emailError
                    ? { emailError, message: `Approved, but the email failed: ${emailError}` }
                    : { message: 'Request approved and token email sent' }),
            });
        }

        if (action === 'reject') {
            await rejectMembershipRequest(db, { requestId });
            await recordAudit(db, {
                action: 'request.rejected',
                targetType: 'membership_request',
                targetId: requestId,
            });
            return NextResponse.json({ success: true });
        }

        if (action === 'revoke') {
            const result = await revokeMembershipRequest(db, requestId);
            if (!result.success) return NextResponse.json({ error: 'Request not found' }, { status: 404 });
            await recordAudit(db, {
                action: 'request.revoked',
                targetType: 'membership_request',
                targetId: requestId,
            });
            return NextResponse.json({ success: true });
        }

        if (action === 'extend') {
            if (days !== 7 && days !== 30) {
                return NextResponse.json({ error: 'days must be 7 or 30' }, { status: 400 });
            }
            const result = await extendMembershipRequestToken(db, requestId, days);
            if (!result.success) return NextResponse.json({ error: 'Request has no issued token' }, { status: 400 });
            return NextResponse.json({ success: true, expiresAt: result.expiresAt });
        }

        return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    } catch (error) {
        const reason = redactSmtpSecrets(error instanceof Error ? error.message : 'Failed to handle request');
        console.error('[API] Handle request failed:', reason);
        return NextResponse.json({ error: reason }, { status: 500 });
    }
}

/** Hard delete a request, its issued token and its pending outbox rows. */
export async function DELETE(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    try {
        const { requestId } = (await request.json()) as { requestId?: string };
        if (!requestId) return NextResponse.json({ error: 'requestId is required' }, { status: 400 });
        const result = await deleteRequestHard(db, requestId);
        if (result.deletedRequests === 0) {
            return NextResponse.json({ error: 'Request not found' }, { status: 404 });
        }
        await recordAudit(db, {
            action: 'request.deleted',
            targetType: 'membership_request',
            targetId: requestId,
            metadata: { deletedTokens: result.deletedTokens },
        });
        return NextResponse.json({ success: true, ...result });
    } catch (error) {
        console.error('[API] Delete request failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to delete request' }, { status: 500 });
    }
}
