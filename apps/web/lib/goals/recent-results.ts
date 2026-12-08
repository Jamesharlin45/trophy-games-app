/**
 * API-Football recent-results loader for the Goals Predictor.
 *
 * The requested source is each team's last five FINISHED matches at the
 * relevant venue (home team: home games, away team: away games), across all
 * competitions by default. API-Football cannot filter by venue in one call,
 * so `/fixtures?team=<id>&last=15&status=FT-AET-PEN` is fetched and the venue
 * is filtered in code with `teams.home.id` / `teams.away.id`.
 *
 * Only regular-time scores (`score.fulltime`) are used. Extra time and
 * penalties are deliberately ignored: `fixture.goals` is never read here.
 *
 * Every API call is budget-guarded (stop below 15 requests remaining) and the
 * normalised sequence is cached for 24 hours in `team_recent_results`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
    ApiFootballError,
    getApiFootballKey,
    getRateLimitRemaining,
    readApiFootballResponse,
} from '../api-football';
import { nowIso } from '../db/dates';
import {
    MIN_API_REQUESTS_REMAINING,
    REQUESTED_RECENT_MATCHES,
} from './constants';
import type { TeamRecentMatch, TeamRecentResults, GoalVenue } from './types';

const BASE_URL = 'https://v3.football.api-sports.io';

export {
    MIN_API_REQUESTS_REMAINING,
    REQUESTED_RECENT_MATCHES,
    REQUESTS_PER_MATCH_ESTIMATE,
    MAX_REQUESTS_PER_MATCH_ESTIMATE,
} from './constants';
/** Cache lifetime for a team sequence. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN']);

export interface RawTeamFixture {
    fixture: {
        id: number;
        date: string;
        status?: { short?: string; long?: string };
        score?: {
            fulltime?: { home?: number | null; away?: number | null };
        };
    };
    league: { id: number; name: string; country?: string };
    teams: {
        home: { id: number; name: string };
        away: { id: number; name: string };
    };
}

export interface TeamFixturePage {
    response: RawTeamFixture[];
    remaining: number | null;
}

export interface RecentResultsDeps {
    /** Perform one `/fixtures?...` request. */
    fetchPage?: (query: string) => Promise<TeamFixturePage>;
    /** Latest known budget. Return null while it is unknown. */
    remaining?: () => number | null;
    /** Current time as an ISO string. */
    now?: () => string;
}

let lastObservedRemaining: number | null = null;

