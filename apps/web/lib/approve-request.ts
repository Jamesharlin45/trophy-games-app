import type { SupabaseClient } from '@supabase/supabase-js';
import type { TransporterFactory } from '@/lib/mailer';
import { nowIso } from '@/lib/db/dates';
import {
    enqueueTokenEmail,
    getEmailStatusesForTokens,
    recordEmailFailure,
    sendDueEmails,
} from '@/lib/db/email-outbox';
import { deletePendingOutboxForToken, type TokenType } from '@/lib/db/tokens';

/**
 * Atomic, honest "Approve & send token" for the admin Requests page.
 *
 * Order: insert token → re-read it → update the request (exactly one row) →
 * enqueue the email → try to send. A failure of the token insert or request
 * update removes everything created by this approval and returns the real
 * error. A failure of the email alone never rolls back the grant: the token is
 * valid, the request is approved and the admin can resend.
 */

export interface ApproveRequestInput {
    requestId: string;
    token: string;
    /** Already normalised and validated recipient (the address on the request). */
    recipient: string;
    matchId?: string;
    expiresAt?: string;
    /** Test-only transport; production uses the configured SMTP server. */
    transporterFactory?: TransporterFactory;
}

export interface ApproveRequestResult {
    success: boolean;
    /** Only set after the token row has been read back from the database. */
    token?: string;
    deviceId?: string;
    username?: string;
    type?: TokenType;
    expiresAt?: string;
    emailStatus: 'sent' | 'failed';
    emailError?: string;
    /** Real message for a fatal (non-email) failure. */
    error?: string;
}

interface RequestRow {
    id: string;
    device_id: string;
    username: string | null;
    type: TokenType;
    status: string;
    issued_token: string | null;
}

interface TokenRow {
    id: string;
    token: string;
    device_id: string;
    username: string | null;
    type: TokenType;
}

function messageOf(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

/** Remove every row this approval created before it failed. */
async function rollback(
    db: SupabaseClient,
    tokenId: string | null,
    token: string,
): Promise<void> {
    if (tokenId) {
        const { error } = await db.from('access_tokens').delete().eq('id', tokenId);
        if (error) throw new Error(`Rollback failed: ${error.message}`);
    }
    await deletePendingOutboxForToken(db, token).catch(() => 0);
}

export async function approveRequest(
    db: SupabaseClient,
    input: ApproveRequestInput,
): Promise<ApproveRequestResult> {
    const { data: requestRows, error: lookupError } = await db
        .from('membership_requests')
        .select('*')
        .eq('id', input.requestId)
        .limit(1);
    if (lookupError) throw new Error(lookupError.message);
    const request = (requestRows ?? [])[0] as RequestRow | undefined;
    if (!request) return { success: false, emailStatus: 'failed', error: 'Request not found' };
    if (request.status === 'approved' && request.issued_token) {
        return { success: false, emailStatus: 'failed', error: 'Request is already approved' };
    }

    const now = nowIso();
    const { data: inserted, error: insertError } = await db
        .from('access_tokens')
        .insert({
            convex_id: crypto.randomUUID(),
            convex_created_at: now,
            token: input.token,
            device_id: request.device_id,
            username: request.username,
            type: request.type,
            match_id: input.matchId ?? null,
            created_at: now,
            expires_at: input.expiresAt ?? null,
            is_active: true,
            is_claimed: false,
            failed_attempts: 0,
        })
        .select('id')
        .limit(1);
    if (insertError) {
        return { success: false, emailStatus: 'failed', error: insertError.message };
    }
    const insertedId = (inserted ?? [])[0] as { id: string } | undefined;

    // Never display a token that has not been read back from the database.
    const { data: readBackRows, error: readBackError } = await db
        .from('access_tokens')
        .select('*')
        .eq('token', input.token)
        .limit(2);
    if (readBackError) {
        await rollback(db, insertedId?.id ?? null, input.token).catch(() => undefined);
        return { success: false, emailStatus: 'failed', error: readBackError.message };
    }
    const readBack = (readBackRows ?? []) as TokenRow[];
    if (readBack.length !== 1 || readBack[0]?.device_id !== request.device_id
        || readBack[0]?.username !== request.username || readBack[0]?.type !== request.type) {
        await rollback(db, insertedId?.id ?? null, input.token).catch(() => undefined);
        return {
            success: false,
            emailStatus: 'failed',
            error: 'Token insert could not be verified by reading it back',
        };
    }
    const stored = readBack[0];

    const { data: updated, error: updateError } = await db
        .from('membership_requests')
        .update({
            status: 'approved',
            resolved_at: now,
            issued_token: stored.token,
            email: input.recipient,
        })
        .eq('id', input.requestId)
        .select('id');
    if (updateError || (updated ?? []).length !== 1) {
        await rollback(db, stored.id, input.token).catch(() => undefined);
        return {
            success: false,
            emailStatus: 'failed',
            error: updateError?.message ?? `Approval update changed ${(updated ?? []).length} rows (expected 1)`,
        };
    }

    // From here on the grant is final. Email problems are reported, not rolled back.
    const base: ApproveRequestResult = {
        success: true,
        token: stored.token,
        deviceId: stored.device_id,
        username: stored.username ?? undefined,
        type: stored.type,
        expiresAt: input.expiresAt,
        emailStatus: 'sent',
    };

    let queueReason: string | null = null;
    try {
        const queued = await enqueueTokenEmail(db, {
            token: stored.token,
            toEmail: input.recipient,
            tier: stored.type,
            expiresAt: input.expiresAt,
            requestId: input.requestId,
            dueNow: true,
        });
        if (!queued.success) queueReason = queued.reason;
    } catch (error) {
        queueReason = messageOf(error, 'Failed to queue email');
    }

    if (queueReason) {
        await recordEmailFailure(db, {
            token: stored.token,
            toEmail: input.recipient,
            tier: stored.type,
            expiresAt: input.expiresAt,
            requestId: input.requestId,
            reason: queueReason,
        }).catch(() => undefined);
        return { ...base, emailStatus: 'failed', emailError: queueReason };
    }

    let sendReason: string | null = null;
    try {
        await sendDueEmails(db, {
            token: stored.token,
            limit: 5,
            ...(input.transporterFactory ? { transporterFactory: input.transporterFactory } : {}),
        });
    } catch (error) {
        sendReason = messageOf(error, 'Failed to send email');
    }
    const statuses = await getEmailStatusesForTokens(db, [stored.token]).catch(() => null);
    const status = statuses?.get(stored.token);
    if (sendReason === null && status?.status !== 'sent') {
        sendReason = status?.lastError ?? 'Email was not accepted by the mail server';
    }
    if (sendReason) {
        await recordEmailFailure(db, {
            token: stored.token,
            toEmail: input.recipient,
            tier: stored.type,
            expiresAt: input.expiresAt,
            requestId: input.requestId,
            reason: sendReason,
        }).catch(() => undefined);
        return { ...base, emailStatus: 'failed', emailError: sendReason };
    }
    return base;
}
