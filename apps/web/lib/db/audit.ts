import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';

/**
 * Append-only admin audit trail and the queries behind the Security page.
 *
 * Rules:
 *   - Never store a token value, password, key or full IP address here.
 *   - A token target is recorded by its database id; an IP is recorded as a
 *     salted SHA-256 hash (creator_ip_hash / ip_hash).
 *   - Audit failures must never break the action being audited.
 */

export type AuditAction =
  | 'admin.login'
  | 'admin.login_failed'
  | 'admin.logout'
  | 'purchase.recorded'
  | 'purchase.unverified_rejected'
  | 'token.created'
  | 'token.revoked'
  | 'token.deleted'
  | 'token.reactivated'
  | 'token.extended'
  | 'token.claimed'
  | 'token.rebound'
  | 'request.approved'
  | 'request.rejected'
  | 'request.revoked'
  | 'request.deleted'
  | 'settle'
  | 'cleanup'
  | 'revoke_all_after'
  | 'goals.prediction'
  | 'goals.publish'
  | 'api-football-probe'
  | 'api-football-feature'
  | 'api-football-switch'
  | 'api-football-kill-switch-on'
  | 'api-football-kill-switch-off'
  | 'api-football-resume';

export interface AuditInput {
  action: AuditAction;
  actor?: string;
  targetType?: string;
  targetId?: string;
  metadata?: Record<string, unknown>;
  ipHash?: string;
}

function redactMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  const blocked = /token|password|secret|key|receipt|email/i;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (blocked.test(key)) continue;
    if (typeof value === 'string' && value.length > 200) {
      result[key] = `${value.slice(0, 200)}…`;
    } else {
      result[key] = value;
    }
  }
  return result;
}

export async function recordAudit(db: SupabaseClient | null, input: AuditInput): Promise<void> {
  if (!db) return;
  try {
    await db.from('admin_audit_log').insert({
      created_at: nowIso(),
      actor: input.actor ?? 'admin',
      action: input.action,
      target_type: input.targetType ?? null,
      target_id: input.targetId ?? null,
      metadata: redactMetadata(input.metadata),
      ip_hash: input.ipHash ?? null,
    });
  } catch {
    // Never let audit logging break the operation it records.
  }
}

export async function hashIp(ip: string): Promise<string> {
  const salt = process.env.AUDIT_IP_SALT ?? 'trophy-games-audit';
  const bytes = new TextEncoder().encode(`${salt}:${ip}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export interface AuditRow {
  id: string;
  created_at: string;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
  ip_hash: string | null;
}

export async function getAuditLog(
  db: SupabaseClient,
  options: { limit?: number; action?: string; since?: string } = {},
): Promise<AuditRow[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
  let query = db
    .from('admin_audit_log')
    .select('id, created_at, actor, action, target_type, target_id, metadata, ip_hash')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (options.action) query = query.eq('action', options.action);
  if (options.since) query = query.gte('created_at', options.since);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []) as AuditRow[];
}

export interface SuspiciousDevice {
  deviceId: string;
  legacy: boolean;
  tokens: number;
  purchases: number;
  requests: number;
  tokensWithoutPurchase: number;
  firstSeen: string | null;
  lastSeen: string | null;
}

interface RecentTokenRow {
  id: string;
  device_id: string;
  created_at: string;
  type: string;
}

interface RecentPurchaseRow {
  id: string;
  device_id: string;
  created_at: string;
}

interface RecentRequestRow {
  id: string;
  device_id: string;
  requested_at: string;
}

/**
 * Rank devices by token-creation volume over the last 30 days. Legacy
 * (shared) device ids and tokens with no matching purchase are surfaced as
 * the strongest intrusion signals.
 */
export async function getSuspiciousReport(
  db: SupabaseClient,
  days = 30,
): Promise<SuspiciousDevice[]> {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const [tokensResult, purchasesResult, requestsResult] = await Promise.all([
    db
      .from('access_tokens')
      .select('id, device_id, created_at, type')
      .gte('created_at', since)
      .limit(5000),
    db
      .from('purchases')
      .select('id, device_id, created_at')
      .gte('created_at', since)
      .limit(5000),
    db
      .from('membership_requests')
      .select('id, device_id, requested_at')
      .gte('created_at', since)
      .limit(5000),
  ]);
  if (tokensResult.error) throw new Error(tokensResult.error.message);
  if (purchasesResult.error) throw new Error(purchasesResult.error.message);
  if (requestsResult.error) throw new Error(requestsResult.error.message);

  const tokens = (tokensResult.data ?? []) as RecentTokenRow[];
  const purchases = (purchasesResult.data ?? []) as RecentPurchaseRow[];
  const requests = (requestsResult.data ?? []) as RecentRequestRow[];

  const purchaseDevices = new Set(purchases.map((row) => row.device_id));
  const byDevice = new Map<string, SuspiciousDevice>();
  const ensure = (deviceId: string): SuspiciousDevice => {
    const existing = byDevice.get(deviceId);
    if (existing) return existing;
    const created: SuspiciousDevice = {
      deviceId,
      legacy: deviceId.startsWith('com.khanblair.trophygames'),
      tokens: 0,
      purchases: 0,
      requests: 0,
      tokensWithoutPurchase: 0,
      firstSeen: null,
      lastSeen: null,
    };
    byDevice.set(deviceId, created);
    return created;
  };
  const touch = (entry: SuspiciousDevice, at: string): void => {
    if (!entry.firstSeen || at < entry.firstSeen) entry.firstSeen = at;
    if (!entry.lastSeen || at > entry.lastSeen) entry.lastSeen = at;
  };

  for (const row of tokens) {
    const entry = ensure(row.device_id);
    entry.tokens += 1;
    if (!purchaseDevices.has(row.device_id)) entry.tokensWithoutPurchase += 1;
    touch(entry, row.created_at);
  }
  for (const row of purchases) {
    const entry = ensure(row.device_id);
    entry.purchases += 1;
    touch(entry, row.created_at);
  }
  for (const row of requests) {
    const entry = ensure(row.device_id);
    entry.requests += 1;
    touch(entry, row.requested_at);
  }

  return Array.from(byDevice.values())
    .sort((a, b) => {
      if (a.legacy !== b.legacy) return a.legacy ? -1 : 1;
      if (a.tokensWithoutPurchase !== b.tokensWithoutPurchase) {
        return b.tokensWithoutPurchase - a.tokensWithoutPurchase;
      }
      return b.tokens - a.tokens;
    })
    .slice(0, 100);
}

export interface RevokeAfterResult {
  revoked: number;
  cutoff: string;
}

/** Deactivate every currently-active token created strictly after `cutoff`. */
export async function revokeAllTokensCreatedAfter(
  db: SupabaseClient,
  cutoffIso: string,
): Promise<RevokeAfterResult> {
  const now = nowIso();
  const { data, error } = await db
    .from('access_tokens')
    .update({ is_active: false, revoked_at: now })
    .gt('created_at', cutoffIso)
    .eq('is_active', true)
    .select('id');
  if (error) throw new Error(error.message);
  return { revoked: (data ?? []).length, cutoff: cutoffIso };
}
