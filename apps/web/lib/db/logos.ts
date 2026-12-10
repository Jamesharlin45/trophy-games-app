/**
 * Logo resolution and idempotent backfill for every match.
 *
 * Sources, in priority order:
 *  1. values already stored on the row (columns or details json),
 *  2. stored fixtures of the same date in `matches` (API-Football rows),
 *  3. the `team_logos` name → URL cache table,
 *  4. API-Football `/teams?search` — only when the budget guard allows it,
 *  5. the standard media.api-sports.io URL when a team/league id is known.
 *
 * Every learned logo is written back to both the match columns and the details
 * json keys used by the mobile API, and cached in `team_logos` by name.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchFixtures, searchTeamLogo, TEAM_SEARCH_MIN_REMAINING, getRateLimitRemaining, type ApiFootballFixture } from '../api-football';
import { normalizeTeamName } from '../match-utils';
import type { MatchRow } from './types';

export interface LogoValues {
    homeLogo: string;
    awayLogo: string;
    leagueLogo: string;
    homeTeamId?: number;
    awayTeamId?: number;
    leagueId?: number;
}

export interface ResolveLogosInput {
    homeTeam: string;
    awayTeam: string;
    league?: string;
    date?: string;
    fixtureId?: number | null;
    homeLogo?: string;
    awayLogo?: string;
    leagueLogo?: string;
    homeTeamId?: number | null;
    awayTeamId?: number | null;
    leagueId?: number | null;
}

export type LogoSource = 'stored' | 'fixtures' | 'cache' | 'api' | 'url' | 'missing';

export interface ResolveLogosResult {
    values: LogoValues;
    sources: { home: LogoSource; away: LogoSource; league: LogoSource };
}

export interface BackfillLogosResult {
    scanned: number;
    updated: number;
    fromApi: number;
    fromCache: number;
    stillMissing: number;
    names: string[];
    errors: string[];
}

const EMPTY_VALUES: LogoValues = { homeLogo: '', awayLogo: '', leagueLogo: '' };

export function standardTeamLogo(id: number | null | undefined): string {
    return id && id > 0 ? `https://media.api-sports.io/football/teams/${id}.png` : '';
}

export function standardLeagueLogo(id: number | null | undefined): string {
    return id && id > 0 ? `https://media.api-sports.io/football/leagues/${id}.png` : '';
}

function detailString(details: Record<string, unknown>, key: string): string {
    const value = details[key];
    return typeof value === 'string' ? value.trim() : '';
}

function valuesFromRow(row: MatchRow): LogoValues {
    const details = (row.details ?? {}) as Record<string, unknown>;
    return {
        homeLogo: row.home_logo?.trim() || detailString(details, 'homeTeamLogo'),
        awayLogo: row.away_logo?.trim() || detailString(details, 'awayTeamLogo'),
        leagueLogo: row.league_logo?.trim() || detailString(details, 'leagueLogo'),
        homeTeamId: row.home_team_id ?? (typeof details.homeTeamId === 'number' ? details.homeTeamId : undefined),
        awayTeamId: row.away_team_id ?? (typeof details.awayTeamId === 'number' ? details.awayTeamId : undefined),
        leagueId: row.league_id ?? (typeof details.leagueId === 'number' ? details.leagueId : undefined),
    };
}

/** DB column updates plus mirrored details keys (mobile field names). */
export function logoColumnUpdates(values: LogoValues, previous?: Record<string, unknown> | null): Record<string, unknown> {
    const details = { ...(previous ?? {}) } as Record<string, unknown>;
    if (values.homeLogo) details.homeTeamLogo = values.homeLogo;
    if (values.awayLogo) details.awayTeamLogo = values.awayLogo;
    if (values.leagueLogo) details.leagueLogo = values.leagueLogo;
    if (values.homeTeamId) details.homeTeamId = values.homeTeamId;
    if (values.awayTeamId) details.awayTeamId = values.awayTeamId;
    if (values.leagueId) details.leagueId = values.leagueId;
    return {
        ...(values.homeLogo ? { home_logo: values.homeLogo } : {}),
        ...(values.awayLogo ? { away_logo: values.awayLogo } : {}),
        ...(values.leagueLogo ? { league_logo: values.leagueLogo } : {}),
        ...(values.homeTeamId ? { home_team_id: values.homeTeamId } : {}),
        ...(values.awayTeamId ? { away_team_id: values.awayTeamId } : {}),
        ...(values.leagueId ? { league_id: values.leagueId } : {}),
        details,
    };
}

