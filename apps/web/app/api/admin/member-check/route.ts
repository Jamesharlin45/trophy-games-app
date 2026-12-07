import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { recordAudit } from '@/lib/db/audit';
import { nowIso, toIso } from '@/lib/db/dates';
import {
    describeTokenState,
    getDeviceTierAccess,
    isActiveClaimedToken,
    type TokenType,
} from '@/lib/db/tokens';
import { getActiveSubscription } from '@/lib/db/purchases';
import {
    getDeviceDisplayCode,
    isLegacyDeviceId,
    isUuid,
    isValidDeviceId,
} from '@/lib/device-id';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type TokenRow = {
    id: string;
    token: string;
    device_id: string;
    username: string | null;
    type: TokenType;
    created_at: string;
    expires_at: string | null;
    is_active: boolean;
    is_claimed: boolean;
    claimed_at: string | null;
    revoked_at: string | null;
};
type RequestRow = {
    id: string;
    device_id: string;
    username: string | null;
    type: TokenType;
    status: 'pending' | 'approved' | 'rejected';
    requested_at: string;
    resolved_at: string | null;
    issued_token: string | null;
    revoked_at: string | null;
    email: string | null;
};
type PurchaseRow = {
    id: string;
    device_id: string;
    tier: TokenType;
    product_id: string;
    status: string;
    expires_at: string | null;
    updated_at: string | null;
    created_at: string;
};
type UserRow = {
    id: string;
    username: string;
    device_id: string;
    is_blocked: boolean | null;
};

function last4(token: string): string {
    const t = token.trim();
    return t.length <= 4 ? t : t.slice(-4);
}

function maskToken(token: string): string {
    return `••••-${last4(token)}`;
}

function normalizeDeviceCodeInput(value: string): string {
    return value.trim().toUpperCase();
}

function deviceCodeToHexPrefix(code: string): string | null {
    const m = normalizeDeviceCodeInput(code).match(/^TG-([0-9A-F]{4})-([0-9A-F]{4})$/);
    if (!m) return null;
    return (m[1] + m[2]).toLowerCase();
}

