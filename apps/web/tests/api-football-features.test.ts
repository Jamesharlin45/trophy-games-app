import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { createFakeDb } from './helpers/fake-supabase';
import {
    batchFixtureIds,
    getApiFootballBudgetSnapshot,
    resetApiFootballHubForTests,
    setApiFootballSwitch,
} from '../lib/api-football-hub';
import {
    externalEvidenceLine,
    externalPredictionSummary,
    fetchFixturePrediction,
    type ApiFixturePrediction,
} from '../lib/api-football-predictions';
import {
    getFixtureBookmakers,
    getFixtureOddsFetchedAt,
    resetOddsCacheForTests,
} from '../lib/api-football-odds';
import { parseMatchStatistics } from '../lib/db/match-stats';

const API_KEY = 'k'.repeat(32);
const NOW = new Date('2026-12-08T10:00:00.000Z');

const originalFetch = globalThis.fetch;
let calls: Array<{ url: string; init?: RequestInit }> = [];

function jsonResponse(
    body: unknown,
    options: { status?: number; remaining?: number | null } = {},
): Response {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (options.remaining !== null && options.remaining !== undefined) {
        headers.set('x-ratelimit-requests-remaining', String(options.remaining));
    }
    return new Response(JSON.stringify(body), { status: options.status ?? 200, headers });
}

function installFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): void {
    calls = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calls.push({ url, ...(init ? { init } : {}) });
        return handler(url, init);
    }) as typeof fetch;
}

const PREDICTION_PAYLOAD = {
    response: [{
        predictions: {
            advice: 'Home win',
            under_over: '-2.5',
            goals: { home: '1.5', away: '0.8' },
            percent: { home: '50%', draw: '30%', away: '20%' },
        },
    }],
};

const ODDS_PAYLOAD = {
    response: [{
        bookmakers: [{
            id: 8,
            name: 'Book',
            bets: [{
                id: 1,
                name: 'Match Winner',
                values: [
                    { value: 'Home', odd: '2.10' },
                    { value: 'Draw', odd: '3.40' },
                    { value: 'Away', odd: '4.20' },
                ],
            }],
        }],
    }],
};

beforeEach(() => {
    // Other test files install process-global module mocks; restore them so the
    // real gateway and clients are exercised here.
    mock.restore();
    process.env.API_FOOTBALL_KEY = API_KEY;
    delete process.env.API_FOOTBALL_DAILY_CAP;
    delete process.env.API_FOOTBALL_RPM;
    delete process.env.API_FOOTBALL_DISABLED;
    resetApiFootballHubForTests();
    resetOddsCacheForTests();
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    delete process.env.API_FOOTBALL_KEY;
    delete process.env.API_FOOTBALL_DAILY_CAP;
    delete process.env.API_FOOTBALL_RPM;
    delete process.env.API_FOOTBALL_DISABLED;
    resetApiFootballHubForTests();
    resetOddsCacheForTests();
});

describe('endpoint switches', () => {
    it('blocks a predictions request without calling the provider', async () => {
        const db = createFakeDb();
        await setApiFootballSwitch(db.client, 'predictions', false);
        installFetch(() => jsonResponse(PREDICTION_PAYLOAD));

        const result = await fetchFixturePrediction(12, 'analysis', { db: db.client, now: NOW });

        expect(result.ok).toBe(false);
        expect(result.error).toContain('switched off');
        expect(calls).toHaveLength(0);
        expect(db.rows('api_usage')).toHaveLength(0);
    });

    it('refuses a cached prediction once the switch is off', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse(PREDICTION_PAYLOAD, { remaining: 100 }));

        const first = await fetchFixturePrediction(13, 'analysis', { db: db.client, now: NOW });
        expect(first.ok).toBe(true);
        expect(calls).toHaveLength(1);

        await setApiFootballSwitch(db.client, 'predictions', false);
        const second = await fetchFixturePrediction(13, 'analysis', { db: db.client, now: NOW });

        expect(second.ok).toBe(false);
        expect(second.error).toContain('switched off');
        // The cached row must not be served and no new HTTP call is made.
        expect(calls).toHaveLength(1);
    });

    it('reports each switch and today\'s per-endpoint usage', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse(PREDICTION_PAYLOAD, { remaining: 100 }));

        await fetchFixturePrediction(14, 'analysis', { db: db.client, now: NOW });
        await setApiFootballSwitch(db.client, 'odds', false);

        const snapshot = await getApiFootballBudgetSnapshot(db.client, NOW);
        const predictions = snapshot.switches.find((entry) => entry.key === 'predictions');
        const odds = snapshot.switches.find((entry) => entry.key === 'odds');

        expect(predictions).toEqual({ key: 'predictions', label: 'Predictions', enabled: true, used: 1 });
        expect(odds).toEqual({ key: 'odds', label: 'Odds', enabled: false, used: 0 });
    });
});

