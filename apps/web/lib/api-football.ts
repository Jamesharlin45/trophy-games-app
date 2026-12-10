/**
 * Public API-Football fixtures/teams helpers.
 *
 * These wrappers keep the shapes the rest of the app (and its tests) already
 * use, but every request is delegated to the central gateway in
 * `lib/api-football-hub.ts`. That module is the only place that calls the
 * API-Football host; this file only parses the gateway's responses.
 *
 * The API reports failures inside the JSON "errors" field ([] = success),
 * including on HTTP 403. The gateway checks that field before the status, so
 * callers receive an `ApiFootballError` with a key-free message.
 */

import {
    ApiFootballError,
    getApiFootballKey,
    type ApiFootballErrorCode,
} from './api-football-key';
import {
    collectApiFootballErrors,
    readApiFootballResponse as readParsedResponse,
    type ApiFootballEnvelope,
} from './api-football-parse';
import {
    API_CACHE_TTL,
    batchFixtureIds,
    getRateLimitRemaining as getHubRateLimitRemaining,
    hubGet,
    type ApiFootballFeature,
} from './api-football-hub';
import type { MatchStatistics, StatPair } from './grading';
import type { SupabaseClient } from '@supabase/supabase-js';

export { ApiFootballError, getApiFootballKey } from './api-football-key';
export type { ApiFootballErrorCode } from './api-football-key';
export type { ApiFootballEnvelope } from './api-football-parse';

/**
 * Thin wrappers rather than live re-exports: `mock.module` on this public
 * module must not replace the gateway/parser bindings themselves.
 */
export function getRateLimitRemaining(): number | null {
    return getHubRateLimitRemaining();
}

export function extractApiFootballErrors(errors: unknown): string[] {
    return collectApiFootballErrors(errors);
}

export function readApiFootballResponse<T>(
    res: Response,
    context: string,
): Promise<ApiFootballEnvelope<T>> {
    return readParsedResponse<T>(res, context);
}

/** Fixture trimmed to the fields the admin "pick from fixtures" UI needs,
 * plus the scores settlement uses: the 90-minute score (score.fulltime) and
 * the final score (goals), both present once the fixture has started. */
export interface ApiFootballFixture {
    id: number;
    /** Kickoff time, ISO-8601 (e.g. "2026-11-19T18:00:00+00:00"). */
    date: string;
    league: { id: number; name: string; country: string; logo: string };
    homeTeam: { id: number; name: string; logo: string };
    awayTeam: { id: number; name: string; logo: string };
    status: string;
    /** 90-minute score (score.fulltime), null until the fixture has started. */
    homeScore: number | null;
    awayScore: number | null;
    /** Half-time score (score.halftime), used by first-half markets. */
    htHomeScore: number | null;
    htAwayScore: number | null;
    /** Final score including extra time (goals), falling back to the
     * 90-minute score — same display semantics as settle.ts. */
    finalHomeScore: number | null;
    finalAwayScore: number | null;
}

/** Fixture reduced to what result settlement needs: status, the 90-minute
 * score (`score.fulltime`, used for grading), the half-time score
 * (`score.halftime`), and the final score (`goals`, which includes extra
 * time but not penalties, used for display). */
export interface ApiFootballFixtureResult {
    id: number;
    status: string;
    homeScore: number | null;
    awayScore: number | null;
    htHomeScore: number | null;
    htAwayScore: number | null;
    finalHomeScore: number | null;
    finalAwayScore: number | null;
    /** Corners/cards parsed from the fixture statistics, when present. */
    statistics: MatchStatistics | null;
}

interface RawFixture {
    fixture: {
        id: number;
        date: string;
        status: { short?: string; long?: string };
        score?: {
            fulltime?: { home?: number | null; away?: number | null };
            halftime?: { home?: number | null; away?: number | null };
        };
        goals?: { home?: number | null; away?: number | null };
    };
    league: { id: number; name: string; country?: string; logo?: string };
    teams: {
        home: { id: number; name: string; logo?: string };
        away: { id: number; name: string; logo?: string };
    };
}

interface RawFixtureResult {
    fixture: {
        id: number;
        status: { short?: string };
    };
    teams?: {
        home?: { id?: number };
        away?: { id?: number };
    };
    goals?: { home?: number | null; away?: number | null };
    score?: {
        halftime?: { home?: number | null; away?: number | null };
        fulltime?: { home?: number | null; away?: number | null };
    };
    statistics?: Array<{
        team?: { id?: number };
        statistics?: Array<{ type?: string; value?: string | number | null }>;
    }>;
}

