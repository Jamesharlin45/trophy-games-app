import type { SupabaseClient } from '@supabase/supabase-js';
import { sendMail, type TransporterFactory } from '@/lib/mailer';
import { isValidDeviceId } from '@/lib/device-id';
import { getPlan, getPlanByProductId } from '@/lib/plans';
import { nowIso, toIso } from './dates';

/** Server-side helpers for the `email_outbox` table. Rows are created by the
 * purchase email endpoint and by admin approvals / resends, and sent by
 * after() at the end of those requests, with /api/cron/send-emails as the
 * retry safety net. */

/** Named delay for purchase emails. */
export const EMAIL_DELAY_MINUTES = 1;

const EMAIL_SUBJECT_PREFIX = 'Trophy Games — Your';

/** Exact plan name for the email. Unknown/legacy rows fall back to the tier
 * label so an old token can still be emailed, never a wrong plan name. */
function planLabel(input: { planId?: string | null; tier: string }): string {
    const plan = getPlan(input.planId);
    return plan ? plan.name : input.tier === 'vip' ? 'VIP' : 'Paid';
}

export type SetPurchaseEmailResult =
    | { success: false; reason: string }
    | { success: true; action: 'inserted' | 'updated' | 'already_sent' };

export type EnqueueTokenEmailResult =
    | { success: false; reason: string }
    | { success: true; action: 'inserted' | 'updated' | 'already_sent' };

export type SendDueEmailsResult = {
    /** Rows actually sent via SMTP. */
    sent: number;
    /** Rows cancelled before sending (token/purchase not sendable anymore). */
    cancelled: number;
    /** Rows attempted and failed (stored with attempts + last_error). */
    failed: number;
};

export interface EmailStatusSummary {
    pending: number;
    sent: number;
    failed: number;
    /** Most recent SMTP/configuration errors, newest first. Never credentials. */
    lastErrors: string[];
    /** Structured version of lastErrors for the admin card. */
    lastFailures: Array<{ createdAt: string | null; error: string; providerResponse: string }>;
}

export interface TokenEmailStatus {
    status: 'pending' | 'sent' | 'failed' | 'none';
    lastError?: string;
    /** Masked (never the full stored address). */
    toEmailMasked?: string;
    /** Truncated, redacted SMTP provider response line. */
    providerResponse?: string;
    messageId?: string;
}

interface OutboxRow {
    id: string;
    sent_at: string | null;
    cancelled_at: string | null;
    attempts: number;
    last_error: string | null;
    created_at?: string;
    request_id?: string | null;
    purchase_id?: string | null;
    to_email?: string;
    provider_response?: string | null;
    message_id?: string | null;
}

interface PurchaseRow {
    id: string;
    device_id: string;
    tier: string;
    expires_at: string | null;
    status: string;
    product_id: string | null;
    plan_id: string | null;
}

interface AccessTokenRow {
    is_active: boolean;
    revoked_at: string | null;
    expires_at: string | null;
}

export function isValidEmail(email: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/** The canonical recipient shape: trimmed and lower-cased. */
export function normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
}

/** a***@gmail.com — safe to display in admin toasts and tables. */
export function maskEmail(email: string): string {
    const normalized = normalizeEmail(email);
    const at = normalized.indexOf('@');
    if (at < 1) return '***';
    return `${normalized.slice(0, 1)}***${normalized.slice(at)}`;
}

function nextSendAfter(dueNow?: boolean): string {
    const nowMs = Date.now();
    return dueNow ? toIso(nowMs) : toIso(nowMs + EMAIL_DELAY_MINUTES * 60_000);
}

async function setPurchaseEmailColumn(
    db: SupabaseClient,
    purchaseToken: string,
    email: string,
): Promise<void> {
    // purchase_token is the authoritative Play identifier: the device id may
    // have been re-bound from legacy to UUID after an app update.
    const { error } = await db
        .from('purchases')
        .update({ email })
        .eq('purchase_token', purchaseToken);
    if (error) throw new Error(error.message);
}

/** One new email request per device per hour (update paths are exempt). */
async function deviceHasRecentOutboxRow(db: SupabaseClient, deviceId: string): Promise<boolean> {
    const { data: devicePurchases } = await db
        .from('purchases')
        .select('id')
        .eq('device_id', deviceId);
    const purchaseIds = ((devicePurchases ?? []) as Array<{ id: string }>).map((p) => p.id);
    if (purchaseIds.length === 0) return false;

    const since = toIso(Date.now() - 60 * 60 * 1000);
    const { data, error } = await db
        .from('email_outbox')
        .select('id')
        .in('purchase_id', purchaseIds)
        .is('cancelled_at', null)
        .gte('created_at', since)
        .limit(1);
    if (error) throw new Error(error.message);
    return ((data ?? []) as Array<{ id: string }>).length > 0;
}

