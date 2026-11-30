/**
 * Pure helpers shared by results sync, the history endpoint and the admin UI.
 *
 * Nothing in this file reads configuration, the database or the clock: keeping
 * the date and name logic pure makes the day-boundary and fixture-linking rules
 * directly testable.
 */

/** Published tip tiers (the tiers that are never auto-deleted). */
export const PUBLISHED_TIERS = ['free', 'paid', 'vip'] as const;
export type PublishedTier = (typeof PUBLISHED_TIERS)[number];

export function isPublishedTier(tier: string | null | undefined): tier is PublishedTier {
    return tier === 'free' || tier === 'paid' || tier === 'vip';
}

/** Statuses that mean the match has actually been played. */
const FINAL_STATUSES = new Set([
    'ft',
    'finished',
    'complete',
    'completed',
    'fulltime',
    'full-time',
    'aet',
    'pen',
]);

export function isFinalStatus(status: string | null | undefined): boolean {
    return typeof status === 'string' && FINAL_STATUSES.has(status.trim().toLowerCase());
}

export function hasResult(result: string | null | undefined): boolean {
    return result !== null && result !== undefined && result !== '' && result !== 'pending';
}

/** External-id prefixes used for API-Football fixtures. `af-` is canonical;
 * `fixture-` is the legacy prefix written by older versions of syncFixtures. */
export function fixtureIdFromExternalId(externalId: string | null | undefined): number | null {
    if (typeof externalId !== 'string') return null;
    const match = /^(?:af|fixture)-(\d+)$/.exec(externalId.trim());
    if (!match) return null;
    const id = Number(match[1]);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function fixtureExternalId(fixtureId: number): string {
    return `af-${fixtureId}`;
}

/** `true` when a row is an unpublished fixture pick — the exact set hidden by
 * the app's excludeUnpublishedPicks filter. Legacy `fixture-` rows are included
 * so old data cannot leak into the mobile app. */
export function isUnpublishedPick(tier: string | null | undefined, externalId: string | null | undefined): boolean {
    return tier === 'unassigned' && fixtureIdFromExternalId(externalId) !== null;
}

/** Common club-name suffixes removed before comparing admin-entered names
 * with API-Football names. Deliberately conservative: "United" and "City"
 * stay, since dropping them would merge different clubs. */
const CLUB_SUFFIXES = new Set(['fc', 'afc', 'sc', 'club', 'cf', 'fk', 'if', 'bk']);

/**
 * Lowercase, strip accents, remove punctuation and common club suffixes.
 * "Atlético Madrid FC" → "atletico madrid".
 */
export function normalizeTeamName(name: string): string {
    const folded = name
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const words = folded.split(' ').filter((word) => word.length > 0 && !CLUB_SUFFIXES.has(word));
    return words.join(' ');
}

export interface LinkableFixture {
    id: number;
    date: string;
    homeTeam: string;
    awayTeam: string;
}

export interface LinkableMatch {
    id: string;
    matchDate: string | null;
    kickoff: string;
    homeTeam: string;
    awayTeam: string;
}

export interface FixtureLink {
    matchId: string;
    fixtureId: number;
    externalId: string;
}

/** UTC date (YYYY-MM-DD) of an ISO timestamp, falling back to a stored date. */
export function utcDayOf(timestamp: string | null | undefined, fallbackDate?: string | null): string | null {
    if (typeof timestamp === 'string' && timestamp.trim() !== '') {
        const parsed = new Date(timestamp);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(timestamp.trim())) return timestamp.trim().slice(0, 10);
    }
    if (typeof fallbackDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fallbackDate)) return fallbackDate;
    if (typeof timestamp === 'string' && timestamp.length >= 10) return timestamp.slice(0, 10);
    return null;
}

/**
 * Link a manual match to an API fixture only when the date, kickoff (within
 * three hours) and both normalised team names agree on exactly ONE fixture.
 */
export function findUniqueFixtureLink(
    match: LinkableMatch,
    fixtures: LinkableFixture[],
    dates: string[],
): FixtureLink | null {
    const date = utcDayOf(match.kickoff, match.matchDate);
    if (!date || !dates.includes(date)) return null;
    const kickoffMs = new Date(match.kickoff).getTime();
    const home = normalizeTeamName(match.homeTeam);
    const away = normalizeTeamName(match.awayTeam);
    if (!home || !away) return null;

    const candidates = fixtures.filter((fixture) => {
        if (utcDayOf(fixture.date) !== date) return false;
        const fixtureKickoff = new Date(fixture.date).getTime();
        if (!Number.isFinite(kickoffMs) || !Number.isFinite(fixtureKickoff)) return false;
        if (Math.abs(fixtureKickoff - kickoffMs) > 3 * 60 * 60 * 1000) return false;
        return normalizeTeamName(fixture.homeTeam) === home && normalizeTeamName(fixture.awayTeam) === away;
    });

    if (candidates.length !== 1) return null;
    return {
        matchId: match.id,
        fixtureId: candidates[0].id,
        externalId: fixtureExternalId(candidates[0].id),
    };
}

/** Parse the optional `tz` query (minutes, JS getTimezoneOffset semantics). */
export function parseTimezoneOffset(raw: string | null): number | null {
    if (raw === null || raw.trim() === '') return null;
    if (!/^-?\d+$/.test(raw.trim())) return null;
    const value = Number(raw.trim());
    if (!Number.isSafeInteger(value) || Math.abs(value) > 24 * 60) return null;
    return value;
}

/**
 * Local calendar day of a kickoff. `tz` is getTimezoneOffset minutes
 * (UTC - local), so a UTC+2 phone sends -120 and its local clock is
 * `timestamp + 120 minutes`.
 */
export function localDayOf(timestamp: string, tzMinutes: number): string | null {
    const ms = new Date(timestamp).getTime();
    if (!Number.isFinite(ms)) return null;
    return new Date(ms - tzMinutes * 60_000).toISOString().slice(0, 10);
}

/** UTC bounds (inclusive start, exclusive end) of one phone-local calendar day. */
export function localDayBounds(date: string, tzMinutes: number): { start: string; end: string } | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const midnight = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(midnight)) return null;
    const start = new Date(midnight + tzMinutes * 60_000);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    return { start: start.toISOString(), end: end.toISOString() };
}

/** Today's local day at the given offset (0 = UTC). */
export function todayLocalDay(now: Date, tzMinutes: number): string {
    return new Date(now.getTime() - tzMinutes * 60_000).toISOString().slice(0, 10);
}

/** Days of the API-Football window used by the results sync: yesterday/today. */
export function resultsSyncDates(now: Date): string[] {
    const today = now.toISOString().slice(0, 10);
    const yesterdayDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const yesterday = yesterdayDate.toISOString().slice(0, 10);
    return yesterday === today ? [today] : [yesterday, today];
}