/** Remember a logo by normalised team/league name; no policies, service role only. */
export async function cacheLogoByName(db: SupabaseClient, name: string, logo: string): Promise<void> {
    const normalized = normalizeTeamName(name);
    const url = logo.trim();
    if (!normalized || !url) return;
    const { data } = await db.from('team_logos').select('normalized_name').eq('normalized_name', normalized).maybeSingle();
    if (data) return;
    await db.from('team_logos').insert({ normalized_name: normalized, logo_url: url });
}

async function cachedLogos(db: SupabaseClient, names: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const unique = [...new Set(names.map(normalizeTeamName).filter(Boolean))];
    for (const name of unique) {
        const { data } = await db.from('team_logos').select('logo_url').eq('normalized_name', name).maybeSingle();
        const row = data as { logo_url?: string } | null;
        if (row?.logo_url) result.set(name, row.logo_url);
    }
    return result;
}

interface StoredFixtureRow {
    external_id: string | null;
    home_team: string;
    away_team: string;
    league: string;
    home_logo?: string | null;
    away_logo?: string | null;
    league_logo?: string | null;
    home_team_id?: number | null;
    away_team_id?: number | null;
    league_id?: number | null;
    details: Record<string, unknown> | null;
}

/** Stored fixtures of a date are the first fallback for manual matches and
 * for AI-created rows: they already carry API-Football ids and logos. */
async function storedFixturesForDate(db: SupabaseClient, date: string): Promise<StoredFixtureRow[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const { data, error } = await db
        .from('matches')
        .select('external_id, home_team, away_team, league, home_logo, away_logo, league_logo, home_team_id, away_team_id, league_id, details')
        .eq('match_date', date);
    if (error) return [];
    return ((data ?? []) as unknown as StoredFixtureRow[]).filter(
        (row) => typeof row.external_id === 'string' && /^(af|fixture)-\d+$/.test(row.external_id),
    );
}

function fixtureValues(fixture: ApiFootballFixture): LogoValues {
    return {
        homeLogo: fixture.homeTeam.logo || standardTeamLogo(fixture.homeTeam.id),
        awayLogo: fixture.awayTeam.logo || standardTeamLogo(fixture.awayTeam.id),
        leagueLogo: fixture.league.logo || standardLeagueLogo(fixture.league.id),
        homeTeamId: fixture.homeTeam.id || undefined,
        awayTeamId: fixture.awayTeam.id || undefined,
        leagueId: fixture.league.id || undefined,
    };
}

function rowValues(row: StoredFixtureRow): LogoValues {
    const details = (row.details ?? {}) as Record<string, unknown>;
    return {
        homeLogo: row.home_logo || detailString(details, 'homeTeamLogo'),
        awayLogo: row.away_logo || detailString(details, 'awayTeamLogo'),
        leagueLogo: row.league_logo || detailString(details, 'leagueLogo'),
        homeTeamId: row.home_team_id ?? (typeof details.homeTeamId === 'number' ? details.homeTeamId : undefined),
        awayTeamId: row.away_team_id ?? (typeof details.awayTeamId === 'number' ? details.awayTeamId : undefined),
        leagueId: row.league_id ?? (typeof details.leagueId === 'number' ? details.leagueId : undefined),
    };
}

/**
 * Fill missing logos from every available source. Existing logos are never
 * overwritten. Resolution is deliberately conservative: a stored fixture is
 * only used when the pair of normalised team names matches uniquely.
 */