function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatExpiryDate(expiresAt: string | null): string {
    if (!expiresAt) return 'unknown';
    const date = new Date(expiresAt);
    return Number.isNaN(date.getTime()) ? 'unknown' : date.toISOString().slice(0, 10);
}

function buildEmailBody(input: { token: string; plan: string; expiresAt: string | null }): {
    subject: string;
    text: string;
    html: string;
} {
    const expiresLine = `Expires: ${formatExpiryDate(input.expiresAt)}`;
    const title = `${EMAIL_SUBJECT_PREFIX} ${input.plan} Access Token`;
    const instructions =
        'How to use it: open the Trophy Games app, go to the Store (Market) screen and enter the token where the plan shows as unavailable — or verify it with the "ACTIVATE ACCESS" button. Your access starts right away; this email is a backup copy for other devices and reinstalls.';
    return {
        subject: title,
        text: [
            title,
            '',
            `Your access token: ${input.token}`,
            '',
            `Plan: ${input.plan}`,
            expiresLine,
            '',
            instructions,
            '',
            'If you did not ask for this email, ignore it.',
        ].join('\n'),
        html: [
            '<!DOCTYPE html><html><body>',
            `<p><strong>${escapeHtml(title)}</strong></p>`,
            `<p><code style="word-break: break-all;">${escapeHtml(input.token)}</code></p>`,
            `<p>${escapeHtml(`Plan: ${input.plan}`)}<br/>${escapeHtml(expiresLine)}</p>`,
            `<p>${escapeHtml(instructions)}</p>`,
            '<p>If you did not ask for this email, ignore it.</p>',
            '</body></html>',
        ].join(''),
    };
}

/**
 * Create (or reuse) ONE outbox row for a token. Used by the purchase flow and
 * by manual approvals/resends. A sent row is never duplicated; a pending or
 * previously failed row is refreshed and its retries reset.
 */
export async function enqueueTokenEmail(
    db: SupabaseClient,
    input: {
        token: string;
        toEmail: string;
        tier: string;
        /** Exact plan granted by the token (null on legacy rows). */
        planId?: string | null;
        expiresAt?: string | null;
        purchaseId?: string | null;
        requestId?: string | null;
        dueNow?: boolean;
        /** Admin "Resend": a new row is allowed even if an earlier one was sent. */
        allowResend?: boolean;
    },
): Promise<EnqueueTokenEmailResult> {
    const email = normalizeEmail(input.toEmail);
    if (!isValidEmail(email)) return { success: false, reason: 'Invalid email address' };
    if (!input.token) return { success: false, reason: 'Token is required' };

    const { data: rows, error } = await db
        .from('email_outbox')
        .select('id, sent_at, cancelled_at, attempts, request_id, purchase_id')
        .eq('token', input.token)
        .limit(20);
    if (error) throw new Error(error.message);
    const existing = (rows ?? []) as OutboxRow[];
    if (!input.allowResend && existing.some((row) => row.sent_at !== null)) {
        return { success: true, action: 'already_sent' };
    }

    const body = buildEmailBody({
        token: input.token,
        plan: planLabel({ planId: input.planId, tier: input.tier }),
        expiresAt: input.expiresAt ?? null,
    });
    const sendAfter = nextSendAfter(input.dueNow);

    const pending = existing.find((row) => row.sent_at === null && row.cancelled_at === null);
    if (pending) {
        const { error: updateError } = await db
            .from('email_outbox')
            .update({
                to_email: email,
                subject: body.subject,
                body_text: body.text,
                body_html: body.html,
                send_after: sendAfter,
                attempts: 0,
                request_id: input.requestId ?? pending.request_id ?? null,
                purchase_id: input.purchaseId ?? pending.purchase_id ?? null,
                cancelled_at: null,
                provider_response: null,
                message_id: null,
            })
            .eq('id', pending.id);
        if (updateError) throw new Error(updateError.message);
        return { success: true, action: 'updated' };
    }

    const { error: insertError } = await db.from('email_outbox').insert({
        to_email: email,
        subject: body.subject,
        body_text: body.text,
        body_html: body.html,
        token: input.token,
        purchase_id: input.purchaseId ?? null,
        request_id: input.requestId ?? null,
        send_after: sendAfter,
        attempts: 0,
        provider_response: null,
        message_id: null,
    });
    if (insertError) throw new Error(insertError.message);
    return { success: true, action: 'inserted' };
}

