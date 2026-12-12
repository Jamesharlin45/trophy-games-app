import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import { maskMatchForTier, enforceMatchTierAccess, enforceMatchesTierAccess, resetTierAccessRateLimits, tierAccessHeaders } from '../lib/tier-access';
import type { DbMatch } from '../lib/db/types';

const VIP_DEVICE = '11111111-1111-4111-8111-111111111111';
const PAID_DEVICE = '44444444-4444-4444-8444-444444444444';
const FREE_DEVICE = '55555555-5555-4555-8555-555555555555';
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

function rec(match: DbMatch | null): Record<string, unknown> {
    return match as unknown as Record<string, unknown>;
}

describe('tier access masking', () => {
    it('masks unsettled vip/paid prediction content (no pick/odds leak) for free/logged-out viewers', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({ access_tokens: [], purchases: [] });
        const match = makeMatch({ status: 'NS', score: '', result: 'pending' });
        const masked = maskMatchForTier(match);
        const r = rec(masked);
        expect(r.homeTeam).toBe('Home');
        expect(r.awayTeam).toBe('Away');
        expect(r.matchType).toBe('vip');
        expect((r.aiPrediction as Record<string, unknown>).locked).toBe(true);
        expect((r.aiPrediction as Record<string, unknown>).prediction).toBe(undefined);
        expect((r.aiPrediction as Record<string, unknown>).pick).toBe(undefined);
        expect((r.aiPrediction as Record<string, unknown>).suggestedBet).toBe(undefined);
        expect((r.aiPrediction as Record<string, unknown>).reasoning).toBe(undefined);
        expect((r.aiPrediction as Record<string, unknown>).sources).toBe(undefined);
        expect((r.aiPrediction as Record<string, unknown>).confidence).toBe(undefined);
        expect((r.aiPrediction as Record<string, unknown>).pickOdds).toBe(undefined);
        const details = r.details as Record<string, unknown>;
        expect(details.somePublic).toBe('keep');
        expect(details.prediction).toBe(undefined);
        expect(details.pick).toBe(undefined);
        expect(details.suggestedBet).toBe(undefined);
        expect(details.sources).toBe(undefined);
        expect(details.confidence).toBe(undefined);
        expect(details.pickOdds).toBe(undefined);
        expect(r.pick).toBe(undefined);
        expect(r.pickOdds).toBe(undefined);
        expect(r.suggestedBet).toBe(undefined);
        expect(r.reasoning).toBe(undefined);
        expect(r.sources).toBe(undefined);
        expect(r.confidence).toBe(undefined);
        const gated = await enforceMatchTierAccess(db.client, makeReq(undefined), match, process.env);
        expect(((rec(gated.match).aiPrediction as Record<string, unknown>).locked)).toBe(true);
        expect(gated.enforced).toBe(true);
    });

    it('settled free/VIP/Paid matches are fully visible to logged-out, free, VIP and Paid viewers', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({
            access_tokens: [
                { id: 't1', token: 'VIP-AAAA-BBBB-CCCC-DDDD', device_id: VIP_DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE },
                { id: 't2', token: 'PAID-AAAA-BBBB-CCCC-DDDD', device_id: PAID_DEVICE, type: 'paid', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE },
            ],
            purchases: [],
        });

        const settledVip = makeMatch({ id: 'v1', _id: 'v1', matchType: 'vip', status: 'FT', score: '2-1', homeScore: 2, awayScore: 1, result: 'win' });
        const settledPaid = makeMatch({ id: 'p1', _id: 'p1', matchType: 'paid', status: 'FT', score: '0-0', homeScore: 0, awayScore: 0, result: 'draw' });
        const settledFree = makeMatch({ id: 'f1', _id: 'f1', matchType: 'free', status: 'FT', score: '1-3', homeScore: 1, awayScore: 3, result: 'lose' });

        const viewers: Array<string | undefined> = [undefined, FREE_DEVICE, VIP_DEVICE, PAID_DEVICE];
        for (const viewer of viewers) {
            resetTierAccessRateLimits();
            const out = await enforceMatchesTierAccess(db.client, makeReq(viewer), [settledVip, settledPaid, settledFree], process.env);
            expect(out.enforced).toBe(true);
            for (const m of out.matches) {
                const r = rec(m);
                const ai = r.aiPrediction as Record<string, unknown>;
                expect(ai.prediction).toBe('Home Win');
                expect(ai.pick).toBe('1');
                expect(ai.suggestedBet).toBe('Home');
                expect(ai.reasoning).toEqual(['good form']);
                expect(ai.sources).toEqual(['https://x']);
                expect(ai.confidence).toBe(82);
                expect(ai.pickOdds).toBe(1.9);
                expect(ai.locked).toBe(undefined);
                const details = r.details as Record<string, unknown>;
                expect(details.pick).toBe('1');
                expect(details.reasoning).toEqual(['good form']);
            }
            expect(rec(out.matches[0]).matchType).toBe('vip');
            expect(rec(out.matches[1]).matchType).toBe('paid');
            expect(rec(out.matches[2]).matchType).toBe('free');
            expect(rec(out.matches[0]).score).toBe('2-1');
            expect(rec(out.matches[0]).result).toBe('win');
            expect(rec(out.matches[1]).result).toBe('draw');
            expect(rec(out.matches[2]).result).toBe('lose');
        }
    });

    it('pending, live and upcoming VIP/Paid matches stay locked for free viewers and payload has no pick/odds', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({ access_tokens: [], purchases: [] });
        const statuses: Array<{ status: string; result: string; label: string }> = [
            { status: 'NS', result: 'pending', label: 'upcoming' },
            { status: '1H', result: 'pending', label: 'live' },
            { status: 'HT', result: 'pending', label: 'live-ht' },
            { status: 'PST', result: 'pending', label: 'pending' },
        ];
        for (const tier of ['vip', 'paid'] as const) {
            for (const s of statuses) {
                const match = makeMatch({ id: `${tier}-${s.label}`, _id: `${tier}-${s.label}`, matchType: tier, status: s.status, result: s.result, score: '' });
                const out = await enforceMatchTierAccess(db.client, makeReq(undefined), match, process.env);
                const r = rec(out.match);
                const ai = r.aiPrediction as Record<string, unknown>;
                expect(ai.locked).toBe(true);
                expect(ai.pick).toBe(undefined);
                expect(ai.pickOdds).toBe(undefined);
                expect(ai.prediction).toBe(undefined);
                expect(ai.suggestedBet).toBe(undefined);
                expect(ai.reasoning).toBe(undefined);
                expect(ai.sources).toBe(undefined);
                expect(ai.confidence).toBe(undefined);
                const details = r.details as Record<string, unknown>;
                expect(details.pick).toBe(undefined);
                expect(details.pickOdds).toBe(undefined);
                expect(r.pick).toBe(undefined);
                expect(r.pickOdds).toBe(undefined);
            }
        }
    });

    it('void and half results are settled and fully visible to everyone', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({ access_tokens: [], purchases: [] });
        const voidMatch = makeMatch({
            id: 'void1', _id: 'void1', matchType: 'vip', status: 'FT', score: '1-1',
            result: 'pending',
            details: { somePublic: 'keep', settlement: { outcome: 'void' }, prediction: 'Home Win', pick: '1', reasoning: ['x'], suggestedBet: 'Home', sources: ['https://x'], confidence: 70, pickOdds: 1.5 },
        });
        const halfMatch = makeMatch({
            id: 'half1', _id: 'half1', matchType: 'paid', status: 'FT', score: '2-0',
            result: 'half',
            details: { somePublic: 'keep', prediction: 'Home Win', pick: '1', reasoning: ['goals'], suggestedBet: 'Home', sources: ['https://x'], confidence: 60, pickOdds: 1.8 },
        });

        const out = await enforceMatchesTierAccess(db.client, makeReq(undefined), [voidMatch, halfMatch], process.env);
        const voidRec = rec(out.matches[0]);
        const voidAi = voidRec.aiPrediction as Record<string, unknown>;
        expect(voidAi.locked).toBe(undefined);
        expect(voidAi.pick).toBe('1');
        expect(voidAi.prediction).toBe('Home Win');
        expect(voidRec.matchType).toBe('vip');

        const halfRec = rec(out.matches[1]);
        const halfAi = halfRec.aiPrediction as Record<string, unknown>;
        expect(halfAi.locked).toBe(undefined);
        expect(halfAi.pick).toBe('1');
        expect(halfAi.prediction).toBe('Home Win');
        expect(halfRec.matchType).toBe('paid');
        expect(halfRec.result).toBe('half');
    });

    it('enforces: missing header => masked for unsettled, invalid header => masked, member header => unmasked', async () => {
        resetTierAccessRateLimits();
        const db = createFakeDb({
            access_tokens: [{ id: 't1', token: 'VIP-AAAA-BBBB-CCCC-DDDD', device_id: VIP_DEVICE, type: 'vip', is_active: true, is_claimed: true, expires_at: FUTURE, revoked_at: null, created_at: FUTURE }],
            purchases: [],
        });
        const match = makeMatch();
        const noHeader = await enforceMatchTierAccess(db.client, makeReq(undefined), match, process.env);
        expect(((noHeader.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
        const badHeader = await enforceMatchTierAccess(db.client, makeReq('not-a-uuid'), match, process.env);
        expect(((badHeader.match as unknown as Record<string, unknown>).aiPrediction as Record<string, unknown>).locked).toBe(true);
        const member = await enforceMatchTierAccess(db.client, makeReq(VIP_DEVICE), match, process.env);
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

    it('revoked/expired member is masked for unsettled matches', async () => {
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