export async function resolveLogosForMatch(
    db: SupabaseClient,
    input: ResolveLogosInput,
): Promise<ResolveLogosResult> {
    const values: LogoValues = {
        homeLogo: input.homeLogo ?? '',
        awayLogo: input.awayLogo ?? '',
        leagueLogo: input.leagueLogo ?? '',
        homeTeamId: input.homeTeamId ?? undefined,
        awayTeamId: input.awayTeamId ?? undefined,
        leagueId: input.leagueId ?? undefined,
    };
    const sources: ResolveLogosResult['sources'] = {
        home: values.homeLogo ? 'stored' : 'missing',
        away: values.awayLogo ? 'stored' : 'missing',
        league: values.leagueLogo ? 'stored' : 'missing',
    };
    if (values.homeLogo && values.awayLogo && values.leagueLogo) return { values, sources };

    const home = normalizeTeamName(input.homeTeam);
    const away = normalizeTeamName(input.awayTeam);
    const fixtures: LogoValues[] = [];
    if (input.date) {
        for (const row of await storedFixturesForDate(db, input.date)) {
            if (normalizeTeamName(row.home_team) === home && normalizeTeamName(row.away_team) === away) {
                fixtures.push(rowValues(row));
            }
        }
    }
    if (input.fixtureId && fixtures.length === 0) {
        try {
            const apiFixtures = await fetchFixtures(input.date ?? '', 'other');
            const exact = apiFixtures.find((fixture) => fixture.id === input.fixtureId);
            if (exact) fixtures.push(fixtureValues(exact));
        } catch {
            // Budget/network errors must never block match creation.
        }
    }
    // "exact single match only": ambiguous fixtures are ignored.
    if (fixtures.length === 1) {
        const found = fixtures[0];
        if (!values.homeLogo && found.homeLogo) { values.homeLogo = found.homeLogo; sources.home = 'fixtures'; }
        if (!values.awayLogo && found.awayLogo) { values.awayLogo = found.awayLogo; sources.away = 'fixtures'; }
        if (!values.leagueLogo && found.leagueLogo) { values.leagueLogo = found.leagueLogo; sources.league = 'fixtures'; }
        values.homeTeamId = values.homeTeamId ?? found.homeTeamId;
        values.awayTeamId = values.awayTeamId ?? found.awayTeamId;
        values.leagueId = values.leagueId ?? found.leagueId;
    }

    const cache = await cachedLogos(db, [input.homeTeam, input.awayTeam, input.league ?? '']);
    if (!values.homeLogo && home && cache.has(home)) { values.homeLogo = cache.get(home) ?? ''; sources.home = 'cache'; }
    if (!values.awayLogo && away && cache.has(away)) { values.awayLogo = cache.get(away) ?? ''; sources.away = 'cache'; }
    const league = normalizeTeamName(input.league ?? '');
    if (!values.leagueLogo && league && cache.has(league)) { values.leagueLogo = cache.get(league) ?? ''; sources.league = 'cache'; }

    // The standard URL works whenever an id is known — no extra API call.
    if (!values.homeLogo && values.homeTeamId) { values.homeLogo = standardTeamLogo(values.homeTeamId); sources.home = 'url'; }
    if (!values.awayLogo && values.awayTeamId) { values.awayLogo = standardTeamLogo(values.awayTeamId); sources.away = 'url'; }
    if (!values.leagueLogo && values.leagueId) { values.leagueLogo = standardLeagueLogo(values.leagueId); sources.league = 'url'; }

    // /teams?search is a last resort and is gated on the API budget.
    const remaining = getRateLimitRemaining();
    if (remaining !== null && remaining >= TEAM_SEARCH_MIN_REMAINING) {
        if (!values.homeLogo && home) {
            const found = await searchTeamLogo(input.homeTeam);
            if (found) { values.homeLogo = found; sources.home = 'api'; }
        }
        if (!values.awayLogo && away) {
            const found = await searchTeamLogo(input.awayTeam);
            if (found) { values.awayLogo = found; sources.away = 'api'; }
        }
    }

    if (!values.homeLogo) sources.home = 'missing';
    if (!values.awayLogo) sources.away = 'missing';
    if (!values.leagueLogo) sources.league = 'missing';
    return { values, sources };
}

/** Persist resolved logos and learn them in the name cache. */
export async function applyLogos(
    db: SupabaseClient,
    rowId: string,
    values: LogoValues,
    previousDetails?: Record<string, unknown> | null,
): Promise<boolean> {
    if (!values.homeLogo && !values.awayLogo && !values.leagueLogo
        && !values.homeTeamId && !values.awayTeamId && !values.leagueId) {
        return false;
    }
    const updates = logoColumnUpdates(values, previousDetails);
    const { error } = await db.from('matches').update(updates).eq('id', rowId);
    if (error) return false;
    return true;
}

/**
 * Idempotent backfill of matches from the last `days` days that lack any logo.
 * Reports how many were filled from the API/stored fixtures versus the cache,
 * and up to five still-missing team names.
 */
