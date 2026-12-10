/**
 * API-Football recent-results loader for the Goals Predictor.
 *
 * The requested source is each team's last five FINISHED matches at the
 * relevant venue (home team: home games, away team: away games), across all
 * competitions by default. API-Football cannot filter by venue in one call,
 * so one `/fixtures?team=<id>&...` request is fetched and the venue is filtered
 * in code with `teams.home.id` / `teams.away.id`.
 *
 * Exactly ONE attempt is made per team per run. The attempt is chosen from the
 * capability probe: `last=N` when the plan allows it, otherwise the current or
 * previous season. There is no last=15 → last=30 → season cascade; a refusal
 * stops immediately so a single run can never blow the daily budget.
 *
 * Only regular-time scores (`score.fulltime`) are used. Extra time and
 * penalties are deliberately ignored: `fixture.goals` is never read here.
 *
 * The normalised sequence is cached for 24 hours in `team_recent_results` and
 * the gateway also caches the raw response in `api_cache`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { ApiFootballError, getRateLimitRemaining } from '../api-football';
import {
    API_CACHE_TTL,
    BudgetExhausted,
    getApiFootballCapabilities,
    hubGet,
    type ApiFootballFeature,
} from '../api-football-hub';
import { nowIso } from '../db/dates';
import {
    MIN_API_REQUESTS_REMAINING,
    REQUESTED_RECENT_MATCHES,
} from './constants';
import type { TeamRecentMatch, TeamRecentResults, GoalVenue } from './types';

export {
    MIN_API_REQUESTS_REMAINING,
    REQUESTED_RECENT_MATCHES,
    REQUESTS_PER_MATCH_ESTIMATE,
    MAX_REQUESTS_PER_MATCH_ESTIMATE,
} from './constants';
/** Cache lifetime for a team sequence. */
const CACHE_TTL_MS = API_CACHE_TTL.teamRecentResults;
const FINISHED_STATUSES = new Set(['FT', 'AET', 'PEN']);
const GOALS_FEATURE: ApiFootballFeature = 'goals';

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
    /** Capability probe override for tests. */
    lastParameterAllowed?: () => Promise<boolean | null>;
}

let lastObservedRemaining: number | null = null;

function parseRemaining(value: string | null): number | null {
    if (value === null) return null;
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

function queryParams(query: string): Record<string, string> {
    const params: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(query)) params[key] = value;
    return params;
}