/**
 * Persist a queueing failure on the outbox row itself. Called when a token
 * email cannot even be enqueued, so the admin UI can show the real error.
 */
export async function recordEmailFailure(
    db: SupabaseClient,
    input: {
        token: string;
        toEmail: string;
        tier: string;
        /** Exact plan granted by the token (null on legacy rows). */
        planId?: string | null;
        expiresAt?: string | null;
        requestId?: string | null;
        reason: string;
    },
): Promise<void> {
    const body = buildEmailBody({
        token: input.token,
        plan: planLabel({ planId: input.planId, tier: input.tier }),
        expiresAt: input.expiresAt ?? null,
    });
    const { data: rows, error: lookupError } = await db
        .from('email_outbox')
        .select('id')
        .eq('token', input.token)
        .is('sent_at', null)
        .limit(1);
    if (lookupError) throw new Error(lookupError.message);
    if (rows && rows.length > 0) {
        const { error } = await db
            .from('email_outbox')
            .update({ attempts: 5, last_error: input.reason })
            .eq('id', (rows[0] as { id: string }).id);
        if (error) throw new Error(error.message);
        return;
    }
    const { error } = await db.from('email_outbox').insert({
        to_email: normalizeEmail(input.toEmail),
        subject: body.subject,
        body_text: body.text,
        body_html: body.html,
        token: input.token,
        request_id: input.requestId ?? null,
        send_after: nowIso(),
        attempts: 5,
        last_error: input.reason,
    });
    if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// set-email (purchase flow)
// ---------------------------------------------------------------------------

/** api.app.purchases.setEmail — store the buyer's email on the purchase and
 * make sure ONE outbox row exists for its access token. */
export async function setPurchaseEmail(
    db: SupabaseClient,
    input: { deviceId: string; purchaseToken: string; email: string },
): Promise<SetPurchaseEmailResult> {
    const email = normalizeEmail(input.email);
    if (!isValidDeviceId(input.deviceId)) {
        return { success: false, reason: 'Invalid device id' };
    }
    if (!isValidEmail(email)) {
        return { success: false, reason: 'Invalid email address' };
    }

    // The Google Play purchase token is the authoritative identifier. Device
    // IDs include the app version, so matching on both would reject a valid
    // email after an app update or a reinstall on the same Play account.
    const { data: purchaseRows, error: purchaseError } = await db
        .from('purchases')
        .select('id, device_id, tier, expires_at, status, product_id, plan_id')
        .eq('purchase_token', input.purchaseToken)
        .limit(1);
    if (purchaseError) throw new Error(purchaseError.message);
    const purchase = (purchaseRows ?? [])[0] as PurchaseRow | undefined;
    if (!purchase) {
        return { success: false, reason: 'Purchase not found' };
    }
    if (purchase.status === 'revoked') {
        return { success: false, reason: 'Purchase access was revoked' };
    }
    if (purchase.status !== 'verified') {
        return { success: false, reason: 'Purchase is not verified' };
    }

    const deviceIds = Array.from(new Set([input.deviceId, purchase.device_id]));
    const { data: tokenRows, error: tokenError } = await db
        .from('access_tokens')
        .select('token')
        .eq('type', purchase.tier as 'vip' | 'paid')
        .eq('is_active', true)
        .in('device_id', deviceIds)
        .order('created_at', { ascending: false })
        .limit(1);
    if (tokenError) throw new Error(tokenError.message);
    const accessToken = (tokenRows ?? [])[0] as { token: string } | undefined;
    if (!accessToken) {
        return { success: false, reason: 'No active access token found for this purchase' };
    }

    const { data: outboxRows, error: outboxError } = await db
        .from('email_outbox')
        .select('id, sent_at, cancelled_at')
        .eq('token', accessToken.token)
        .limit(10);
    if (outboxError) throw new Error(outboxError.message);
    const existing = ((outboxRows ?? []) as Array<OutboxRow>)
        .slice()
        .sort((a, b) => (b.sent_at ?? '').localeCompare(a.sent_at ?? ''));
    const pending = existing.find((r) => r.sent_at === null && r.cancelled_at === null);

    // Rate limit only genuinely new emails; updating an existing pending row
    // (e.g. fixing a typo) remains allowed.
    if (!pending && await deviceHasRecentOutboxRow(db, input.deviceId)) {
        return { success: false, reason: 'Rate limited: one new email per device per hour' };
    }

    const queued = await enqueueTokenEmail(db, {
        token: accessToken.token,
        toEmail: email,
        tier: purchase.tier,
        planId: purchase.plan_id ?? getPlanByProductId(purchase.product_id)?.id ?? null,
        expiresAt: purchase.expires_at,
        purchaseId: purchase.id,
    });
    if (!queued.success) return { success: false, reason: queued.reason };

    await setPurchaseEmailColumn(db, input.purchaseToken, email);
    return { success: true, action: queued.action };
}

// ---------------------------------------------------------------------------
// sender (after() + cron)
// ---------------------------------------------------------------------------

async function fetchPurchaseAndToken(
    db: SupabaseClient,
    row: OutboxRow & { token: string; purchase_id: string | null },
): Promise<{ purchase: PurchaseRow | undefined; token: AccessTokenRow | undefined }> {
    const { data: purchaseRows } = row.purchase_id
        ? await db
            .from('purchases')
            .select('id, device_id, tier, expires_at, status')
            .eq('id', row.purchase_id)
            .limit(1)
        : { data: null };
    const { data: tokenRows } = await db
        .from('access_tokens')
        .select('is_active, revoked_at, expires_at')
        .eq('token', row.token)
        .limit(1);
    return {
        purchase: (purchaseRows ?? [])[0] as PurchaseRow | undefined,
        token: (tokenRows ?? [])[0] as AccessTokenRow | undefined,
    };
}

function isSendable(
    purchase: PurchaseRow | undefined,
    token: AccessTokenRow | undefined,
    now: Date,
): boolean {
    // Manual requests have no purchase row; only purchase-backed rows need one.
    if (purchase?.status === 'revoked') return false;
    if (!token) return false;
    if (!token.is_active) return false;
    if (token.revoked_at) return false;
    if (token.expires_at && new Date(token.expires_at) < now) return false;
    return true;
}

/** Send due outbox rows: `send_after <= now`, not sent/cancelled, attempts <
 * 5 — oldest first, at most `limit` per call (default 20). Pass `token` to
 * restrict the sweep to one approval/resend. Before sending, a row is
 * cancelled when its token is missing/revoked/inactive/expired or its purchase
 * is revoked; the reason is stored in last_error. On SMTP failure the row gets
 * an attempt + last_error. */
export async function sendDueEmails(
    db: SupabaseClient,
    options: { limit?: number; token?: string; transporterFactory?: TransporterFactory } = {},
): Promise<SendDueEmailsResult> {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 50));
    // send_after is a timestamptz column: PostgREST needs an ISO string here.
    // A Date object would be serialized with Date.toString() and rejected by
    // Postgres with `invalid input syntax for type timestamp with time zone`.
    const nowMs = Date.now();
    const nowIsoValue = toIso(nowMs);
    let query = db
        .from('email_outbox')
        .select('id, token, purchase_id, attempts, to_email, subject, body_text, body_html')
        .lte('send_after', nowIsoValue)
        .lt('attempts', 5)
        .is('sent_at', null)
        .is('cancelled_at', null)
        .order('send_after', { ascending: true })
        .limit(limit);
    if (options.token) query = query.eq('token', options.token);
    const { data: rows, error } = await query;
    if (error) throw new Error(error.message);

    const result: SendDueEmailsResult = { sent: 0, cancelled: 0, failed: 0 };
    const dueRows = (rows ?? []) as Array<
        OutboxRow & {
            token: string;
            purchase_id: string | null;
            to_email: string;
            subject: string;
            body_text: string;
            body_html: string | null;
        }
    >;
    for (const row of dueRows) {
        const { purchase, token } = await fetchPurchaseAndToken(db, row);
        if (!isSendable(purchase, token, new Date(nowMs))) {
            const cancelReason = !token
                ? 'Access token no longer exists; email cancelled'
                : purchase?.status === 'revoked'
                    ? 'Purchase access was revoked; email cancelled'
                    : !token.is_active || token.revoked_at
                        ? 'Access token was revoked; email cancelled'
                        : 'Access token expired; email cancelled';
            const { error: cancelError } = await db
                .from('email_outbox')
                .update({ cancelled_at: nowIsoValue, last_error: cancelReason })
                .eq('id', row.id);
            if (cancelError) throw new Error(cancelError.message);
            result.cancelled += 1;
            continue;
        }

        const mail = await sendMail({
            to: row.to_email,
            subject: row.subject,
            text: row.body_text,
            html: row.body_html ?? undefined,
        }, options.transporterFactory ? { transporterFactory: options.transporterFactory } : {});
        if (mail.ok) {
            // sendMail only reports ok when the provider accepted this exact
            // recipient and rejected nobody — never mark a soft failure sent.
            const { error: updateError } = await db
                .from('email_outbox')
                .update({
                    sent_at: nowIsoValue,
                    attempts: row.attempts + 1,
                    last_error: null,
                    provider_response: mail.response,
                    message_id: mail.messageId,
                })
                .eq('id', row.id);
            if (updateError) throw new Error(updateError.message);
            result.sent += 1;
        } else {
            const { error: updateError } = await db
                .from('email_outbox')
                .update({
                    attempts: row.attempts + 1,
                    last_error: mail.error,
                    provider_response: mail.response,
                })
                .eq('id', row.id);
            if (updateError) throw new Error(updateError.message);
            result.failed += 1;
        }
    }
    return result;
}

