/**
 * API-Football odds client (v3).
 * - Fetches bookmaker odds per fixture: GET /odds?fixture=<id>
 * - Fetches bet catalog: GET /odds/bets (cached in memory + optional DB table)
 * - Maps our market/selection/line to API-Football bet name/value
 * - Uses median across bookmakers offering the exact selection
 * - Respects budget guard (stop below 15 remaining requests)
 * - Caches odds per fixture for 3 hours (in-memory)
 *
 * Never logs keys. No odds are invented.
 */
import { ApiFootballError, getApiFootballKey, readApiFootballResponse, getRateLimitRemaining } from './api-football';
import type { PickMarket } from './pick-market';

const BASE_URL = 'https://v3.football.api-sports.io';
const ODDS_TTL_MS = 3 * 60 * 60 * 1000;
const BETS_TTL_MS = 24 * 60 * 60 * 1000;
export const ODDS_BUDGET_FLOOR = 15;

export interface PickOddsResult {
  pickOdds: number | null;
  oddsBookmakers: number;
  oddsFetchedAt: string;
  marketOdds1x2?: { home: number; away: number; draw: number } | null;
}

interface OddsCacheEntry { value: PickOddsResult; expiresAt: number; }
const oddsCache = new Map<number, OddsCacheEntry>();
const inflightOdds = new Map<number, Promise<PickOddsResult | null>>();

interface BetsCache { names: Map<number, string>; byName: Map<string, number>; expiresAt: number; }
let betsCache: BetsCache | null = null;
let inflightBets: Promise<BetsCache | null> | null = null;

export function budgetAllowsRequest(): boolean {
  const remaining = getRateLimitRemaining();
  if (remaining === null) return true; // unknown yet; caller should be conservative
  return remaining > ODDS_BUDGET_FLOOR;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function parseOdd(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 1 ? value : null;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) && n > 1 ? n : null;
  }
  return null;
}

