import { NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { PLAN_IDS } from '@trophy-games/shared/plans';

/**
 * Shared protections for the public /api/app/* surface:
 *   - an emergency lockdown switch (PUBLIC_API_LOCKDOWN=true)
 *   - a 20 KB JSON body cap
 *   - zod request validation
 *   - fixed-window rate limits (database-backed when available, in-memory
 *     fallback for single-instance / tests)
 *   - hashing helpers so keys never contain raw device ids or emails
 */

export const MAX_BODY_BYTES = 20_000;

export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const deviceIdSchema = z
  .string()
  .trim()
  .regex(UUID_PATTERN, 'deviceId must be a UUID');

export const tokenSchema = z.string().trim().min(4).max(128);

export const emailSchema = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Invalid email address');

export const tokenTypeSchema = z.enum(['vip', 'paid']);

export const recordPurchaseSchema = z.object({
  deviceId: deviceIdSchema,
  productId: z.string().trim().min(3).max(200),
  purchaseToken: z.string().trim().min(8).max(4096),
  transactionId: z.string().trim().max(200).optional(),
  receiptData: z.string().max(10_000).optional(),
});

export const setEmailSchema = z.object({
  deviceId: deviceIdSchema,
  purchaseToken: z.string().trim().min(8).max(4096),
  email: emailSchema,
});

export const planIdSchema = z.enum(PLAN_IDS);

export const membershipRequestSchema = z.object({
  deviceId: deviceIdSchema,
  username: z.string().trim().max(80).optional(),
  type: tokenTypeSchema,
  email: emailSchema,
  /** Fixed plan. Optional for old app versions; validated again server-side. */
  planId: planIdSchema.optional(),
});

export const pushTokenSchema = z.object({
  deviceId: deviceIdSchema,
  pushToken: z.string().trim().min(8).max(500),
});

export const userRegisterSchema = z.object({
  deviceId: deviceIdSchema,
  username: z.string().trim().min(1).max(80),
});

export interface BodySuccess {
  ok: true;
  data: unknown;
}

export interface BodyFailure {
  ok: false;
  response: NextResponse;
}

export function isLockdownEnabled(): boolean {
  return process.env.PUBLIC_API_LOCKDOWN === 'true';
}

export function lockdownResponse(): NextResponse {
  return NextResponse.json(
    {
      success: false,
      error: 'Service temporarily unavailable',
      reason: 'Service temporarily unavailable',
      code: 'LOCKDOWN',
    },
    { status: 503 },
  );
}

export function rateLimitedResponse(): NextResponse {
  return NextResponse.json(
    {
      success: false,
      error: 'Rate limited: please try again later',
      reason: 'Rate limited: please try again later',
      code: 'RATE_LIMITED',
    },
    { status: 429 },
  );
}

export function invalidRequestResponse(message = 'Invalid request'): NextResponse {
  return NextResponse.json(
    { error: message, reason: message, code: 'INVALID_REQUEST' },
    { status: 400 },
  );
}

/** Read and parse a JSON body with a hard 20 KB cap. */
export async function readJsonBody(request: Request): Promise<BodySuccess | BodyFailure> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return {
      ok: false,
      // Keep the mobile contract: no new status codes, only a new code.
      response: NextResponse.json(
        { success: false, reason: 'Request body too large', code: 'BODY_TOO_LARGE' },
        { status: 400 },
      ),
    };
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, reason: 'Request body too large', code: 'BODY_TOO_LARGE' },
        { status: 400 },
      ),
    };
  }

  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, reason: 'Invalid JSON body', code: 'INVALID_JSON' },
        { status: 400 },
      ),
    };
  }
}

export function firstIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Invalid request';
}

export async function hashValue(value: string): Promise<string> {
  const salt = process.env.RATE_LIMIT_SALT ?? 'trophy-games-rate-limit';
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${salt}:${value.trim().toLowerCase()}`),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

const memoryBuckets = new Map<string, MemoryBucket>();

function consumeMemory(key: string, limit: number, windowSeconds: number, nowMs: number): boolean {
  const current = memoryBuckets.get(key);
  if (!current || current.resetAt <= nowMs) {
    memoryBuckets.set(key, { count: 1, resetAt: nowMs + windowSeconds * 1000 });
    return true;
  }
  if (current.count >= limit) return false;
  current.count += 1;
  return true;
}

/** Clear in-memory buckets (tests only). */
export function resetRateLimits(): void {
  memoryBuckets.clear();
}

/**
 * Consume one unit from a fixed window. Returns false when the caller is over
 * the limit. The SQL function is defined in supabase/security_hardening.sql;
 * when it is unavailable the per-process fallback still protects a single
 * instance (and keeps tests deterministic).
 */
export async function consumeRateLimit(
  db: SupabaseClient | null,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const nowMs = Date.now();
  if (db && typeof db.rpc === 'function') {
    try {
      const { data, error } = await db.rpc('consume_rate_limit', {
        p_key: key,
        p_limit: limit,
        p_window_seconds: windowSeconds,
      });
      if (!error && typeof data === 'boolean') return data;
    } catch {
      // Fall through to the in-memory limiter.
    }
  }
  return consumeMemory(key, limit, windowSeconds, nowMs);
}

export interface RateLimitRule {
  key: string;
  limit: number;
  windowSeconds: number;
}

/** Consume every rule; returns false as soon as one is exhausted. */
export async function consumeAll(
  db: SupabaseClient | null,
  rules: RateLimitRule[],
): Promise<boolean> {
  for (const rule of rules) {
    if (!(await consumeRateLimit(db, rule.key, rule.limit, rule.windowSeconds))) {
      return false;
    }
  }
  return true;
}
