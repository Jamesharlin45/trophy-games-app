import { describe, expect, it } from 'bun:test';
import { ApiFootballError } from '../lib/api-football';
import {
    loadTeamRecentResults,
    normalizeTeamFixtures,
    type RawTeamFixture,
    type TeamFixturePage,
} from '../lib/goals/recent-results';
import { MIN_API_REQUESTS_REMAINING } from '../lib/goals/constants';
import type { TeamRecentMatch } from '../lib/goals/types';
import { createFakeDb } from './helpers/fake-supabase';

interface RawFixtureWithGoals extends RawTeamFixture {
    fixture: RawTeamFixture['fixture'] & {
        goals?: { home?: number | null; away?: number | null };
    };
}

interface FixtureOptions {
    id: number;
    date: string;
    homeId: number;
    awayId: number;
    homeGoals: number;
    awayGoals: number;
    status?: string;
    leagueId?: number;
    league?: string;
    homeName?: string;
    awayName?: string;
    hasFulltime?: boolean;
    finalHome?: number;
    finalAway?: number;
}

function fixture(options: FixtureOptions): RawFixtureWithGoals {
    const fixtureBody: RawFixtureWithGoals['fixture'] = {
        id: options.id,
        date: options.date,
        status: { short: options.status ?? 'FT' },
        ...(options.hasFulltime === false
            ? {}
            : { score: { fulltime: { home: options.homeGoals, away: options.awayGoals } } }),
    };
    if (options.finalHome !== undefined || options.finalAway !== undefined) {
        fixtureBody.goals = { home: options.finalHome, away: options.finalAway };
    }
    return {
        fixture: fixtureBody,
        league: { id: options.leagueId ?? 39, name: options.league ?? 'Test League' },
        teams: {
            home: { id: options.homeId, name: options.homeName ?? `Home ${options.homeId}` },
            away: { id: options.awayId, name: options.awayName ?? `Away ${options.awayId}` },
        },
    };
}

