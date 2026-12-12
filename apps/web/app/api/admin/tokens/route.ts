import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import {
    createToken,
    deleteTokenHard,
    getAllRequests,
    getAllTokens,
    reactivateToken,
    revokeToken,
} from '@/lib/db/tokens';
import type { TokenType } from '@/lib/db/tokens';
import {
    enqueueTokenEmail,
    getEmailStatusesForTokens,
    isValidEmail,
    maskEmail,
    normalizeEmail,
    recordEmailFailure,
    sendDueEmails,
} from '@/lib/db/email-outbox';
import { redactSmtpSecrets } from '@/lib/email-diagnostics';
import { isValidDeviceId } from '@/lib/device-id';
import { recordAudit } from '@/lib/db/audit';
import { clientIp } from '@/lib/admin-auth';
import { hashValue } from '@/lib/public-api';
import { requireAdmin } from '@/lib/admin-auth';
import { expiryForPlan, defaultPlanForTier, getPlan, isPlanId, planMatchesTier } from '@/lib/plans';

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
        const tokens = await getAllTokens(db);
        const statuses = await getEmailStatusesForTokens(db, tokens.map((t) => t.token));

        // Prefill addresses from the originating purchase or manual request.
        const { data: purchaseRows } = await db
            .from('purchases')
            .select('device_id, tier, email')
            .not('email', 'is', null);
        const { data: requestRows } = await db
            .from('membership_requests')
            .select('issued_token, email')
            .not('issued_token', 'is', null)
            .not('email', 'is', null);
        const purchaseEmails = new Map(
            ((purchaseRows ?? []) as Array<{ device_id: string; tier: string; email: string }>).map(
                (row) => [`${row.device_id}|${row.tier}`, row.email],
            ),
        );
        const requestEmails = new Map(
            ((requestRows ?? []) as Array<{ issued_token: string; email: string }>).map((row) => [
                row.issued_token,
                row.email,
            ]),
        );

        return NextResponse.json(
            tokens.map((token) => {
                const email =
                    requestEmails.get(token.token) ??
                    purchaseEmails.get(`${token.deviceId}|${token.type}`) ??
                    undefined;
                const status = statuses.get(token.token) ?? { status: 'none' as const };
                return {
                    ...token,
                    email,
                    emailMasked: email ? maskEmail(email) : undefined,
                    emailStatus: {
                        ...status,
                        ...(status.lastError
                            ? { lastError: redactSmtpSecrets(status.lastError) }
                            : {}),
                        ...(status.providerResponse
                            ? { providerResponse: redactSmtpSecrets(status.providerResponse) }
                            : {}),
                    },
                };
            }),
        );
    } catch (error) {
        console.error('[API] Get tokens failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to load tokens' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    try {
        const { deviceId, username, type, matchId, expiresAt, email, requestId, planId } =
            (await request.json()) as {
                deviceId?: string;
                username?: string;
                type?: TokenType;
                matchId?: string;
                expiresAt?: string;
                email?: string;
                requestId?: string;
                /** Fixed plan; when omitted the request's plan is used. */
                planId?: string | null;
            };

        if (!deviceId || !type) {
            return NextResponse.json({ error: 'deviceId and type required' }, { status: 400 });
        }
        if (!isValidDeviceId(deviceId)) {
            return NextResponse.json({ error: 'Invalid device id' }, { status: 400 });
        }

        // A token created for a manual request always mails the address stored
        // on that request. The admin may type one only when the request has
        // none, and it is still validated/normalised before queueing.
        let toEmail = typeof email === 'string' ? normalizeEmail(email) : '';
        let requestPlanId: string | null = null;
        if (requestId) {
            const req = (await getAllRequests(db)).find((item) => item._id === requestId);
            const storedEmail = normalizeEmail(req?.email ?? '');
            if (storedEmail) toEmail = storedEmail;
            requestPlanId = req?.planId ?? null;
        }
        if (toEmail && !isValidEmail(toEmail)) {
            return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
        }

        const requestedPlan =
            (typeof planId === 'string' && planId) ||
            requestPlanId ||
            defaultPlanForTier(type);
        if (requestedPlan && !isPlanId(requestedPlan)) {
            return NextResponse.json({ error: 'Unknown plan' }, { status: 400 });
        }
        if (requestedPlan && !planMatchesTier(requestedPlan, type)) {
            return NextResponse.json(
                { error: 'Plan does not match the selected access type' },
                { status: 400 },
            );
        }
        const plan = requestedPlan ? getPlan(requestedPlan) : null;
        const effectiveExpiresAt = expiresAt ?? (plan ? expiryForPlan(plan.id) : undefined);

        const token = generateToken(type);
        await createToken(db, {
            token,
            deviceId,
            username,
            type,
            matchId,
            expiresAt: effectiveExpiresAt,
            planId: plan?.id ?? null,
            grantedBy: 'admin',
        });
        await recordAudit(db, {
            action: 'token.created',
            targetType: 'access_token',
            metadata: {
                tier: type,
                planId: plan?.id ?? null,
                deviceHash: await hashValue(deviceId),
                ipHash: await hashValue(clientIp(request)),
            },
        });

        let queued: Awaited<ReturnType<typeof enqueueTokenEmail>> | null = null;
        let emailStatus: 'sent' | 'queued' | 'failed' | undefined;
        let emailError: string | undefined;
        if (toEmail) {
            try {
                queued = await enqueueTokenEmail(db, {
                    token,
                    toEmail,
                    tier: type,
                    planId: plan?.id ?? null,
                    expiresAt: effectiveExpiresAt,
                    requestId: requestId ?? null,
                    dueNow: true,
                });
            } catch (error) {
                const reason = redactSmtpSecrets(
                    error instanceof Error ? error.message : 'Failed to queue email',
                );
                await recordEmailFailure(db, {
                    token,
                    toEmail,
                    tier: type,
                    planId: plan?.id ?? null,
                    expiresAt: effectiveExpiresAt,
                    requestId: requestId ?? null,
                    reason,
                }).catch(() => undefined);
                queued = { success: false, reason };
            }

            if (queued.success) {
                try {
                    await sendDueEmails(db, { token, limit: 5 });
                } catch (error) {
                    const reason = redactSmtpSecrets(
                        error instanceof Error ? error.message : 'Failed to send email',
                    );
                    await recordEmailFailure(db, {
                        token,
                        toEmail,
                        tier: type,
                        planId: plan?.id ?? null,
                        expiresAt: effectiveExpiresAt,
                        requestId: requestId ?? null,
                        reason,
                    }).catch(() => undefined);
                    queued = { success: false, reason };
                }
            }

            if (queued.success) {
                const statuses = await getEmailStatusesForTokens(db, [token]);
                const status = statuses.get(token)?.status;
                if (status === 'sent') {
                    emailStatus = 'sent';
                } else {
                    emailStatus = 'failed';
                    emailError = redactSmtpSecrets(statuses.get(token)?.lastError ?? 'Email was not accepted by the mail server');
                }
            } else {
                emailStatus = 'failed';
                emailError = redactSmtpSecrets(queued.reason);
            }
        }

        return NextResponse.json({
            success: true,
            token,
            planId: plan?.id ?? null,
            expiresAt: effectiveExpiresAt,
            ...(queued ? { emailQueued: emailStatus === 'sent' } : {}),
            ...(toEmail ? { email: maskEmail(toEmail) } : {}),
            ...(emailStatus ? { emailStatus } : {}),
            ...(emailError ? { emailError } : {}),
        });
    } catch (error) {
        console.error('[API] Create token failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to create token' }, { status: 500 });
    }
}