// ---------------------------------------------------------------------------
// diagnostics / admin status
// ---------------------------------------------------------------------------

/** Counts for the Email status card plus the five most recent error strings. */
export async function getEmailStatusSummary(db: SupabaseClient): Promise<EmailStatusSummary> {
    const { data: rows, error } = await db
        .from('email_outbox')
        .select('sent_at, cancelled_at, attempts, last_error, created_at, provider_response');
    if (error) throw new Error(error.message);
    const all = (rows ?? []) as OutboxRow[];
    const pending = all.filter(
        (row) => row.sent_at === null && row.cancelled_at === null && row.attempts < 5,
    ).length;
    const sent = all.filter((row) => row.sent_at !== null).length;
    const failed = all.filter(
        (row) => row.sent_at === null && row.cancelled_at === null && row.attempts >= 5,
    ).length;
    const failures = all
        .filter((row): row is OutboxRow & { last_error: string } =>
            typeof row.last_error === 'string' && row.last_error.length > 0)
        .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
        .slice(0, 5);
    return {
        pending,
        sent,
        failed,
        lastErrors: failures.map((row) => row.last_error),
        lastFailures: failures.map((row) => ({
            createdAt: row.created_at ?? null,
            error: row.last_error,
            providerResponse: row.provider_response ?? '',
        })),
    };
}