function homeFixtures(teamId: number, count = 5): RawFixtureWithGoals[] {
    return Array.from({ length: count }, (_, index) => fixture({
        id: 1000 + index,
        date: `2026-01-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
        homeId: teamId,
        awayId: 500 + index,
        homeGoals: index % 3,
        awayGoals: (index + 1) % 2,
    }));
}

let cachedMatchCounter = 0;

function cachedMatch(overrides: Partial<TeamRecentMatch> = {}): TeamRecentMatch {
    cachedMatchCounter += 1;
    return {
        fixtureId: cachedMatchCounter,
        date: `2026-01-${String(cachedMatchCounter).padStart(2, '0')}T12:00:00.000Z`,
        leagueId: 39,
        league: 'Test League',
        opponentId: 900,
        opponent: `Cached Opponent ${cachedMatchCounter}`,
        venue: 'home',
        goalsFor: 2,
        goalsAgainst: 1,
        result: 'W',
        score: '2-1',
        ...overrides,
    };
}

function page(fixtures: RawFixtureWithGoals[], remaining: number | null = 50): TeamFixturePage {
    return { response: fixtures, remaining };
}

const NOW = '2026-12-08T00:00:00.000Z';
const REFERENCE = '2026-12-09T18:00:00.000Z';

describe('normalizeTeamFixtures', () => {
    it('filters by venue in code, ignores unfinished fixtures and sorts oldest to newest', () => {
        const fixtures: RawFixtureWithGoals[] = [
            fixture({ id: 1, date: '2026-01-01T12:00:00.000Z', homeId: 100, awayId: 200, homeGoals: 1, awayGoals: 0 }),
            // Team 100 is away here: must not enter the home sequence.
            fixture({ id: 2, date: '2026-01-05T12:00:00.000Z', homeId: 300, awayId: 100, homeGoals: 2, awayGoals: 2 }),
            fixture({ id: 3, date: '2026-01-10T12:00:00.000Z', homeId: 100, awayId: 400, homeGoals: 0, awayGoals: 3 }),
            fixture({ id: 4, date: '2026-01-20T12:00:00.000Z', homeId: 100, awayId: 700, homeGoals: 1, awayGoals: 1, status: 'NS' }),
            fixture({ id: 5, date: '2026-01-25T12:00:00.000Z', homeId: 100, awayId: 800, homeGoals: 1, awayGoals: 0, hasFulltime: false }),
        ];

        const home = normalizeTeamFixtures(fixtures, 100, 'home');
        expect(home.map((match) => match.fixtureId)).toEqual([1, 3]);
        expect(home.map((match) => match.score)).toEqual(['1-0', '0-3']);
        expect(home.map((match) => match.result)).toEqual(['W', 'L']);
        expect(home[0].opponent).toBe('Away 200');
        expect(home[1].goalsAgainst).toBe(3);

        const away = normalizeTeamFixtures(fixtures, 100, 'away');
        expect(away.map((match) => match.fixtureId)).toEqual([2]);
        expect(away[0].score).toBe('2-2');
        expect(away[0].goalsFor).toBe(2);
        expect(away[0].goalsAgainst).toBe(2);
    });

    it('uses the regular-time score and ignores extra-time goals', () => {
        const fixtures = [fixture({
            id: 10,
            date: '2026-02-01T12:00:00.000Z',
            homeId: 100,
            awayId: 200,
            homeGoals: 2,
            awayGoals: 1,
            status: 'AET',
            finalHome: 3,
            finalAway: 2,
        })];
        const matches = normalizeTeamFixtures(fixtures, 100, 'home');
        expect(matches).toHaveLength(1);
        expect(matches[0].goalsFor).toBe(2);
        expect(matches[0].goalsAgainst).toBe(1);
        expect(matches[0].score).toBe('2-1');
    });

    it('honours the optional league filter and keeps only the newest five', () => {
        const fixtures = [
            fixture({ id: 20, date: '2026-01-01T12:00:00.000Z', homeId: 100, awayId: 200, homeGoals: 1, awayGoals: 0, leagueId: 39 }),
            fixture({ id: 21, date: '2026-01-02T12:00:00.000Z', homeId: 100, awayId: 201, homeGoals: 1, awayGoals: 0, leagueId: 140 }),
            fixture({ id: 22, date: '2026-01-03T12:00:00.000Z', homeId: 100, awayId: 202, homeGoals: 1, awayGoals: 0, leagueId: 39 }),
            fixture({ id: 23, date: '2026-01-04T12:00:00.000Z', homeId: 100, awayId: 203, homeGoals: 1, awayGoals: 0, leagueId: 39 }),
            fixture({ id: 24, date: '2026-01-05T12:00:00.000Z', homeId: 100, awayId: 204, homeGoals: 1, awayGoals: 0, leagueId: 39 }),
            fixture({ id: 25, date: '2026-01-06T12:00:00.000Z', homeId: 100, awayId: 205, homeGoals: 1, awayGoals: 0, leagueId: 39 }),
        ];

        expect(normalizeTeamFixtures(fixtures, 100, 'home', 39).map((match) => match.fixtureId)).toEqual([
            20, 22, 23, 24, 25,
        ]);
        expect(normalizeTeamFixtures(fixtures, 100, 'home').map((match) => match.fixtureId)).toEqual([
            21, 22, 23, 24, 25,
        ]);
    });
});

describe('loadTeamRecentResults', () => {
    it('reuses a cached sequence without spending an API request', async () => {
        const db = createFakeDb({
            team_recent_results: [{
                id: 'cache-1',
                team_id: 100,
                venue: 'home',
                scope: 'all',
                fixtures: Array.from({ length: 5 }, () => cachedMatch()),
                complete: true,
                fetched_at: '2026-12-07T00:00:00.000Z',
                expires_at: '2026-12-09T00:00:00.000Z',
            }],
        });
        let fetches = 0;

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async () => {
                    fetches += 1;
                    return page(homeFixtures(100));
                },
                remaining: () => 50,
                now: () => NOW,
            },
        );

        expect(result.source).toBe('cache');
        expect(result.apiRequests).toBe(0);
        expect(result.found).toBe(5);
        expect(result.complete).toBe(true);
        expect(fetches).toBe(0);
    });

    it('requests last=15 first, filters the response and caches the sequence for 24 hours', async () => {
        const db = createFakeDb();
        const queries: string[] = [];
        const fixtures = homeFixtures(100);

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async (query) => {
                    queries.push(query);
                    return page(fixtures);
                },
                remaining: () => 50,
                now: () => NOW,
            },
        );

        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain('team=100');
        expect(queries[0]).toContain('last=15');
        expect(queries[0]).toContain('status=FT-AET-PEN');
        expect(result.source).toBe('api');
        expect(result.apiRequests).toBe(1);
        expect(result.found).toBe(5);
        expect(result.complete).toBe(true);

        const cache = db.rows('team_recent_results');
        expect(cache).toHaveLength(1);
        expect(cache[0].team_id).toBe(100);
        expect(cache[0].venue).toBe('home');
        expect(cache[0].scope).toBe('all');
        expect(cache[0].complete).toBe(true);
        expect(cache[0].fixtures).toHaveLength(5);
        expect(cache[0].expires_at).toBe('2026-12-09T00:00:00.000Z');
    });

    it('makes one attempt and reports completeness when fewer than five qualify', async () => {
        const db = createFakeDb();
        const queries: string[] = [];
        const onlyTwo = homeFixtures(100, 2);

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async (query) => {
                    queries.push(query);
                    return page(onlyTwo);
                },
                remaining: () => 50,
                now: () => NOW,
            },
        );

        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain('last=15');
        expect(queries.some((query) => query.includes('last=30'))).toBe(false);
        expect(result.found).toBe(2);
        expect(result.complete).toBe(false);
        expect(result.requested).toBe(5);
        expect(result.source).toBe('api');
        expect(result.apiRequests).toBe(1);
    });

    it('stops before the API budget guard is crossed', async () => {
        const db = createFakeDb();
        let fetches = 0;

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async () => {
                    fetches += 1;
                    return page(homeFixtures(100));
                },
                remaining: () => MIN_API_REQUESTS_REMAINING - 1,
                now: () => NOW,
            },
        );

        expect(fetches).toBe(0);
        expect(result.apiRequests).toBe(0);
        expect(result.source).toBe('none');
        expect(result.budgetStopped).toContain(String(MIN_API_REQUESTS_REMAINING));
        expect(db.rows('team_recent_results')).toHaveLength(0);
    });

    it('stops after one refusal and records that the next run must use a season query', async () => {
        const db = createFakeDb({
            api_capabilities: [{ id: 'latest', last_parameter: true }],
        });
        const queries: string[] = [];

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async (query) => {
                    queries.push(query);
                    throw new ApiFootballError(
                        'Your plan does not allow the last parameter',
                        'PLAN_LIMIT',
                    );
                },
                remaining: () => 50,
                now: () => NOW,
            },
        );

        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain('last=15');
        expect(queries.some((query) => query.includes('season='))).toBe(false);
        expect(queries.some((query) => query.includes('last=30'))).toBe(false);
        expect(result.planFallback).toBeDefined();
        expect(result.planFallback).toContain('last');
        expect(result.refused).toBe(true);
        expect(result.apiRequests).toBe(1);
        expect(result.source).toBe('api');
        expect((db.rows('api_capabilities')[0] as { last_parameter?: boolean }).last_parameter).toBe(false);
    });

    it('uses a season query immediately when the probe has already blocked last', async () => {
        const db = createFakeDb();
        const queries: string[] = [];

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async (query) => {
                    queries.push(query);
                    return page(homeFixtures(100));
                },
                lastParameterAllowed: async () => false,
                remaining: () => 50,
                now: () => NOW,
            },
        );

        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain('season=');
        expect(queries[0]).not.toContain('last=');
        expect(result.apiRequests).toBe(1);
        expect(result.complete).toBe(true);
    });

    it('reports the request count including failed attempts', async () => {
        const db = createFakeDb();

        const result = await loadTeamRecentResults(
            db.client,
            { teamId: 100, venue: 'home', referenceDate: REFERENCE },
            {
                fetchPage: async () => {
                    throw new ApiFootballError('API-Football returned HTTP 500', 'API_FAILURE');
                },
                remaining: () => 50,
                now: () => NOW,
            },
        );

        expect(result.apiRequests).toBe(1);
        expect(result.source).toBe('api');
        expect(result.error).toContain('HTTP 500');
    });
});