/**
 * DELETE /api/admin/tokens
 * - { token }            → "Remove access" (soft revoke, existing behaviour).
 * - { token, hard: true } → permanent delete of the token and its pending
 *   emails; a purchase-backed token revokes its purchase record instead of
 *   letting restore re-grant it.
 */
export async function DELETE(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    try {
        const { token, hard } = (await request.json()) as { token?: string; hard?: boolean };
        if (!token) return NextResponse.json({ error: 'token is required' }, { status: 400 });
        if (hard === true) {
            const result = await deleteTokenHard(db, token);
            if (result.deletedTokens === 0) {
                return NextResponse.json({ error: 'Token not found' }, { status: 404 });
            }
            await recordAudit(db, { action: 'token.deleted', targetType: 'access_token', metadata: { hard: true } });
            return NextResponse.json({ success: true, ...result });
        }
        const changed = await revokeToken(db, token);
        if (changed === 0) {
            return NextResponse.json({ error: 'Token not found or already revoked' }, { status: 404 });
        }
        await recordAudit(db, { action: 'token.revoked', targetType: 'access_token' });
        return NextResponse.json({ success: true, changed });
    } catch (error) {
        console.error('[API] Delete token failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to delete token' }, { status: 500 });
    }
}

export async function PUT(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    try {
        const { token } = (await request.json()) as { token?: string };
        if (!token) return NextResponse.json({ error: 'token is required' }, { status: 400 });
        const changed = await reactivateToken(db, token);
        if (changed === 0) {
            return NextResponse.json({ error: 'Token not found or not revoked' }, { status: 404 });
        }
        await recordAudit(db, { action: 'token.reactivated', targetType: 'access_token' });
        return NextResponse.json({ success: true, changed });
    } catch (error) {
        console.error('[API] Reactivate token failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to reactivate token' }, { status: 500 });
    }
}