/** Latest email delivery state for each requested token. */
export async function getEmailStatusesForTokens(
    db: SupabaseClient,
    tokens: string[],
): Promise<Map<string, TokenEmailStatus>> {
    const result = new Map<string, TokenEmailStatus>();
    if (tokens.length === 0) return result;
    const { data, error } = await db
        .from('email_outbox')
        .select('token, sent_at, cancelled_at, attempts, last_error, created_at, to_email, provider_response, message_id')
        .in('token', tokens);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Array<OutboxRow & { token: string; created_at: string }>;
    rows.sort((a, b) => b.created_at.localeCompare(a.created_at));
    for (const row of rows) {
        if (result.has(row.token)) continue;
        const details = {
            ...(row.to_email ? { toEmailMasked: maskEmail(row.to_email) } : {}),
            ...(row.provider_response ? { providerResponse: row.provider_response } : {}),
            ...(row.message_id ? { messageId: row.message_id } : {}),
        };
        if (row.sent_at !== null) {
            result.set(row.token, { status: 'sent', ...details });
        } else if (row.cancelled_at !== null) {
            result.set(row.token, {
                status: 'none',
                ...details,
                ...(row.last_error ? { lastError: row.last_error } : {}),
            });
        } else if (row.attempts >= 5) {
            result.set(row.token, {
                status: 'failed',
                ...details,
                lastError: row.last_error ?? undefined,
            });
        } else {
            result.set(row.token, {
                status: 'pending',
                ...details,
                ...(row.last_error ? { lastError: row.last_error } : {}),
            });
        }
    }
    return result;
}

/** Canonical recipient last stored for a token (never re-derived from a new
 * request payload). Used by admin approval/resend so a typo in the UI cannot
 * silently change where the token is mailed. */
export async function getStoredEmailForToken(
    db: SupabaseClient,
    token: string,
): Promise<string | null> {
    const { data, error } = await db
        .from('email_outbox')
        .select('to_email, created_at')
        .eq('token', token)
        .order('created_at', { ascending: false })
        .limit(1);
    if (error) throw new Error(error.message);
    const stored = (data ?? [])[0] as { to_email?: string } | undefined;
    return stored?.to_email ? normalizeEmail(stored.to_email) : null;
}