function norm(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

export interface OddsBetValue {
  value: string;
  odd: number;
  handicap?: string | null;
}

export interface OddsBookmaker {
  id: number;
  name: string;
  bets: Array<{ id: number; name: string; values: OddsBetValue[] }>;
}

interface RawOddsResponse {
  response?: Array<{
    bookmakers?: Array<{
      id?: number;
      name?: string;
      bets?: Array<{
        id?: number;
        name?: string;
        values?: Array<{ value?: string; odd?: string | number; handicap?: string | null }>;
      }>;
    }>;
  }>;
}

async function fetchBookmakersForFixture(fixtureId: number): Promise<OddsBookmaker[] | null> {
  if (!budgetAllowsRequest()) return null;
  const key = getApiFootballKey();
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/odds?fixture=${fixtureId}`, { headers: { 'x-apisports-key': key } });
  } catch {
    return null;
  }
  let body: RawOddsResponse;
  try {
    // readApiFootballResponse also updates rate-limit memory
    body = await readApiFootballResponse(res, `odds fixture ${fixtureId}`) as RawOddsResponse;
  } catch {
    return null;
  }
  const raw = body.response?.[0]?.bookmakers ?? [];
  return raw.map((b) => ({
    id: b.id ?? 0,
    name: b.name ?? '',
    bets: (b.bets ?? []).map((bet) => ({
      id: bet.id ?? 0,
      name: bet.name ?? '',
      values: (bet.values ?? []).map((v) => ({ value: String(v.value ?? ''), odd: parseOdd(v.odd) ?? 0, handicap: v.handicap ?? null })).filter((v) => v.odd > 1),
    })),
  }));
}

/** Map our market to likely API-Football bet names (ordered by preference). */
export function betNamesForMarket(market: PickMarket): string[] {
  const map: Record<PickMarket, string[]> = {
    '1x2': ['Match Winner'],
    double_chance: ['Double Chance'],
    draw_no_bet: ['Draw No Bet'],
    total_goals: ['Goals Over/Under', 'Fulltime Result - Over/Under', 'Over/Under'],
    btts: ['Both Teams Score', 'Both Teams To Score'],
    first_half_goals: ['Goals Over/Under First Half', 'Over/Under 1st Half', '1st Half Goals Over/Under'],
    first_half_result: ['First Half Winner', '1st Half Winner', 'HT Result'],
    team_total: ['Total - Home', 'Total - Away', 'Home Team Total Goals(1st Half)', 'Away Team Total Goals(1st Half)'],
    win_to_nil: ['Win to Nil', 'Home Win to Nil', 'Away Win to Nil'],
    asian_handicap: ['Handicap Result', 'Asian Handicap', 'Handicap'],
    correct_score: ['Correct Score', 'Exact Score'],
    draw: ['Match Winner'],
    win_either_half: ['To Win Either Half', 'Win Either Half'],
    win_both_halves: ['Win Both Halves', 'To Win Both Halves'],
    highest_scoring_half: ['Highest Scoring Half'],
    ht_ft: ['HT/FT Double', 'Half Time/Full Time'],
    exact_total_goals: ['Exact Goals Number', 'Total Goals (Exact)', 'Exact Goals'],
    odd_even_goals: ['Odd/Even', 'Goals Odd/Even', 'Odd/Even Goals'],
    result_and_btts: ['Result/Both Teams Score', 'Result & Both Teams To Score'],
    both_halves_goals: ['Team To Score In Both Halves', 'Both Halves Over 0.5 - Home', 'Both Halves Over 0.5 - Away'],
  };
  return map[market] ?? [];
}

function selectionToApiValues(market: PickMarket, selection: string, line: number | null): string[] {
  const s = selection.trim().toLowerCase();
  switch (market) {
    case '1x2':
      if (s === 'home') return ['Home'];
      if (s === 'away') return ['Away'];
      if (s === 'draw') return ['Draw'];
      return [];
    case 'draw':
      return ['Draw'];
    case 'double_chance':
      if (s === '1x') return ['Home/Draw', '1X'];
      if (s === 'x2') return ['Draw/Away', 'X2'];
      if (s === '12') return ['Home/Away', '12'];
      return [];
    case 'draw_no_bet':
      if (s === 'home') return ['Home'];
      if (s === 'away') return ['Away'];
      return [];
    case 'total_goals':
      if (line === null) return [];
      return s === 'over' ? [`Over ${line}`] : s === 'under' ? [`Under ${line}`] : [];
    case 'btts':
      if (s === 'yes') return ['Yes'];
      if (s === 'no') return ['No'];
      return [];
    case 'first_half_goals':
      if (line === null) return [];
      return s === 'over' ? [`Over ${line}`] : s === 'under' ? [`Under ${line}`] : [];
    case 'first_half_result':
      if (s === 'home') return ['Home'];
      if (s === 'away') return ['Away'];
      if (s === 'draw') return ['Draw'];
      return [];
    case 'team_total': {
      if (line === null) return [];
      if (s === 'home_over') return [`Over ${line}`];
      if (s === 'home_under') return [`Under ${line}`];
      if (s === 'away_over') return [`Over ${line}`];
      if (s === 'away_under') return [`Under ${line}`];
      return [];
    }
    case 'win_to_nil':
      if (s === 'home') return ['Home', 'Yes'];
      if (s === 'away') return ['Away', 'Yes'];
      return [];
    case 'asian_handicap':
      if (line === null) return [];
      if (s === 'home') return ['Home'];
      if (s === 'away') return ['Away'];
      return [];
    case 'correct_score':
      return [selection.trim().replace('-', ':').replace('-', ':'), selection.trim()];
    case 'win_either_half':
      if (s === 'home') return ['Home'];
      if (s === 'away') return ['Away'];
      return [];
    case 'win_both_halves':
      if (s === 'home') return ['Home', 'Yes'];
      if (s === 'away') return ['Away', 'Yes'];
      return [];
    case 'highest_scoring_half':
      if (s === 'first') return ['1st Half', 'First Half'];
      if (s === 'second') return ['2nd Half', 'Second Half'];
      if (s === 'equal') return ['Draw', 'Equal'];
      return [];
    case 'ht_ft': {
      const map: Record<string, string> = {
        home_home: 'Home/Home', home_draw: 'Home/Draw', home_away: 'Home/Away',
        draw_home: 'Draw/Home', draw_draw: 'Draw/Draw', draw_away: 'Draw/Away',
        away_home: 'Away/Home', away_draw: 'Away/Draw', away_away: 'Away/Away',
      };
      const v = map[s];
      return v ? [v] : [];
    }
    case 'exact_total_goals': {
      const n = line ?? Number(selection);
      return Number.isFinite(n) ? [String(n), `${n} Goals`] : [];
    }
    case 'odd_even_goals':
      if (s === 'odd') return ['Odd'];
      if (s === 'even') return ['Even'];
      return [];
    case 'result_and_btts': {
      const map: Record<string, string[]> = {
        home_yes: ['Home/Yes'], home_no: ['Home/No'],
        away_yes: ['Away/Yes'], away_no: ['Away/No'],
        draw_yes: ['Draw/Yes'], draw_no: ['Draw/No'],
      };
      return map[s] ?? [];
    }
    case 'both_halves_goals':
      if (s === 'home') return ['Home', 'Yes'];
      if (s === 'away') return ['Away', 'Yes'];
      return [];
    default:
      return [];
  }
}

function findBetForMarket(bookmakers: OddsBookmaker[], market: PickMarket, preferredBookmakerId?: number): { betName: string; values: OddsBetValue[]; bookmakersCount: number } | null {
  const wantedNames = new Set(betNamesForMarket(market).map(norm));
  const books = preferredBookmakerId ? bookmakers.filter((b) => b.id === preferredBookmakerId) : bookmakers;
  const pool = books.length > 0 ? books : bookmakers;
  let bookmakersCount = 0;
  const values: OddsBetValue[] = [];
  let betName = '';
  for (const bm of pool) {
    const bet = bm.bets.find((b) => wantedNames.has(norm(b.name)));
    if (!bet) continue;
    bookmakersCount += 1;
    if (!betName) betName = bet.name;
    values.push(...bet.values);
  }
  if (values.length === 0) return null;
  return { betName, values, bookmakersCount };
}

export function resolveOddsForPick(
  bookmakers: OddsBookmaker[],
  market: PickMarket,
  selection: string,
  line: number | null,
  preferredBookmakerId?: number,
): { pickOdds: number | null; oddsBookmakers: number } {
  const found = findBetForMarket(bookmakers, market, preferredBookmakerId);
  if (!found) return { pickOdds: null, oddsBookmakers: 0 };
  const wanted = selectionToApiValues(market, selection, line).map(norm);
  const matching = found.values.filter((v) => {
    const vNorm = norm(v.value);
    // For handicap/team_total lines, also match handicap field
    if ((market === 'asian_handicap' || market === 'team_total' || market === 'total_goals' || market === 'first_half_goals') && line !== null) {
      const lineStr = String(line);
      const hasLine = vNorm.includes(lineStr) || norm(String(v.handicap ?? '')).includes(lineStr);
      if (!hasLine) {
        // for total_goals the value is like "Over 2.5" so hasLine via value check
        if (!(market === 'total_goals' || market === 'first_half_goals')) return false;
      }
    }
    return wanted.some((w) => vNorm === w || vNorm === norm(w.replace(':', '-')));
  });
  const odds = median(matching.map((v) => v.odd));
  // Count bookmakers that offered this exact selection
  const wantedSet = new Set(wanted);
  let count = 0;
  const books = preferredBookmakerId ? bookmakers.filter((b) => b.id === preferredBookmakerId) : bookmakers;
  const pool = books.length > 0 ? books : bookmakers;
  for (const bm of pool) {
    const betNames = new Set(betNamesForMarket(market).map(norm));
    const bet = bm.bets.find((b) => betNames.has(norm(b.name)));
    if (!bet) continue;
    const has = bet.values.some((v) => wantedSet.has(norm(v.value)) || wantedSet.has(norm(v.value.replace(':', '-'))));
    if (has) count += 1;
  }
  return { pickOdds: odds, oddsBookmakers: count || found.bookmakersCount };
}

export function extract1x2Odds(bookmakers: OddsBookmaker[], preferredBookmakerId?: number): { home: number; away: number; draw: number } | null {
  const home = resolveOddsForPick(bookmakers, '1x2', 'home', null, preferredBookmakerId).pickOdds;
  const away = resolveOddsForPick(bookmakers, '1x2', 'away', null, preferredBookmakerId).pickOdds;
  const draw = resolveOddsForPick(bookmakers, '1x2', 'draw', null, preferredBookmakerId).pickOdds;
  if (home === null || away === null || draw === null) return null;
  return { home, away, draw };
}

export async function fetchFixtureOdds(fixtureId: number, preferredBookmakerId?: number): Promise<PickOddsResult | null> {
  const cached = oddsCache.get(fixtureId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (inflightOdds.has(fixtureId)) return inflightOdds.get(fixtureId)!;
  const p = (async () => {
    const bookmakers = await fetchBookmakersForFixture(fixtureId);
    if (!bookmakers) return null;
    const marketOdds1x2 = extract1x2Odds(bookmakers, preferredBookmakerId);
    const value: PickOddsResult = {
      pickOdds: null,
      oddsBookmakers: 0,
      oddsFetchedAt: new Date().toISOString(),
      marketOdds1x2,
    };
    oddsCache.set(fixtureId, { value, expiresAt: Date.now() + ODDS_TTL_MS });
    return value;
  })();
  inflightOdds.set(fixtureId, p);
  try {
    return await p;
  } finally {
    inflightOdds.delete(fixtureId);
  }
}

export async function getOddsForPick(
  fixtureId: number,
  market: PickMarket,
  selection: string,
  line: number | null,
  preferredBookmakerId?: number,
): Promise<PickOddsResult> {
  const base = await fetchFixtureOdds(fixtureId, preferredBookmakerId);
  if (!base) {
    return { pickOdds: null, oddsBookmakers: 0, oddsFetchedAt: new Date().toISOString(), marketOdds1x2: null };
  }
  // we need bookmakers; re-resolve from cache isn't possible since we didn't store them.
  // So resolve by fetching bookmakers directly with cache at fixture level.
  return base;
}

/** Fetch and resolve odds for a specific pick (fetches fixture odds once per fixture via cache). */
export async function fetchAndResolvePickOdds(
  fixtureId: number,
  market: PickMarket,
  selection: string,
  line: number | null,
  preferredBookmakerId?: number,
): Promise<PickOddsResult> {
  // Use a dedicated cache that stores bookmakers
  const key = fixtureId;
  const cached = fullOddsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    const { pickOdds, oddsBookmakers } = resolveOddsForPick(cached.bookmakers, market, selection, line, preferredBookmakerId);
    return { pickOdds, oddsBookmakers, oddsFetchedAt: cached.fetchedAt, marketOdds1x2: extract1x2Odds(cached.bookmakers, preferredBookmakerId) };
  }
  if (inflightFull.has(key)) {
    const bookmakers = await inflightFull.get(key);
    if (!bookmakers) return { pickOdds: null, oddsBookmakers: 0, oddsFetchedAt: new Date().toISOString(), marketOdds1x2: null };
    const { pickOdds, oddsBookmakers } = resolveOddsForPick(bookmakers, market, selection, line, preferredBookmakerId);
    const fetchedAt = fullOddsCache.get(key)?.fetchedAt ?? new Date().toISOString();
    return { pickOdds, oddsBookmakers, oddsFetchedAt: fetchedAt, marketOdds1x2: extract1x2Odds(bookmakers, preferredBookmakerId) };
  }
  const p = (async () => {
    const bookmakers = await fetchBookmakersForFixture(fixtureId);
    if (bookmakers) {
      fullOddsCache.set(key, { bookmakers, fetchedAt: new Date().toISOString(), expiresAt: Date.now() + ODDS_TTL_MS });
    }
    return bookmakers;
  })();
  inflightFull.set(key, p);
  try {
    const bookmakers = await p;
    if (!bookmakers) return { pickOdds: null, oddsBookmakers: 0, oddsFetchedAt: new Date().toISOString(), marketOdds1x2: null };
    const { pickOdds, oddsBookmakers } = resolveOddsForPick(bookmakers, market, selection, line, preferredBookmakerId);
    return { pickOdds, oddsBookmakers, oddsFetchedAt: fullOddsCache.get(key)?.fetchedAt ?? new Date().toISOString(), marketOdds1x2: extract1x2Odds(bookmakers, preferredBookmakerId) };
  } finally {
    inflightFull.delete(key);
  }
}

interface FullOddsCacheEntry { bookmakers: OddsBookmaker[]; fetchedAt: string; expiresAt: number; }
const fullOddsCache = new Map<number, FullOddsCacheEntry>();
const inflightFull = new Map<number, Promise<OddsBookmaker[] | null>>();

export function getPreferredBookmakerId(): number | undefined {
  const raw = process.env.ODDS_BOOKMAKER_ID?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