function toFixture(f: RawFixture): ApiFootballFixture {
    const home = f.fixture?.score?.fulltime?.home;
    const away = f.fixture?.score?.fulltime?.away;
    const htHome = f.fixture?.score?.halftime?.home;
    const htAway = f.fixture?.score?.halftime?.away;
    const finalHome = f.fixture?.goals?.home;
    const finalAway = f.fixture?.goals?.away;
    return {
        id: f.fixture?.id ?? 0,
        date: f.fixture?.date ?? '',
        league: { id: f.league?.id ?? 0, name: f.league?.name ?? '', country: f.league?.country ?? '', logo: f.league?.logo ?? '' },
        homeTeam: { id: f.teams?.home?.id ?? 0, name: f.teams?.home?.name ?? '', logo: f.teams?.home?.logo ?? '' },
        awayTeam: { id: f.teams?.away?.id ?? 0, name: f.teams?.away?.name ?? '', logo: f.teams?.away?.logo ?? '' },
        status: f.fixture?.status?.short ?? f.fixture?.status?.long ?? '',
        homeScore: typeof home === 'number' ? home : null,
        awayScore: typeof away === 'number' ? away : null,
        htHomeScore: typeof htHome === 'number' ? htHome : null,
        htAwayScore: typeof htAway === 'number' ? htAway : null,
        finalHomeScore: typeof finalHome === 'number' ? finalHome : (typeof home === 'number' ? home : null),
        finalAwayScore: typeof finalAway === 'number' ? finalAway : (typeof away === 'number' ? away : null),
    };
}

/** Result of one fixtures fetch for a date: the trimmed fixtures plus the
 * API's rate-limit budget for the response (when the API sent a header). */
export interface FixturesFetchResult {
    fixtures: ApiFootballFixture[];
    rateLimitRemaining: number | null;
}

async function fetchFixturesCached(
    date: string,
    feature: ApiFootballFeature,
): Promise<FixturesFetchResult> {
    const result = await hubGet<RawFixture>({
        feature,
        endpoint: 'fixtures',
        query: { date },
        cache: { key: `fixtures:date:${date}`, ttlMs: API_CACHE_TTL.fixturesByDate },
    });
    return {
        fixtures: Array.isArray(result.body.response) ? result.body.response.map(toFixture) : [],
        rateLimitRemaining: result.remaining,
    };
}

/**
 * Fetch fixtures for a date through the gateway cache. The gateway
 * de-duplicates concurrent calls for the same date and uses the shared
 * `api_cache` row (3 hours), so a repeat call never spends the daily budget.
 */
export async function fetchFixtures(
    date: string,
    feature: ApiFootballFeature = 'published-tips',
): Promise<ApiFootballFixture[]> {
    const result = await fetchFixturesCached(date, feature);
    return result.fixtures;
}

/** Fetch fixtures for a date and report the API's rate-limit header alongside
 * them. Used by the fixture sync, which reports the remaining budget. */
export async function fetchFixturesDetailed(
    date: string,
    feature: ApiFootballFeature = 'published-tips',
): Promise<FixturesFetchResult> {
    return fetchFixturesCached(date, feature);
}

function statisticNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (typeof value === 'string') {
        const parsed = Number(value.trim().replace(/%$/, ''));
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
    return null;
}

function parseStatValue(value: unknown): number | null {
    return statisticNumber(value);
}

/**
 * Parse corners and cards from the `/fixtures?ids=` statistics array. The API
 * lists one entry per team; entries are matched to home/away by team id and
 * fall back to their order when ids are missing. Returns null when neither
 * statistic is present, so settlement leaves those markets pending.
 */
export function parseFixtureStatistics(raw: RawFixtureResult): MatchStatistics | null {
    const entries = raw.statistics;
    if (!Array.isArray(entries)) return null;
    const homeId = raw.teams?.home?.id;
    const awayId = raw.teams?.away?.id;
    const corners: StatPair = { home: 0, away: 0 };
    const cards: StatPair = { home: 0, away: 0 };
    const yellowCards: StatPair = { home: 0, away: 0 };
    let sawCorners = false;
    let sawCards = false;
    let sawYellow = false;

    entries.forEach((entry, index) => {
        const side: 'home' | 'away' | null = entry.team?.id !== undefined && entry.team.id === homeId
            ? 'home'
            : entry.team?.id !== undefined && entry.team.id === awayId
                ? 'away'
                : index === 0
                    ? 'home'
                    : index === 1
                        ? 'away'
                        : null;
        if (side === null || !Array.isArray(entry.statistics)) return;
        for (const stat of entry.statistics) {
            const type = typeof stat.type === 'string' ? stat.type.trim().toLowerCase() : '';
            const value = parseStatValue(stat.value);
            if (value === null) continue;
            if (type.includes('corner')) {
                corners[side] += value;
                sawCorners = true;
            } else if (type.includes('yellow card')) {
                yellowCards[side] += value;
                cards[side] += value;
                sawYellow = true;
                sawCards = true;
            } else if (type.includes('red card')) {
                cards[side] += value;
                sawCards = true;
            }
        }
    });

    if (!sawCorners && !sawCards) return null;
    return {
        ...(sawCorners ? { corners } : {}),
        ...(sawCards ? { cards } : {}),
        ...(sawYellow ? { yellowCards } : {}),
    };
}

