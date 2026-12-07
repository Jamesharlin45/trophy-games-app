import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import { maskMatchForTier, enforceMatchTierAccess, enforceMatchesTierAccess, resetTierAccessRateLimits, tierAccessHeaders } from '../lib/tier-access';
import type { DbMatch } from '../lib/db/types';

const DEVICE = '11111111-1111-4111-8111-111111111111';
const FUTURE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

const previous: Record<string, string | undefined> = {};
function setEnv(key: string, value: string | undefined): void {
    if (!(key in previous)) previous[key] = process.env[key];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

beforeAll(() => { setEnv('ENFORCE_TIER_ACCESS', 'true'); setEnv('LEGACY_DEVICE_ACCESS', undefined); });
afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
});

function makeMatch(overrides: Partial<Record<string, unknown>> = {}): DbMatch {
    return {
        id: 'm1', _id: 'm1', homeTeam: 'Home', awayTeam: 'Away', league: 'L1', timestamp: '2026-05-07T12:00:00Z',
        status: 'NS', score: '', matchType: 'vip',
        aiPrediction: { prediction: 'Home Win', confidence: 82, reasoning: ['good form'], suggestedBet: 'Home', sources: ['https://x'], pick: '1', pickOdds: 1.9, market: '1x2', selection: 'Home', generatedAt: FUTURE },
        details: { somePublic: 'keep', prediction: 'Home Win', confidence: 82, reasoning: ['good form'], suggestedBet: 'Home', sources: ['https://x'], pick: '1', pickOdds: 1.9 },
        ...overrides,
    } as unknown as DbMatch;
}

function makeReq(deviceId?: string): Request {
    const headers = new Headers();
    if (deviceId) headers.set('x-device-id', deviceId);
    return new Request('http://localhost/test', { headers });
}

describe('tier access masking', () => {
    it('masks vip/paid prediction content but keeps identity and result for finished matches', () => {
        const masked = maskMatchForTier(makeMatch({ status: 'FT', score: '2-1', homeScore: 2, awayScore: 1, result: 'win' }));
        const rec = masked as unknown as Record<string, unknown>;
        expect(rec.homeTeam).toBe('Home');
        expect(rec.awayTeam).toBe('Away');
        expect(rec.league).toBe('L1');
        expect(rec.matchType).toBe('vip');
        expect(rec.status).toBe('FT');
        expect(rec.score).toBe('2-1');
        expect(rec.result).toBe('win');
        expect((rec.aiPrediction as Record<string, unknown>).locked).toBe(true);
        expect((rec.aiPrediction as Record<string, unknown>).prediction).toBe(undefined);
        expect((rec.aiPrediction as Record<string, unknown>).pick).toBe(undefined);
        expect((rec.aiPrediction as Record<string, unknown>).suggestedBet).toBe(undefined);
        expect((rec.aiPrediction as Record<string, unknown>).reasoning).toBe(undefined);
        expect((rec.aiPrediction as Record<string, unknown>).sources).toBe(undefined);
        expect((rec.aiPrediction as Record<string, unknown>).confidence).toBe(undefined);
        expect((rec.aiPrediction as Record<string, unknown>).pickOdds).toBe(undefined);
        // details scrubbed
        const details = rec.details as Record<string, unknown>;
        expect(details.somePublic).toBe('keep');
        expect(details.prediction).toBe(undefined);
        expect(details.pick).toBe(undefined);
        expect(details.suggestedBet).toBe(undefined);
        expect(details.sources).toBe(undefined);
        expect(details.confidence).toBe(undefined);
        expect(details.pickOdds).toBe(undefined);
    });

    it('enforces: missing header => masked, invalid header => masked, member header => unmasked', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({
            access_tokens: [{ id: 't1', token: 'VIP-AAAA-BBBB-CCCC-DDDD', device_id: DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
            purchases: [],
        });
        const match = makeMatch();
        const noHeader = await enforceMatchTierAccess(db.client, makeReq(undefined), match, process.env);
        expect(((noHeader.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
        const badHeader = await enforceMatchTierAccess(db.client, makeReq('not-a-uuid'), match, process.env);
        expect(((badHeader.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
        const member = await enforceMatchTierAccess(db.client, makeReq(DEVICE), match, process.env);
        expect(((member.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).prediction).toBe('Home Win');
        expect(noHeader.enforced).toBe(true);
    });

    it('free matches are unaffected', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({ access_tokens: [], purchases: [] });
        const match = makeMatch({ matchType: 'free' });
        const res = await enforceMatchTierAccess(db.client, makeReq(undefined), match, process.env);
        expect(((res.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).prediction).toBe('Home Win');
    });

    it('revoked/expired member is masked', async () => {
        resetTierAccessRateLimits();
        const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const db = createFakeDb({
            access_tokens: [
                { id: 't1', token: 'VIP-REV', device_id: '22222222-2222-4222-8222-222222222222', type: 'vip', is_active: false, is_claimed: true, expires_at: FUTURE, revoked_at: FUTURE, created_at: FUTURE },
                { id: 't2', token: 'VIP-EXP', device_id: '33333333-3333-4333-8333-333333333333', type: 'vip', is_active: true, is_claimed: true, expires_at: PAST, revoked_at: null, created_at: PAST },
            ],
            purchases: [],
        });
        const revoked = await enforceMatchTierAccess(db.client, makeReq('22222222-2222-4222-8222-222222222222'), makeMatch(), process.env);
        expect(((revoked.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
        resetTierAccessRateLimits();
        const expired = await enforceMatchTierAccess(db.client, makeReq('33333333-3333-4333-8333-333333333333'), makeMatch(), process.env);
        expect(((expired.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
    });

    it('sets private no-store + Vary X-Device-Id', () => {
        const h = tierAccessHeaders();
        expect(h['Cache-Control']).toBe('private, no-store');
        expect(h['Vary']).toBe('X-Device-Id');
    });

    it('legacy device id is treated as non-member', async () => {
        resetTierAccessRateLimits();
        setEnv('LEGACY_DEVICE_ACCESS', undefined);
        const db = createFakeDb({
            access_tokens: [{ id: 't1', token: 'VIP-LEG', device_id: 'com.khanblair.trophygames_1.0.0', type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
            purchases: [],
        });
        const res = await enforceMatchTierAccess(db.client, makeReq('com.khanblair.trophygames_1.0.0'), makeMatch(), process.env);
        expect(((res.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
    });
});
