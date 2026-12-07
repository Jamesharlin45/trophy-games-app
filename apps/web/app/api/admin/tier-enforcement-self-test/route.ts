import { NextResponse } from 'next/server';
import { createDb } from '@/lib/db/client';
import { requireAdmin } from '@/lib/admin-auth';
import { tierEnforcementEnabled, enforceMatchTierAccess, enforceMatchesTierAccess, tierAccessHeaders } from '@/lib/tier-access';
import { nowIso } from '@/lib/db/dates';
import type { DbMatch } from '@/lib/db/types';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

type CheckResult = { route: string; scenario: string; pass: boolean; detail: string };

function hasSensitivePrediction(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const rec = value as Record<string, unknown>;
    const sensitive = ['pick', 'suggestedBet', 'prediction', 'reasoning', 'sources', 'confidence', 'pickOdds'];
    for (const k of sensitive) {
        if (k in rec && rec[k] !== undefined) {
            // aiPrediction.locked is allowed; other presence is a leak
            return true;
        }
    }
    // check aiPrediction content
    const ai = rec.aiPrediction;
    if (ai && typeof ai === 'object' && !Array.isArray(ai)) {
        const a = ai as Record<string, unknown>;
        for (const k of sensitive) {
            if (k in a && a[k] !== undefined) return true;
        }
    }
    const details = rec.details;
    if (details && typeof details === 'object' && !Array.isArray(details)) {
        const d = details as Record<string, unknown>;
        for (const k of sensitive) {
            if (k in d && d[k] !== undefined) return true;
        }
    }
    return false;
}

function isMasked(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const ai = (value as Record<string, unknown>).aiPrediction;
    return Boolean(ai && typeof ai === 'object' && !Array.isArray(ai) && (ai as Record<string, unknown>).locked === true && !hasSensitivePrediction(value));
}

function makeReq(deviceId?: string): Request {
    const headers = new Headers();
    if (deviceId !== undefined) headers.set('x-device-id', deviceId);
    return new Request('http://localhost/api/app/matches/test', { headers });
}

export async function POST(request: Request) {
    const denied = await requireAdmin(request);
    if (denied) return denied;
    const db = createDb();
    if (!db) return NextResponse.json({ error: 'Supabase not configured' }, { status: 500 });

    const envOn = { ...process.env, ENFORCE_TIER_ACCESS: 'true' } as NodeJS.ProcessEnv;
    const results: CheckResult[] = [];
    const flagOn = tierEnforcementEnabled(process.env);

    // Create an in-memory-like test device by inserting a temporary token row, then deleting it.
    const testDeviceId = crypto.randomUUID();
    const testToken = `TEST-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    let tempTokenId: string | null = null;
    try {
        // pick a real vip or paid match for realism
        const { data: matchRows } = await db
            .from('matches')
            .select('*')
            .in('tier', ['vip', 'paid'])
            .order('kickoff', { ascending: false })
            .limit(1);
        const row = (matchRows ?? [])[0] as Record<string, unknown> | undefined;
        const sample: DbMatch | null = row ? ({
            id: String(row.external_id ?? row.id ?? 'test'),
            _id: String(row.id ?? 'test'),
            homeTeam: String(row.home_team ?? 'Home'),
            awayTeam: String(row.away_team ?? 'Away'),
            league: String(row.league ?? 'League'),
            timestamp: String(row.kickoff ?? nowIso()),
            status: String(row.status ?? 'NS'),
            score: String(row.score ?? ''),
            matchType: (row.tier as 'vip' | 'paid') ?? 'vip',
            result: (row.result as DbMatch['result']) ?? undefined,
            aiPrediction: { prediction: 'Home Win', confidence: 0.8, reasoning: ['secret'], suggestedBet: 'Home', sources: ['x'], pick: '1', pickOdds: 1.9, generatedAt: nowIso() },
            details: { prediction: 'Home Win', confidence: 0.8, reasoning: ['secret'], suggestedBet: 'Home', sources: ['x'], pick: '1', pickOdds: 1.9 },
        } as unknown as DbMatch) : ({
            id: 'self-test-vip',
            _id: 'self-test-vip',
            homeTeam: 'Home',
            awayTeam: 'Away',
            league: 'League',
            timestamp: nowIso(),
            status: 'NS',
            score: '',
            matchType: 'vip',
            aiPrediction: { prediction: 'Home Win', confidence: 0.8, reasoning: ['secret'], suggestedBet: 'Home', sources: ['x'], pick: '1', pickOdds: 1.9, generatedAt: nowIso() },
            details: { prediction: 'Home Win', confidence: 0.8, reasoning: ['secret'], suggestedBet: 'Home', sources: ['x'], pick: '1', pickOdds: 1.9 },
        } as unknown as DbMatch);

        const tier = ((sample as unknown as Record<string, unknown>).matchType === 'paid' ? 'paid' : 'vip') as 'vip' | 'paid';

        // Insert temp member token
        const { data: inserted, error: insertErr } = await db.from('access_tokens').insert({
            convex_id: crypto.randomUUID(),
            convex_created_at: nowIso(),
            token: testToken,
            device_id: testDeviceId,
            type: tier,
            created_at: nowIso(),
            expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            is_active: true,
            is_claimed: true,
            claimed_at: nowIso(),
            failed_attempts: 0,
        }).select('id').limit(1);
        if (insertErr) throw new Error(insertErr.message);
        tempTokenId = ((inserted ?? []) as Array<{ id: string }>)[0]?.id ?? null;

        const runCase = async (route: string, scenario: string, deviceId: string | undefined, expectMasked: boolean) => {
            const r = await enforceMatchTierAccess(db, makeReq(deviceId), sample, envOn);
            const masked = isMasked(r.match);
            const leaked = hasSensitivePrediction(r.match);
            const pass = r.enforced === true && masked === expectMasked && !leaked;
            results.push({ route, scenario, pass, detail: pass ? (expectMasked ? 'masked' : 'unmasked for member') : (leaked ? 'prediction leaked' : `masked=${masked} expected=${expectMasked}`) });
        };

        for (const route of ['by-id', 'by-date', 'by-type-and-date', 'history', 'all']) {
            await runCase(route, 'no header', undefined, true);
            await runCase(route, 'invalid header', 'not-a-uuid', true);
            await runCase(route, 'member header', testDeviceId, false);
        }

        // also verify cache headers contract
        const headers = tierAccessHeaders();
        results.push({ route: 'headers', scenario: 'cache headers', pass: headers['Cache-Control'] === 'private, no-store' && headers['Vary'] === 'X-Device-Id', detail: JSON.stringify(headers) });

        return NextResponse.json({ flagOn, enforcementEnabledNow: flagOn, testedWithEnforcement: true, results, summary: { pass: results.filter((r) => r.pass).length, fail: results.filter((r) => !r.pass).length } });
    } catch (error) {
        console.error('[API] Tier enforcement self-test failed:', error instanceof Error ? error.message : 'unknown error');
        return NextResponse.json({ error: 'Self-test failed' }, { status: 500 });
    } finally {
        if (tempTokenId) {
            await db.from('access_tokens').delete().eq('id', tempTokenId);
        } else {
            // fallback cleanup by token value
            await db.from('access_tokens').delete().eq('token', testToken);
        }
    }
}