export function parseFixtureResult(f: RawFixtureResult): ApiFootballFixtureResult {
    const home = f.score?.fulltime?.home;
    const away = f.score?.fulltime?.away;
    const htHome = f.score?.halftime?.home;
    const htAway = f.score?.halftime?.away;
    const finalHome = f.goals?.home;
    const finalAway = f.goals?.away;
    return {
        id: f.fixture?.id ?? 0,
        status: f.fixture?.status?.short ?? '',
        homeScore: typeof home === 'number' ? home : null,
        awayScore: typeof away === 'number' ? away : null,
        htHomeScore: typeof htHome === 'number' ? htHome : null,
        htAwayScore: typeof htAway === 'number' ? htAway : null,
        finalHomeScore: typeof finalHome === 'number' ? finalHome : (typeof home === 'number' ? home : null),
        finalAwayScore: typeof finalAway === 'number' ? finalAway : (typeof away === 'number' ? away : null),
        statistics: parseFixtureStatistics(f),
    };
}

function toFixtureResult(f: RawFixtureResult): ApiFootballFixtureResult {
    return parseFixtureResult(f);
}

/** Minimum reported requests remaining before an opportunistic /teams?search
 * call is allowed. Never probe the budget with an extra request. */
export const TEAM_SEARCH_MIN_REMAINING = 15;

interface RawTeam {
    team?: { id: number; name: string; logo?: string };
}

/**
 * Resolve a club crest from /teams?search only when the API reports at least
 * TEAM_SEARCH_MIN_REMAINING requests left today. Empty answers are cached too,
 * so an unknown club is not looked up on every match creation.
 */
export async function searchTeamLogo(
    name: string,
    feature: ApiFootballFeature = 'other',
): Promise<string | null> {
    const cacheKey = name.trim().toLowerCase();
    if (cacheKey === '') return null;

    const remaining = getRateLimitRemaining();
    if (remaining === null || remaining < TEAM_SEARCH_MIN_REMAINING) return null;

    let body: ApiFootballEnvelope<RawTeam>;
    try {
        const result = await hubGet<RawTeam>({
            feature,
            endpoint: 'teams',
            query: { search: name },
            cache: { key: `teams:search:${cacheKey}`, ttlMs: API_CACHE_TTL.teamSearch },
        });
        body = result.body;
    } catch {
        return null;
    }

    const teams = (body.response ?? [])
        .map((entry) => entry.team)
        .filter((team): team is NonNullable<RawTeam['team']> => Boolean(team))
        .filter((team) => team.logo && team.logo.trim() !== '');
    // Only accept an unambiguous exact name match — never guess from a fuzzy hit.
    const exact = teams.filter((team) => team.name.trim().toLowerCase() === cacheKey);
    return exact.length === 1 ? exact[0].logo ?? null : null;
}

export interface FixtureResultsOptions {
    /** Injected for tests; production lets the gateway create its client. */
    db?: SupabaseClient | null;
    now?: Date;
}

/**
 * Fetch fixtures by id (`/fixtures?ids=id1-id2-...`). The API accepts at most
 * 20 ids per request, so larger lists are split into sequential batches.
 * Returns status, scores and the corners/cards statistics for each fixture.
 */
export async function fetchFixtureResults(
    ids: number[],
    feature: ApiFootballFeature = 'settlement',
    options: FixtureResultsOptions = {},
): Promise<ApiFootballFixtureResult[]> {
    const results: ApiFootballFixtureResult[] = [];

    for (const batch of batchFixtureIds(ids)) {
        const result = await hubGet<RawFixtureResult>({
            feature,
            endpoint: 'fixtures',
            query: { ids: batch.join('-') },
            cache: {
                key: `fixtures:ids:${batch.join('-')}`,
                ttlMs: API_CACHE_TTL.fixturesByDate,
            },
            ...(options.db !== undefined ? { db: options.db } : {}),
            ...(options.now !== undefined ? { now: options.now } : {}),
        });
        if (Array.isArray(result.body.response)) {
            results.push(...result.body.response.map(toFixtureResult));
        }
    }

    return results;
}

/** Kept for callers that used to inspect a raw response; the gateway owns
 * request execution now. */
export type { ApiFootballErrorCode as ApiFootballCode };