function isEmailLike(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function reasonsFor(args: {
    token?: TokenRow;
    request?: RequestRow;
    purchase?: PurchaseRow;
    active: boolean;
    now: Date;
    legacy: boolean;
}): string[] {
    const out: string[] = [];
    const { token, request, purchase, active, now, legacy } = args;
    if (legacy) out.push('legacy device id (access denied unless LEGACY_DEVICE_ACCESS=true)');
    if (token) {
        out.push(describeTokenState(token, now));
        if (token.is_claimed && token.claimed_at) out.push(`claimed at ${token.claimed_at}`);
        if (token.expires_at) out.push(`token expiry ${token.expires_at}`);
    } else {
        out.push('no token for this device and tier');
    }
    if (request) {
        if (request.status === 'approved' && !request.revoked_at) out.push('request approved');
        if (request.status === 'pending') out.push('request pending approval');
        if (request.status === 'rejected') out.push('request rejected');
        if (request.revoked_at) out.push(`request access revoked at ${request.revoked_at}`);
    } else {
        out.push('no membership request');
    }
    if (purchase) {
        out.push(`purchase ${purchase.status}`);
        if (purchase.expires_at) out.push(`purchase expiry ${purchase.expires_at}`);
        if (purchase.status === 'revoked') out.push('purchase revoked');
    } else {
        out.push('no purchase');
    }
    if (active) out.push('access is active for this tier');
    return out;
}

async function findMatches(db: ReturnType<typeof createDb>, query: string) {
    const q = query.trim();
    if (!q || !db) return { deviceIds: [] as string[], tokenRows: [] as TokenRow[], requestRows: [] as RequestRow[], purchaseRows: [] as PurchaseRow[], userRows: [] as UserRow[] };

    const deviceIds = new Set<string>();
    const tokenRows: TokenRow[] = [];
    const requestRows: RequestRow[] = [];
    const purchaseRows: PurchaseRow[] = [];
    const userRows: UserRow[] = [];

    // Full UUID
    if (isUuid(q)) {
        deviceIds.add(q.toLowerCase());
    }

    // Device code TG-XXXX-XXXX (scan bounded rows; avoids ilike dependency)
    const hexPrefix = deviceCodeToHexPrefix(q);
    if (hexPrefix) {
        const { data: tokAll } = await db.from('access_tokens').select('*').limit(200);
        for (const row of (tokAll ?? []) as TokenRow[]) { if (row.device_id.replace(/-/g,'').toLowerCase().startsWith(hexPrefix)) { tokenRows.push(row); deviceIds.add(row.device_id); } }
        const { data: reqAll } = await db.from('membership_requests').select('*').limit(200);
        for (const row of (reqAll ?? []) as RequestRow[]) { if (row.device_id.replace(/-/g,'').toLowerCase().startsWith(hexPrefix)) { requestRows.push(row); deviceIds.add(row.device_id); } }
        const { data: purAll } = await db.from('purchases').select('*').limit(200);
        for (const row of (purAll ?? []) as PurchaseRow[]) { if (row.device_id.replace(/-/g,'').toLowerCase().startsWith(hexPrefix)) { purchaseRows.push(row); deviceIds.add(row.device_id); } }
        const { data: usrAll } = await db.from('users').select('*').limit(200);
        for (const row of (usrAll ?? []) as UserRow[]) { if (row.device_id.replace(/-/g,'').toLowerCase().startsWith(hexPrefix)) { userRows.push(row); deviceIds.add(row.device_id); } }
    }

    // Username (case-insensitive exact match)
    {
        const qLower = q.toLowerCase();
        const { data: usersAll } = await db.from('users').select('*').limit(200);
        for (const row of (usersAll ?? []) as UserRow[]) { if ((row.username ?? '').toLowerCase() === qLower) { userRows.push(row); deviceIds.add(row.device_id); } }
        const { data: toksAll } = await db.from('access_tokens').select('*').limit(200);
        for (const row of (toksAll ?? []) as TokenRow[]) { if ((row.username ?? '').toLowerCase() === qLower) { tokenRows.push(row); deviceIds.add(row.device_id); } }
        const { data: reqsAll } = await db.from('membership_requests').select('*').limit(200);
        for (const row of (reqsAll ?? []) as RequestRow[]) { if ((row.username ?? '').toLowerCase() === qLower) { requestRows.push(row); deviceIds.add(row.device_id); } }
    }

    // Email
    if (isEmailLike(q)) {
        const qLower = q.trim().toLowerCase();
        const { data: reqsAll } = await db.from('membership_requests').select('*').limit(200);
        for (const row of (reqsAll ?? []) as RequestRow[]) { if ((row.email ?? '').toLowerCase() === qLower) { requestRows.push(row); deviceIds.add(row.device_id); } }
        const { data: pursAll } = await db.from('purchases').select('*').limit(200);
        for (const row of (pursAll ?? []) as PurchaseRow[]) { const email = (row as Record<string, unknown>).email; if (typeof email === 'string' && email.toLowerCase() === qLower) { purchaseRows.push(row); deviceIds.add(row.device_id); } }
    }

    // Token last 4 chars
    const last4q = q.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (last4q.length === 4) {
        const { data } = await db.from('access_tokens').select('*').limit(200);
        for (const row of (data ?? []) as TokenRow[]) {
            if (last4(row.token).toUpperCase() === last4q) { tokenRows.push(row); deviceIds.add(row.device_id); }
        }
    }

    // Load all rows for discovered devices
    for (const deviceId of deviceIds) {
        const { data: toks } = await db.from('access_tokens').select('*').eq('device_id', deviceId).order('created_at', { ascending: false }).limit(50);
        for (const row of (toks ?? []) as TokenRow[]) if (!tokenRows.find((t) => t.id === row.id)) tokenRows.push(row);
        const { data: reqs } = await db.from('membership_requests').select('*').eq('device_id', deviceId).order('requested_at', { ascending: false }).limit(50);
        for (const row of (reqs ?? []) as RequestRow[]) if (!requestRows.find((r) => r.id === row.id)) requestRows.push(row);
        const { data: purs } = await db.from('purchases').select('*').eq('device_id', deviceId).order('created_at', { ascending: false }).limit(50);
        for (const row of (purs ?? []) as PurchaseRow[]) if (!purchaseRows.find((p) => p.id === row.id)) purchaseRows.push(row);
        const { data: users } = await db.from('users').select('*').eq('device_id', deviceId).limit(10);
        for (const row of (users ?? []) as UserRow[]) if (!userRows.find((u) => u.id === row.id)) userRows.push(row);
    }

    return { deviceIds: [...deviceIds], tokenRows, requestRows, purchaseRows, userRows };
}

export async function GET(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    const { searchParams } = new URL(request.url);
    const q = (searchParams.get('q') ?? '').trim();
    if (!q) return NextResponse.json({ results: [] });
    if (q.length > 200) return NextResponse.json({ error: 'Query too long' }, { status: 400 });

    try {
        const now = new Date();
        const found = await findMatches(db, q);
        const results = [] as Array<Record<string, unknown>>;

        for (const deviceId of found.deviceIds) {
            const deviceTokens = found.tokenRows.filter((t) => t.device_id === deviceId);
            const deviceRequests = found.requestRows.filter((r) => r.device_id === deviceId);
            const devicePurchases = found.purchaseRows.filter((p) => p.device_id === deviceId);
            const deviceUsers = found.userRows.filter((u) => u.device_id === deviceId);
            const legacy = isLegacyDeviceId(deviceId);

            for (const tier of ['vip', 'paid'] as const) {
                const access = await getDeviceTierAccess(db, { deviceId, type: tier, now });
                const tierTokens = deviceTokens.filter((t) => t.type === tier);
                const latestToken = tierTokens[0];
                const latestRequest = deviceRequests.find((r) => r.type === tier);
                const latestPurchase = devicePurchases.find((p) => p.tier === tier);
                const activePurchase = devicePurchases.find((p) => p.tier === tier && p.status === 'verified' && (!p.expires_at || new Date(p.expires_at) > now));
                const sub = tier === 'vip' || tier === 'paid' ? await getActiveSubscription(db, deviceId) : null;
                const relevantSub = sub && sub.tier === tier ? sub : null;

                results.push({
                    deviceId,
                    deviceCode: getDeviceDisplayCode(deviceId),
                    legacy,
                    username: deviceUsers[0]?.username ?? latestToken?.username ?? latestRequest?.username ?? null,
                    email: latestRequest?.email ?? null,
                    tier,
                    vipActive: tier === 'vip' ? access.active : (await getDeviceTierAccess(db, { deviceId, type: 'vip', now })).active,
                    paidActive: tier === 'paid' ? access.active : (await getDeviceTierAccess(db, { deviceId, type: 'paid', now })).active,
                    plan: relevantSub?.productId ?? latestPurchase?.product_id ?? (latestToken ? latestToken.type : null),
                    expiry: latestToken?.expires_at ?? latestPurchase?.expires_at ?? relevantSub?.expiresAt ?? null,
                    token: latestToken ? {
                        id: latestToken.id,
                        last4: last4(latestToken.token),
                        masked: maskToken(latestToken.token),
                        status: describeTokenState(latestToken, now),
                        isActive: latestToken.is_active,
                        isClaimed: latestToken.is_claimed,
                        expiresAt: latestToken.expires_at,
                        revokedAt: latestToken.revoked_at,
                    } : null,
                    purchase: latestPurchase ? {
                        id: latestPurchase.id,
                        status: latestPurchase.status,
                        productId: latestPurchase.product_id,
                        expiresAt: latestPurchase.expires_at,
                        active: Boolean(activePurchase),
                    } : null,
                    request: latestRequest ? {
                        id: latestRequest.id,
                        status: latestRequest.status,
                        revokedAt: latestRequest.revoked_at,
                        issuedTokenLast4: latestRequest.issued_token ? last4(latestRequest.issued_token) : null,
                    } : null,
                    reasons: reasonsFor({ token: latestToken, request: latestRequest, purchase: latestPurchase, active: access.active, now, legacy }),
                });
            }
        }

        // Deduplicate by device+tier
        const seen = new Set<string>();
        const deduped = results.filter((r) => {
            const k = `${String(r.deviceId)}|${String(r.tier)}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
        });

        return NextResponse.json({ results: deduped });
    } catch (error) {
        console.error('[API] Member check failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to check member' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });
    try {
        const body = (await request.json()) as {
            action?: 'claim_token' | 'rebind_token' | 'extend_token';
            tokenId?: string;
            deviceId?: string; // full UUID for rebind
            days?: number;
        };
        const { action, tokenId } = body;
        if (!action || !tokenId) return NextResponse.json({ error: 'action and tokenId are required' }, { status: 400 });

        const { data } = await db.from('access_tokens').select('*').eq('id', tokenId).limit(1);
        const token = ((data ?? []) as TokenRow[])[0];
        if (!token) return NextResponse.json({ error: 'Token not found' }, { status: 404 });

        if (action === 'claim_token') {
            if (token.is_claimed) return NextResponse.json({ error: 'Token is already claimed' }, { status: 400 });
            const { error } = await db.from('access_tokens').update({ is_claimed: true, claimed_at: nowIso() }).eq('id', tokenId);
            if (error) throw new Error(error.message);
            await recordAudit(db, { action: 'token.claimed', targetType: 'access_token', targetId: tokenId, metadata: { deviceId: token.device_id, tier: token.type, last4: last4(token.token) } });
            return NextResponse.json({ success: true });
        }

        if (action === 'rebind_token') {
            const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim().toLowerCase() : '';
            if (!isUuid(deviceId)) return NextResponse.json({ error: 'A valid device UUID is required' }, { status: 400 });
            if (isLegacyDeviceId(deviceId)) return NextResponse.json({ error: 'Cannot rebind to a legacy device id' }, { status: 400 });
            const { error } = await db.from('access_tokens').update({ device_id: deviceId }).eq('id', tokenId);
            if (error) throw new Error(error.message);
            await recordAudit(db, { action: 'token.rebound', targetType: 'access_token', targetId: tokenId, metadata: { fromDeviceId: token.device_id, toDeviceId: deviceId, tier: token.type, last4: last4(token.token) } });
            return NextResponse.json({ success: true });
        }

        if (action === 'extend_token') {
            const days = Number(body.days);
            if (![7, 30, 90].includes(days)) return NextResponse.json({ error: 'days must be 7, 30, or 90' }, { status: 400 });
            const base = token.expires_at && new Date(token.expires_at) > new Date() ? new Date(token.expires_at) : new Date();
            const expiresAt = toIso(base.getTime() + days * 24 * 60 * 60 * 1000);
            const { error } = await db.from('access_tokens').update({ expires_at: expiresAt, is_active: true }).eq('id', tokenId);
            if (error) throw new Error(error.message);
            await recordAudit(db, { action: 'token.extended', targetType: 'access_token', targetId: tokenId, metadata: { days, expiresAt, tier: token.type, last4: last4(token.token) } });
            return NextResponse.json({ success: true, expiresAt });
        }

        return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
    } catch (error) {
        console.error('[API] Member check action failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Failed to perform action' }, { status: 500 });
    }
}
