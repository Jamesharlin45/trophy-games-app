import type { SupabaseClient } from '@supabase/supabase-js';
import { getDeviceTierAccess, type TokenType } from '@/lib/db/tokens';
import { isSettledMatch, isVoidOutcome } from '@/lib/db/matches';
import { isUuid } from '@/lib/device-id';
import type { DbMatch } from '@/lib/db/types';

export const TIER_ACCESS_HEADER = 'x-device-id';
export const TIER_ACCESS_VARY = 'X-Device-Id';

const ENFORCE_ENV = 'ENFORCE_TIER_ACCESS';

export function tierEnforcementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[ENFORCE_ENV] === 'true';
}

export function getRequestDeviceId(request: Request): string | null {
    const raw = request.headers.get(TIER_ACCESS_HEADER);
    if (!raw) return null;
    const value = raw.trim();
    if (!value || !isUuid(value)) return null;
    return value.toLowerCase();
}

export function getRequestIp(request: Request): string {
    const fwd = request.headers.get('x-forwarded-for');
    if (fwd) return fwd.split(',')[0]?.trim() || 'unknown';
    const real = request.headers.get('x-real-ip');
    if (real) return real.trim() || 'unknown';
    return 'unknown';
}

type Bucket = { count: number; resetAt: number };
const buckets = new Map<string, Bucket>();

export function resetTierAccessRateLimits(): void {
    buckets.clear();
}

function bump(key: string, limit: number, windowMs: number, now: number): boolean {
    const current = buckets.get(key);
    if (!current || current.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return true;
    }
    if (current.count >= limit) return false;
    current.count += 1;
    return true;
}

/** Best-effort in-memory rate limit for membership lookups (per device and per IP). */
export function allowMembershipLookup(deviceId: string | null, ip: string, now = Date.now()): boolean {
    const windowMs = 60_000;
    const ipOk = bump(`ip:${ip}`, 120, windowMs, now);
    const deviceOk = deviceId ? bump(`device:${deviceId}`, 60, windowMs, now) : true;
    return ipOk && deviceOk;
}

export function tierAccessHeaders(): Record<string, string> {
    return {
        'Cache-Control': 'private, no-store',
        Vary: TIER_ACCESS_VARY,
    };
}

const SENSITIVE_PREDICTION_KEYS = new Set([
    'pick',
    'suggestedBet',
    'prediction',
    'reasoning',
    'sources',
    'confidence',
    'pickOdds',
]);

function scrubObject(value: unknown): unknown {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => scrubObject(item));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_PREDICTION_KEYS.has(k)) continue;
        out[k] = scrubObject(v);
    }
    return out;
}

const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN', 'FT_PEN', 'FT_ET', 'finished', 'Finished']);

function isFinishedMatchLike(match: DbMatch): boolean {
    const status = typeof match.status === 'string' ? match.status : '';
    if (FINISHED_STATUSES.has(status)) return true;
    if (isVoidOutcome(match)) return true;
    const result = (match as Record<string, unknown>).result;
    return result === 'win' || result === 'lose' || result === 'draw' || result === 'void';
}

/** Mask a VIP/Paid match for a non-member. Keeps identity/meta; removes prediction content. */
export function maskMatchForTier(match: DbMatch): DbMatch {
    // Settled history (won/lost/draw/void/half) is visible to everyone.
    if (isSettledMatch(match)) return match;

    const rec = match as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
        if (SENSITIVE_PREDICTION_KEYS.has(k)) continue;
        out[k] = scrubObject(v);
    }

    // Always replace aiPrediction with a locked marker.
    out.aiPrediction = { locked: true };

    // Keep score/result only for finished matches.
    if (!isFinishedMatchLike(match)) {
        // keep status/timestamp as-is; do not fabricate
    } else {
        // Ensure score/result survive even if scrubber touched them (it doesn't).
        if (rec.score !== undefined) out.score = rec.score;
        if (rec.result !== undefined) out.result = rec.result;
        if (rec.homeScore !== undefined) out.homeScore = rec.homeScore;
        if (rec.awayScore !== undefined) out.awayScore = rec.awayScore;
    }

    // Scrub details explicitly (it was already scrubbed, but be explicit).
    if (out.details && typeof out.details === 'object' && !Array.isArray(out.details)) {
        out.details = scrubObject(out.details) as Record<string, unknown>;
    }

    // Also remove top-level leaked fields that may have been mirrored outside details.
    for (const key of SENSITIVE_PREDICTION_KEYS) {
        delete out[key];
    }
    // Never leak odds picked by AI inside aiPrediction; locked marker only.
    return out as unknown as DbMatch;
}

export type TierAccessDecision =
    | { enforced: false }
    | { enforced: true; allowed: boolean; deviceId: string | null };

export async function decideTierAccess(
    db: SupabaseClient,
    request: Request,
    tier: TokenType,
    env: NodeJS.ProcessEnv = process.env,
): Promise<TierAccessDecision> {
    if (!tierEnforcementEnabled(env)) return { enforced: false };

    const deviceId = getRequestDeviceId(request);
    const ip = getRequestIp(request);
    if (!allowMembershipLookup(deviceId, ip)) {
        // Rate limited: treat as no access (no reasons).
        return { enforced: true, allowed: false, deviceId };
    }
    if (!deviceId) {
        return { enforced: true, allowed: false, deviceId: null };
    }
    const access = await getDeviceTierAccess(db, { deviceId, type: tier });
    return { enforced: true, allowed: access.active, deviceId };
}

/** Apply tier enforcement to a list of matches. */
export async function enforceMatchesTierAccess(
    db: SupabaseClient,
    request: Request,
    matches: DbMatch[],
    env: NodeJS.ProcessEnv = process.env,
): Promise<{ matches: DbMatch[]; enforced: boolean }> {
    if (!tierEnforcementEnabled(env)) return { matches, enforced: false };

    // Resolve access per tier once per request.
    const decisions = new Map<TokenType, boolean>();
    const getAllowed = async (tier: TokenType): Promise<boolean> => {
        const cached = decisions.get(tier);
        if (cached !== undefined) return cached;
        const decision = await decideTierAccess(db, request, tier, env);
        const allowed = decision.enforced ? decision.allowed : true;
        decisions.set(tier, allowed);
        return allowed;
    };

    const out: DbMatch[] = [];
    for (const match of matches) {
        const tier = (match as Record<string, unknown>).matchType;
        if (tier === 'vip' || tier === 'paid') {
            const allowed = await getAllowed(tier);
            out.push(allowed ? match : maskMatchForTier(match));
        } else {
            out.push(match);
        }
    }
    return { matches: out, enforced: true };
}

/** Apply tier enforcement to a single match (or null). */
export async function enforceMatchTierAccess(
    db: SupabaseClient,
    request: Request,
    match: DbMatch | null,
    env: NodeJS.ProcessEnv = process.env,
): Promise<{ match: DbMatch | null; enforced: boolean }> {
    if (!match) return { match, enforced: tierEnforcementEnabled(env) };
    const result = await enforceMatchesTierAccess(db, request, [match], env);
    return { match: result.matches[0] ?? null, enforced: result.enforced };
}