function parseRemaining(value: string | null): number | null {
    if (value === null) return null;
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

async function defaultFetchPage(query: string): Promise<TeamFixturePage> {
    const key = getApiFootballKey();
    let res: Response;
    try {
        res = await fetch(`${BASE_URL}/fixtures?${query}`, {
            headers: { 'x-apisports-key': key },
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : 'network error';
        throw new ApiFootballError(`Failed to reach API-Football: ${reason}`, 'API_FAILURE');
    }
    const remaining = parseRemaining(res.headers.get('x-ratelimit-requests-remaining'));
    if (remaining !== null) lastObservedRemaining = remaining;
    const body = await readApiFootballResponse<RawTeamFixture>(res, 'recent team fixtures');
    return {
        response: Array.isArray(body.response) ? body.response : [],
        remaining,
    };
}

function currentRemaining(deps: RecentResultsDeps): number | null {
    const injected = deps.remaining?.();
    if (injected !== undefined && injected !== null) return injected;
    const fromClient = getRateLimitRemaining();
    if (fromClient !== null) {
        return lastObservedRemaining === null ? fromClient : Math.min(fromClient, lastObservedRemaining);
    }
    return lastObservedRemaining;
}

function budgetStop(remaining: number | null): string | null {
    if (remaining !== null && remaining < MIN_API_REQUESTS_REMAINING) {
        return `Stopped at the API budget guard: ${remaining} requests left (minimum ${MIN_API_REQUESTS_REMAINING}).`;
    }
    return null;
}

function isPlanLimit(error: unknown): error is ApiFootballError {
    return error instanceof ApiFootballError && error.code === 'PLAN_LIMIT';
}

function planMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function lastParameterBlocked(error: unknown): boolean {
    return isPlanLimit(error) && /(^|\W)last(\W|$)/i.test(error.message);
}

/** Season start year for a date (July–June European season). */
export function seasonForDate(dateIso: string): number {
    const date = new Date(dateIso);
    if (Number.isNaN(date.getTime())) return new Date().getUTCFullYear();
    const year = date.getUTCFullYear();
    return date.getUTCMonth() + 1 >= 7 ? year : year - 1;
}

function dateOnly(iso: string): string {
    const trimmed = iso.trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : trimmed.slice(0, 10);
}

/**
 * Normalise an API response into a venue sequence: keep finished fixtures at
 * the requested venue with a regular-time score, sort oldest → newest and
 * keep the most recent five. Exported for the unit tests.
 */
export function normalizeTeamFixtures(
    fixtures: readonly RawTeamFixture[],
    teamId: number,
    venue: GoalVenue,
    leagueId?: number | null,
): TeamRecentMatch[] {
    const matches: TeamRecentMatch[] = [];
    for (const fixture of fixtures) {
        const status = (fixture.fixture.status?.short ?? '').trim().toUpperCase();
        if (!FINISHED_STATUSES.has(status)) continue;
        const homeId = fixture.teams.home.id;
        const awayId = fixture.teams.away.id;
        const atVenue = venue === 'home' ? homeId === teamId : awayId === teamId;
        if (!atVenue) continue;
        if (leagueId !== undefined && leagueId !== null && fixture.league.id !== leagueId) continue;

        const fulltime = fixture.fixture.score?.fulltime;
        const homeGoals = fulltime?.home;
        const awayGoals = fulltime?.away;
        // Regular time only. A missing fulltime score means the fixture is
        // unusable even if extra-time goals (`fixture.goals`) exist.
        if (typeof homeGoals !== 'number' || typeof awayGoals !== 'number') continue;

        const goalsFor = venue === 'home' ? homeGoals : awayGoals;
        const goalsAgainst = venue === 'home' ? awayGoals : homeGoals;
        const opponent = venue === 'home' ? fixture.teams.away : fixture.teams.home;
        matches.push({
            fixtureId: fixture.fixture.id,
            date: fixture.fixture.date,
            leagueId: fixture.league.id,
            league: fixture.league.name,
            opponentId: Number.isFinite(opponent.id) ? opponent.id : null,
            opponent: opponent.name,
            venue,
            goalsFor,
            goalsAgainst,
            result: goalsFor > goalsAgainst ? 'W' : goalsFor < goalsAgainst ? 'L' : 'D',
            score: `${goalsFor}-${goalsAgainst}`,
        });
    }
    matches.sort((a, b) => {
        const left = Date.parse(a.date);
        const right = Date.parse(b.date);
        if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
        return a.date.localeCompare(b.date);
    });
    return matches.slice(-REQUESTED_RECENT_MATCHES);
}

interface Attempt {
    kind: 'last15' | 'last30' | 'season' | 'previous-season' | 'range';
    query: string;
    label: string;
}

function buildAttempts(input: {
    teamId: number;
    leagueId?: number | null;
    referenceDate: string;
}): Attempt[] {
    const league = input.leagueId ? `&league=${input.leagueId}` : '';
    const status = '&status=FT-AET-PEN';
    const season = seasonForDate(input.referenceDate);
    const today = dateOnly(input.referenceDate);
    const rangeStart = `${season - 1}-07-01`;
    return [
        {
            kind: 'last15',
            query: `team=${input.teamId}&last=15${status}${league}`,
            label: 'last 15 fixtures',
        },
        {
            kind: 'last30',
            query: `team=${input.teamId}&last=30${status}${league}`,
            label: 'last 30 fixtures',
        },
        {
            kind: 'season',
            query: `team=${input.teamId}&season=${season}${status}${league}`,
            label: `${season}/${String(season + 1).slice(-2)} season`,
        },
        {
            kind: 'previous-season',
            query: `team=${input.teamId}&season=${season - 1}${status}${league}`,
            label: `${season - 1}/${String(season).slice(-2)} season`,
        },
        {
            kind: 'range',
            query: `team=${input.teamId}&from=${rangeStart}&to=${today}${status}${league}`,
            label: 'date range',
        },
    ];
}

function isTeamRecentMatch(value: unknown): value is TeamRecentMatch {
    if (typeof value !== 'object' || value === null) return false;
    const entry = value as Record<string, unknown>;
    return (
        typeof entry.fixtureId === 'number' &&
        typeof entry.date === 'string' &&
        typeof entry.leagueId === 'number' &&
        typeof entry.league === 'string' &&
        typeof entry.opponent === 'string' &&
        (entry.venue === 'home' || entry.venue === 'away') &&
        typeof entry.goalsFor === 'number' &&
        typeof entry.goalsAgainst === 'number' &&
        (entry.result === 'W' || entry.result === 'D' || entry.result === 'L') &&
        typeof entry.score === 'string'
    );
}

function parseCachedMatches(value: unknown): TeamRecentMatch[] {
    if (!Array.isArray(value)) return [];
    return value.filter(isTeamRecentMatch).slice(-REQUESTED_RECENT_MATCHES);
}

interface CacheRow {
    id: string;
    fixtures: unknown;
    complete: boolean | null;
    fetched_at: string;
}

async function readCache(
    db: SupabaseClient,
    teamId: number,
    venue: GoalVenue,
    scope: string,
    now: string,
): Promise<{ matches: TeamRecentMatch[]; complete: boolean } | null> {
    try {
        const { data, error } = await db
            .from('team_recent_results')
            .select('*')
            .eq('team_id', teamId)
            .eq('venue', venue)
            .eq('scope', scope)
            .gt('expires_at', now)
            .order('fetched_at', { ascending: false })
            .limit(1);
        if (error || !data || data.length === 0) return null;
        const row = data[0] as CacheRow;
        return {
            matches: parseCachedMatches(row.fixtures),
            complete: row.complete === true,
        };
    } catch {
        return null;
    }
}

async function writeCache(
    db: SupabaseClient,
    input: {
        teamId: number;
        venue: GoalVenue;
        scope: string;
        matches: TeamRecentMatch[];
        complete: boolean;
        now: string;
    },
): Promise<void> {
    const fetchedAt = input.now;
    const expiresAt = new Date(Date.parse(fetchedAt) + CACHE_TTL_MS).toISOString();
    try {
        const { data } = await db
            .from('team_recent_results')
            .select('id')
            .eq('team_id', input.teamId)
            .eq('venue', input.venue)
            .eq('scope', input.scope)
            .limit(1);
        const existingId = data && data.length > 0 ? (data[0] as { id: string }).id : null;
        const values = {
            team_id: input.teamId,
            venue: input.venue,
            scope: input.scope,
            fixtures: input.matches,
            complete: input.complete,
            fetched_at: fetchedAt,
            expires_at: expiresAt,
        };
        if (existingId) {
            await db.from('team_recent_results').update(values).eq('id', existingId);
        } else {
            await db.from('team_recent_results').insert(values);
        }
    } catch {
        // A cache write failure must never fail the model run.
    }
}

export interface LoadRecentResultsInput {
    teamId: number;
    venue: GoalVenue;
    /** Match kickoff date used for the season fallback. */
    referenceDate: string;
    /** Restrict the sequence to one competition when the admin asks for it. */
    leagueId?: number | null;
}

/**
 * Load (or reuse from the 24h cache) a team's recent venue results.
 *
 * Attempt order: `last=15`, `last=30`, current season, previous season, then a
 * two-season date range. If API-Football reports that `last` is not available
 * on the plan, those attempts are skipped and the season/date-range fallback
 * is used directly. The function never throws for API/plan failures: the
 * caller receives an empty/incomplete sequence plus an error message.
 */
export async function loadTeamRecentResults(
    db: SupabaseClient,
    input: LoadRecentResultsInput,
    deps: RecentResultsDeps = {},
): Promise<TeamRecentResults> {
    const now = deps.now ?? nowIso;
    const nowValue = now();
    const fetchPage = deps.fetchPage ?? defaultFetchPage;
    const scope = input.leagueId ? `league:${input.leagueId}` : 'all';

    const cached = await readCache(db, input.teamId, input.venue, scope, nowValue);
    if (cached) {
        return {
            teamId: input.teamId,
            venue: input.venue,
            scope,
            matches: cached.matches,
            complete: cached.complete || cached.matches.length >= REQUESTED_RECENT_MATCHES,
            found: cached.matches.length,
            requested: REQUESTED_RECENT_MATCHES,
            source: 'cache',
            apiRequests: 0,
        };
    }

    let requests = 0;
    let best: TeamRecentMatch[] = [];
    let planFallback: string | undefined;
    let error: string | undefined;
    let budgetStopped: string | undefined;
    let skipLast = false;

    for (const attempt of buildAttempts({
        teamId: input.teamId,
        leagueId: input.leagueId,
        referenceDate: dateOnly(input.referenceDate),
    })) {
        if (skipLast && (attempt.kind === 'last15' || attempt.kind === 'last30')) continue;

        const remainingBefore = currentRemaining(deps);
        const blocked = budgetStop(remainingBefore);
        if (blocked) {
            budgetStopped = blocked;
            break;
        }

        let page: TeamFixturePage;
        try {
            // Count the attempt, not just the successes: a failed request still
            // consumes the API plan's daily allowance.
            requests += 1;
            page = await fetchPage(attempt.query);
            if (page.remaining !== null) lastObservedRemaining = page.remaining;
        } catch (failure) {
            if (lastParameterBlocked(failure)) {
                skipLast = true;
                planFallback = `API plan blocked the "last" parameter; used ${attempt.kind.includes('season') ? 'season' : 'season/date-range'} fixtures instead.`;
                continue;
            }
            if (isPlanLimit(failure)) {
                planFallback = `API plan blocked ${attempt.label}; trying the next fallback. ${planMessage(failure)}`;
                continue;
            }
            error = planMessage(failure);
            break;
        }

        const normalized = normalizeTeamFixtures(
            page.response,
            input.teamId,
            input.venue,
            input.leagueId ?? null,
        );
        if (normalized.length > best.length) best = normalized;
        if (best.length >= REQUESTED_RECENT_MATCHES) break;
    }

    const complete = best.length >= REQUESTED_RECENT_MATCHES;
    if (requests > 0) {
        await writeCache(db, {
            teamId: input.teamId,
            venue: input.venue,
            scope,
            matches: best,
            complete,
            now: nowValue,
        });
    }

    return {
        teamId: input.teamId,
        venue: input.venue,
        scope,
        matches: best,
        complete,
        found: best.length,
        requested: REQUESTED_RECENT_MATCHES,
        source: requests > 0 ? 'api' : 'none',
        apiRequests: requests,
        ...(planFallback ? { planFallback } : {}),
        ...(error ? { error } : {}),
        ...(budgetStopped ? { budgetStopped } : {}),
    };
}

/** Plan/allowance information for the admin "Test API access" card. */
export interface ApiAccessStatus {
    plan: string | null;
    active: boolean | null;
    requestsToday: number | null;
    dailyLimit: number | null;
    remaining: number | null;
    notes: string[];
    errors: string[];
}

interface RawStatusResponse {
    subscription?: { plan?: string; active?: boolean; end?: string };
    requests?: { current?: number; limit_day?: number };
}

/**
 * Read `/status` (plan + request allowance). This is the only endpoint used
 * by the "Test API access" button; it never exposes the key.
 */
export async function fetchApiAccessStatus(): Promise<ApiAccessStatus> {
    const key = getApiFootballKey();
    let res: Response;
    try {
        res = await fetch(`${BASE_URL}/status`, {
            headers: { 'x-apisports-key': key },
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : 'network error';
        throw new ApiFootballError(`Failed to reach API-Football: ${reason}`, 'API_FAILURE');
    }
    const remaining = parseRemaining(res.headers.get('x-ratelimit-requests-remaining'));
    if (remaining !== null) lastObservedRemaining = remaining;
    const body = await readApiFootballResponse<RawStatusResponse>(res, 'status');
    const status = body.response?.[0] ?? {};
    const plan = typeof status.subscription?.plan === 'string' ? status.subscription.plan : null;
    const active = typeof status.subscription?.active === 'boolean' ? status.subscription.active : null;
    const requestsToday = typeof status.requests?.current === 'number' ? status.requests.current : null;
    const dailyLimit = typeof status.requests?.limit_day === 'number' ? status.requests.limit_day : null;
    const notes: string[] = [];
    notes.push(plan ? `Plan: ${plan}` : 'Plan: not reported by the API');
    if (requestsToday !== null && dailyLimit !== null) {
        notes.push(`${requestsToday} of ${dailyLimit} requests used today.`);
    }
    notes.push('Assumed limits: free plans only accept yesterday/today/tomorrow fixture dates and may block the "last" parameter. The predictor falls back to season/date-range fixtures automatically.');
    notes.push(`The predictor stops issuing requests below ${MIN_API_REQUESTS_REMAINING} remaining.`);
    return {
        plan,
        active,
        requestsToday,
        dailyLimit,
        remaining,
        notes,
        errors: [],
    };
}