describe('predictions through the hub', () => {
    it('parses the API prediction and serves the second read from cache', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse(PREDICTION_PAYLOAD, { remaining: 100 }));

        const first = await fetchFixturePrediction(21, 'analysis', { db: db.client, now: NOW });
        const second = await fetchFixturePrediction(21, 'analysis', { db: db.client, now: NOW });

        expect(first.ok).toBe(true);
        expect(first.prediction?.advice).toBe('Home win');
        expect(first.prediction?.expectedGoals).toEqual({ home: 1.5, away: 0.8 });
        expect(second.ok).toBe(true);
        expect(calls).toHaveLength(1);
        expect((await getApiFootballBudgetSnapshot(db.client, NOW)).used).toBe(1);
    });

    it('builds one compact evidence line for the prompts', () => {
        const prediction: ApiFixturePrediction = {
            advice: 'Home win',
            underOver: '-2.5',
            expectedGoals: { home: 1.5, away: 0.8 },
            percent: { home: 50, draw: 30, away: 20 },
        };

        const summary = externalPredictionSummary(prediction);

        expect(summary).toContain('advice Home win');
        expect(summary).toContain('home 50% / draw 30% / away 20%');
        expect(summary).toContain('under 2.5 goals');
        expect(summary).toContain('expected goals 1.5-0.8');
        expect(externalEvidenceLine(prediction)).toBe(`externalData: ${summary}`);
        expect(externalEvidenceLine(null)).toBe('');
        expect(externalPredictionSummary({})).toBe('');
    });

    it('stops at the daily cap and reports the budget stop', async () => {
        process.env.API_FOOTBALL_DAILY_CAP = '2';
        const db = createFakeDb({
            api_usage: [
                { day: '2026-12-08', feature: 'settlement', endpoint: 'fixtures', status: 'attempt', count: 1 },
                { day: '2026-12-08', feature: 'settlement', endpoint: 'fixtures', status: 'attempt', count: 1 },
            ],
        });
        installFetch(() => jsonResponse(PREDICTION_PAYLOAD, { remaining: 100 }));

        const result = await fetchFixturePrediction(22, 'analysis', { db: db.client, now: NOW });

        expect(result.ok).toBe(false);
        expect(result.budgetStopped).toBe(true);
        expect(result.error).toContain('daily cap');
        expect(calls).toHaveLength(0);
    });
});

describe('odds through the hub', () => {
    it('fetches bookmakers through the gateway and caches the fixture', async () => {
        const db = createFakeDb();
        installFetch(() => jsonResponse(ODDS_PAYLOAD, { remaining: 100 }));

        const first = await getFixtureBookmakers(31, 'analysis', { db: db.client, now: NOW });
        const second = await getFixtureBookmakers(31, 'analysis', { db: db.client, now: NOW });

        expect(first?.[0]?.name).toBe('Book');
        expect(first?.[0]?.bets[0]?.values[0]).toEqual({ value: 'Home', odd: 2.1, handicap: null });
        expect(second).toEqual(first);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toContain('/odds');
        expect(calls[0]?.url).toContain('fixture=31');
        expect(typeof getFixtureOddsFetchedAt(31)).toBe('string');
        expect((await getApiFootballBudgetSnapshot(db.client, NOW)).used).toBe(1);
    });

    it('returns no odds without calling the provider when the switch is off', async () => {
        const db = createFakeDb();
        await setApiFootballSwitch(db.client, 'odds', false);
        installFetch(() => jsonResponse(ODDS_PAYLOAD));

        const result = await getFixtureBookmakers(32, 'analysis', { db: db.client, now: NOW });

        expect(result).toBeNull();
        expect(calls).toHaveLength(0);
    });
});

describe('batch ids', () => {
    it('deduplicates, drops invalid ids and never exceeds 20 per request', () => {
        expect(batchFixtureIds([])).toEqual([]);
        expect(batchFixtureIds([3, 3, 0, -1, 2.5, 1, 21, 22])).toEqual([[3, 1, 21, 22]]);
        expect(batchFixtureIds([1, 2, 3], 100)).toEqual([[1, 2, 3]]);
        expect(batchFixtureIds([1, 2], 0)).toEqual([[1], [2]]);
    });
});

describe('stored match statistics', () => {
    it('round-trips valid pairs and ignores malformed values', () => {
        expect(parseMatchStatistics({ corners: { home: 6, away: 4 } }))
            .toEqual({ corners: { home: 6, away: 4 } });
        expect(parseMatchStatistics({
            corners: { home: 3, away: 2 },
            cards: { home: 1, away: 1 },
            yellowCards: { home: 1, away: 0 },
        })).toEqual({
            corners: { home: 3, away: 2 },
            cards: { home: 1, away: 1 },
            yellowCards: { home: 1, away: 0 },
        });
        expect(parseMatchStatistics({ corners: { home: '3', away: 2 } })).toBeNull();
        expect(parseMatchStatistics({})).toBeNull();
        expect(parseMatchStatistics(null)).toBeNull();
    });
});