async function defaultFetchPage(query: string): Promise<TeamFixturePage> {
    const result = await hubGet<RawTeamFixture>({
        feature: GOALS_FEATURE,
        endpoint: 'fixtures',
        query: queryParams(query),
        cache: {
            key: `fixtures:team:${query}`,
            ttlMs: CACHE_TTL_MS,
        },
    });
    const remaining = result.remaining;
    if (remaining !== null) lastObservedRemaining = remaining;
    return {
        response: Array.isArray(result.body.response) ? result.body.response : [],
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

function planMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function isPlanLimit(error: unknown): error is ApiFootballError {
    return error instanceof ApiFootballError && error.code === 'PLAN_LIMIT';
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

interface SingleAttempt {
    kind: 'last' | 'season';
    query: string;
    label: string;
}

/**
 * Choose the single best query from the probe result. `last` is preferred
 * (it is the cheapest way to get recent venue fixtures); when the probe says
 * the plan blocks it, the season query is used instead. No fallback is tried
 * after a refusal in the same run.
 */
function chooseAttempt(input: {
    teamId: number;
    leagueId?: number | null;
    referenceDate: string;
    lastAllowed: boolean | null;
}): SingleAttempt {
    const league = input.leagueId ? `&league=${input.leagueId}` : '';
    const status = '&status=FT-AET-PEN';
    const season = seasonForDate(input.referenceDate);
    if (input.lastAllowed === false) {
        return {
            kind: 'season',
            query: `team=${input.teamId}&season=${season}${status}${league}`,
            label: `${season}/${String(season + 1).slice(-2)} season`,
        };
    }
    return {
        kind: 'last',
        query: `team=${input.teamId}&last=15${status}${league}`,
        label: 'last 15 fixtures',
    };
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

async function probeLastParameter(db: SupabaseClient): Promise<boolean | null> {
    try {
        const capabilities = await getApiFootballCapabilities(db);
        return capabilities.lastParameter;
    } catch {
        return null;
    }
}

async function noteLastParameterBlocked(db: SupabaseClient): Promise<void> {
    try {
        await db.from('api_capabilities').update({ last_parameter: false }).eq('id', 'latest');
    } catch {
        // Diagnostic only.
    }
}

export interface LoadRecentResultsInput {
    teamId: number;
    venue: GoalVenue;
    /** Match kickoff date used for the season query. */
    referenceDate: string;
    /** Restrict the sequence to one competition when the admin asks for it. */
    leagueId?: number | null;
}

/**
 * Load (or reuse from the 24h cache) a team's recent venue results with ONE
 * API attempt. On a plan refusal the attempt stops immediately and the result
 * carries the exact error; the next run uses the probe's season query.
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

    const lastAllowed = deps.lastParameterAllowed
        ? await deps.lastParameterAllowed()
        : await probeLastParameter(db);
    const attempt = chooseAttempt({
        teamId: input.teamId,
        leagueId: input.leagueId,
        referenceDate: dateOnly(input.referenceDate),
        lastAllowed,
    });

    const blocked = budgetStop(currentRemaining(deps));
    if (blocked) {
        return {
            teamId: input.teamId,
            venue: input.venue,
            scope,
            matches: [],
            complete: false,
            found: 0,
            requested: REQUESTED_RECENT_MATCHES,
            source: 'none',
            apiRequests: 0,
            budgetStopped: blocked,
            refused: true,
        };
    }

    let matches: TeamRecentMatch[] = [];
    let planFallback: string | undefined;
    let error: string | undefined;
    let budgetStopped: string | undefined;
    let refused = false;
    let requests = 0;

    try {
        // Count the attempt, not just the success: a failed request still
        // consumes the API plan's daily allowance.
        requests = 1;
        const page = await fetchPage(attempt.query);
        if (page.remaining !== null) lastObservedRemaining = page.remaining;
        matches = normalizeTeamFixtures(
            page.response,
            input.teamId,
            input.venue,
            input.leagueId ?? null,
        );
    } catch (failure) {
        refused = true;
        if (failure instanceof BudgetExhausted) {
            budgetStopped = failure.message;
        } else if (isPlanLimit(failure)) {
            if (attempt.kind === 'last') {
                await noteLastParameterBlocked(db);
                planFallback = `API plan blocked the "last" parameter; the next run will use a season query instead. ${planMessage(failure)}`;
            } else {
                planFallback = `API plan blocked ${attempt.label}. ${planMessage(failure)}`;
            }
        } else {
            error = planMessage(failure);
        }
    }

    const complete = matches.length >= REQUESTED_RECENT_MATCHES;
    if (requests > 0 && (matches.length > 0 || error === undefined)) {
        await writeCache(db, {
            teamId: input.teamId,
            venue: input.venue,
            scope,
            matches,
            complete,
            now: nowValue,
        });
    }

    return {
        teamId: input.teamId,
        venue: input.venue,
        scope,
        matches,
        complete,
        found: matches.length,
        requested: REQUESTED_RECENT_MATCHES,
        source: requests > 0 ? 'api' : 'none',
        apiRequests: requests,
        ...(planFallback ? { planFallback } : {}),
        ...(error ? { error } : {}),
        ...(budgetStopped ? { budgetStopped } : {}),
        ...(refused ? { refused: true } : {}),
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

/** Read `/status` (plan + request allowance) through the gateway. The key is
 * never exposed, and the result is cached for a few minutes. */
export async function fetchApiAccessStatus(): Promise<ApiAccessStatus> {
    const result = await hubGet<RawStatusResponse>({
        feature: 'other',
        endpoint: 'status',
        cache: { key: 'status:latest', ttlMs: API_CACHE_TTL.status },
    });
    const remaining = result.remaining;
    if (remaining !== null) lastObservedRemaining = remaining;
    const status = result.body.response?.[0] ?? {};
    const plan = typeof status.subscription?.plan === 'string' ? status.subscription.plan : null;
    const active = typeof status.subscription?.active === 'boolean' ? status.subscription.active : null;
    const requestsToday = typeof status.requests?.current === 'number' ? status.requests.current : null;
    const dailyLimit = typeof status.requests?.limit_day === 'number' ? status.requests.limit_day : null;
    const notes: string[] = [];
    notes.push(plan ? `Plan: ${plan}` : 'Plan: not reported by the API');
    if (requestsToday !== null && dailyLimit !== null) {
        notes.push(`${requestsToday} of ${dailyLimit} requests used today.`);
    }
    notes.push('Daily shares: settlement 30%, published-tip data 30%, analysis 25%, Goals Predictor 10%, other 5%.');
    notes.push(`The predictor makes at most one team-fixture attempt per team and stops below ${MIN_API_REQUESTS_REMAINING} remaining.`);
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