export async function backfillMissingLogos(
    db: SupabaseClient,
    options: { days?: number; maxRows?: number } = {},
): Promise<BackfillLogosResult> {
    const days = Number.isSafeInteger(options.days) && (options.days ?? 0) > 0 ? options.days ?? 60 : 60;
    const maxRows = Number.isSafeInteger(options.maxRows) && (options.maxRows ?? 0) > 0 ? options.maxRows ?? 1000 : 1000;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await db
        .from('matches')
        .select('*')
        .gte('kickoff', since)
        .order('kickoff', { ascending: false })
        .limit(maxRows);
    if (error) throw new Error(`Failed to load matches for logo backfill: ${error.message}`);

    const rows = ((data ?? []) as MatchRow[]).map((row) => ({ ...row }));
    // Only rows missing at least one of the three logos need work.
    const candidates = rows.filter((row) => {
        const values = valuesFromRow(row);
        return !values.homeLogo || !values.awayLogo || !values.leagueLogo;
    });
    const result: BackfillLogosResult = {
        scanned: rows.length,
        updated: 0,
        fromApi: 0,
        fromCache: 0,
        stillMissing: 0,
        names: [],
        errors: [],
    };

    for (const row of candidates) {
        const before = valuesFromRow(row);
        const fixtureId = /^(?:af|fixture)-(\d+)$/.exec(row.external_id ?? '')?.[1];
        const resolved = await resolveLogosForMatch(db, {
            homeTeam: row.home_team,
            awayTeam: row.away_team,
            league: row.league,
            date: row.match_date ?? (row.kickoff ? row.kickoff.slice(0, 10) : ''),
            fixtureId: fixtureId ? Number(fixtureId) : null,
            homeLogo: before.homeLogo,
            awayLogo: before.awayLogo,
            leagueLogo: before.leagueLogo,
            homeTeamId: before.homeTeamId,
            awayTeamId: before.awayTeamId,
            leagueId: before.leagueId,
        });
        const values = resolved.values;
        const changed = values.homeLogo !== before.homeLogo || values.awayLogo !== before.awayLogo
            || values.leagueLogo !== before.leagueLogo || values.homeTeamId !== before.homeTeamId
            || values.awayTeamId !== before.awayTeamId || values.leagueId !== before.leagueId;
        if (changed && await applyLogos(db, row.id, values, row.details)) {
            result.updated += 1;
            if (Object.values(resolved.sources).includes('api') || Object.values(resolved.sources).includes('fixtures')) {
                result.fromApi += 1;
            } else if (Object.values(resolved.sources).includes('cache') || Object.values(resolved.sources).includes('url')) {
                result.fromCache += 1;
            }
            await cacheLogoByName(db, row.home_team, values.homeLogo);
            await cacheLogoByName(db, row.away_team, values.awayLogo);
            await cacheLogoByName(db, row.league, values.leagueLogo);
        }
        const finalValues = changed ? values : before;
        if (!finalValues.homeLogo || !finalValues.awayLogo || !finalValues.leagueLogo) {
            result.stillMissing += 1;
            if (result.names.length < 5) {
                result.names.push(!finalValues.homeLogo ? row.home_team : !finalValues.awayLogo ? row.away_team : row.league);
            }
        }
    }
    return result;
}

/** Fill logos for a row that already exists (used by every publish path). */
export async function ensureRowLogos(db: SupabaseClient, row: MatchRow): Promise<LogoValues> {
    const before = valuesFromRow(row);
    if (before.homeLogo && before.awayLogo && before.leagueLogo) return before;
    const resolved = await resolveLogosForMatch(db, {
        homeTeam: row.home_team,
        awayTeam: row.away_team,
        league: row.league,
        date: row.match_date ?? (row.kickoff ? row.kickoff.slice(0, 10) : ''),
        fixtureId: Number(/^(?:af|fixture)-(\d+)$/.exec(row.external_id ?? '')?.[1] ?? 0) || null,
        homeLogo: before.homeLogo,
        awayLogo: before.awayLogo,
        leagueLogo: before.leagueLogo,
        homeTeamId: before.homeTeamId,
        awayTeamId: before.awayTeamId,
        leagueId: before.leagueId,
    });
    if (await applyLogos(db, row.id, resolved.values, row.details)) {
        await cacheLogoByName(db, row.home_team, resolved.values.homeLogo);
        await cacheLogoByName(db, row.away_team, resolved.values.awayLogo);
    }
    return resolved.values;
}

export { EMPTY_VALUES };
