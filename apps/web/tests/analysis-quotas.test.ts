import { afterEach, describe, expect, it } from 'bun:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
    FREE_QUOTA,
    MAX_MATCHES_LIMIT,
    PAID_QUOTA,
    TOTAL_QUOTA,
    VIP_QUOTA,
    adjustAnalysisPick,
    analyseMatch,
    assignTierProfilesToQuotas,
    candidateFitScore,
    exactTierQuotas,
    maybeCompleteRanking,
    optimalAssignment,
    processRunChunk,
    proportionalTierTargets,
    rankPicksInCode,
    type CandidatePick,
    type PerMatchResult,
    type TierProfileSet,
    type TierQuotas,
} from '../lib/db/analysis-run';
import {
    approveAnalysis,
    type Recommendation,
    type StoredCandidatePick,
    type StoredProposal,
} from '../lib/db/analysis';
import { bestOddsFallbackPick, type OddsBookmaker } from '../lib/api-football-odds';
import { externalPredictionSummary, type ApiFixturePrediction } from '../lib/api-football-predictions';
import type { MatchRow } from '../lib/db/types';

// ---------------------------------------------------------------------------
// Minimal fake Supabase client: fluent PostgREST builder over in-memory tables.
// Implements only the operations the analysis run / approve / adjust paths use.
// ---------------------------------------------------------------------------

type MockRow = Record<string, unknown>;
type MockStore = Record<string, MockRow[]>;

interface QueryResult {
    data: MockRow[] | MockRow | null;
    error: { message: string } | null;
    count?: number;
}

interface Filter {
    column: string;
    op: 'eq' | 'or' | 'gte' | 'lte' | 'is' | 'like';
    value: unknown;
}

function splitTopLevel(input: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < input.length; i += 1) {
        const char = input[i];
        if (char === '(') depth += 1;
        else if (char === ')') depth -= 1;
        else if (char === separator && depth === 0) {
            parts.push(input.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(input.slice(start));
    return parts;
}

function likePattern(value: string, pattern: string): boolean {
    const escaped = pattern
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp(`^${escaped}$`, 'i').test(value);
}

function evalTerm(row: MockRow, term: string): boolean {
    const trimmed = term.trim();
    if (trimmed.startsWith('not.and(') && trimmed.endsWith(')')) {
        return !splitTopLevel(trimmed.slice('not.and('.length, -1), ',').every((part) => evalTerm(row, part));
    }
    if (trimmed.startsWith('or(') && trimmed.endsWith(')')) {
        return splitTopLevel(trimmed.slice('or('.length, -1), ',').some((part) => evalTerm(row, part));
    }
    if (trimmed.startsWith('and(') && trimmed.endsWith(')')) {
        return splitTopLevel(trimmed.slice('and('.length, -1), ',').every((part) => evalTerm(row, part));
    }
    const [column, op, ...rest] = trimmed.split('.');
    if (!column || !op) return false;
    const raw = rest.join('.');
    const value = row[column];
    switch (op) {
        case 'is':
            return raw === 'null' ? value === null || value === undefined : String(value) === raw;
        case 'eq':
            return value === (raw === 'true' ? true : raw === 'false' ? false : raw);
        case 'neq':
            return value !== (raw === 'true' ? true : raw === 'false' ? false : raw);
        case 'like':
            return typeof value === 'string' && likePattern(value, raw);
        default:
            throw new Error(`Unsupported mock filter operator: ${op}`);
    }
}

function passesFilters(row: MockRow, filters: Filter[]): boolean {
    return filters.every((filter) => {
        const value = row[filter.column];
        switch (filter.op) {
            case 'eq':
                return value === filter.value;
            case 'gte':
                return String(value ?? '') >= String(filter.value);
            case 'lte':
                return String(value ?? '') <= String(filter.value);
            case 'is':
                return value === filter.value || (filter.value === null && value === undefined);
            case 'like':
                return typeof value === 'string' && likePattern(value, String(filter.value));
            case 'or':
                return splitTopLevel(String(filter.value), ',').some((term) => evalTerm(row, term));
            default:
                return false;
        }
    });
}

class MockQuery implements PromiseLike<QueryResult> {
    private readonly filters: Filter[] = [];
    private orderColumn: string | null = null;
    private orderAscending = true;
    private rowLimit: number | null = null;
    private singleRow = false;
    private inserted: MockRow[] = [];

    constructor(
        private readonly table: string,
        private readonly store: MockStore,
        private readonly mode: 'select' | 'insert' | 'update',
        private readonly values: MockRow | null = null,
    ) {}

    eq(column: string, value: unknown): this {
        this.filters.push({ column, op: 'eq', value });
        return this;
    }

    or(expression: string): this {
        this.filters.push({ column: '*', op: 'or', value: expression });
        return this;
    }

    gte(column: string, value: unknown): this {
        this.filters.push({ column, op: 'gte', value });
        return this;
    }

    lte(column: string, value: unknown): this {
        this.filters.push({ column, op: 'lte', value });
        return this;
    }

    is(column: string, value: unknown): this {
        this.filters.push({ column, op: 'is', value });
        return this;
    }

    like(column: string, value: unknown): this {
        this.filters.push({ column, op: 'like', value });
        return this;
    }

    order(column: string, options?: { ascending?: boolean }): this {
        this.orderColumn = column;
        this.orderAscending = options?.ascending !== false;
        return this;
    }

    limit(count: number): this {
        this.rowLimit = count;
        return this;
    }

    single(): this {
        this.singleRow = true;
        return this;
    }

    maybeSingle(): this {
        this.singleRow = true;
        return this;
    }

    private rows(): MockRow[] {
        return this.store[this.table] ?? [];
    }

    private execute(): QueryResult {
        if (this.mode === 'insert') {
            const row: MockRow = {
                id: `mock-${this.table}-${this.rows().length + 1}`,
                ...(this.values ?? {}),
            };
            this.rows().push(row);
            this.inserted = [row];
            return { data: this.inserted, error: null, count: 1 };
        }
        const matched = this.rows().filter((row) => passesFilters(row, this.filters));
        if (this.mode === 'update') {
            for (const row of matched) Object.assign(row, this.values ?? {});
            return { data: matched, error: null, count: matched.length };
        }
        if (this.orderColumn) {
            const column = this.orderColumn;
            const direction = this.orderAscending ? 1 : -1;
            matched.sort((a, b) => {
                const left = String(a[column] ?? '');
                const right = String(b[column] ?? '');
                return left < right ? -direction : left > right ? direction : 0;
            });
        }
        const limited = this.rowLimit === null ? matched : matched.slice(0, this.rowLimit);
        if (this.singleRow) {
            return { data: limited[0] ?? null, error: limited.length === 0 ? { message: 'no rows' } : null };
        }
        return { data: limited, error: null, count: limited.length };
    }

    then<TResult1 = QueryResult, TResult2 = never>(
        onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    }
}

function createMockDb(store: MockStore): SupabaseClient {
    return {
        from: (name: string) => ({
            select: () => new MockQuery(name, store, 'select'),
            insert: (values: MockRow) => new MockQuery(name, store, 'insert', values),
            update: (values: MockRow) => new MockQuery(name, store, 'update', values),
        }),
    } as unknown as SupabaseClient;
}

function emptyStore(): MockStore {
    return {
        matches: [],
        analysis_results: [],
        access_tokens: [],
        membership_requests: [],
        purchases: [],
        team_logos: [],
    };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TODAY = new Date().toISOString().slice(0, 10);

function futureKickoff(dayKey: string): string {
    const endOfDay = Date.parse(`${dayKey}T23:59:00Z`);
    return new Date(Math.max(Date.now() + 3_600_000, endOfDay)).toISOString();
}

const FUTURE = futureKickoff(TODAY);

function matchRow(id: string, externalId: string, date = TODAY): MockRow {
    return {
        id,
        external_id: externalId,
        home_team: `Home ${id.slice(-3)}`,
        away_team: `Away ${id.slice(-3)}`,
        league: 'Test League',
        kickoff: futureKickoff(date),
        score: '',
        status: 'Scheduled',
        result: null,
        tier: 'unassigned',
        odds: null,
        trending: false,
        is_history: false,
        match_date: date,
        ai_prediction: null,
        details: {},
        home_logo: 'https://media.api-sports.io/football/teams/1.png',
        away_logo: 'https://media.api-sports.io/football/teams/2.png',
        league_logo: 'https://media.api-sports.io/football/leagues/3.png',
    };
}

function cand(
    matchId: string,
    overrides: Partial<CandidatePick> & Pick<CandidatePick, 'market' | 'selection'>,
): CandidatePick {
    const probability = overrides.probability ?? overrides.confidence ?? 60;
    const label = overrides.pick ?? `${overrides.market} ${overrides.selection}`;
    return {
        matchId,
        pick: label,
        confidence: overrides.confidence ?? probability,
        risk: overrides.risk ?? 'medium',
        suggestedBet: overrides.suggestedBet ?? label,
        reasoning: overrides.reasoning ?? ['point one', 'point two', 'point three'],
        sources: overrides.sources ?? [],
        homeTeam: overrides.homeTeam ?? `Home ${matchId}`,
        awayTeam: overrides.awayTeam ?? `Away ${matchId}`,
        league: overrides.league ?? 'Test League',
        timestamp: overrides.timestamp ?? FUTURE,
        oddsScore: overrides.oddsScore ?? 0,
        market: overrides.market,
        selection: overrides.selection,
        line: overrides.line ?? null,
        pickReason: overrides.pickReason ?? label,
        probability,
        edge: overrides.edge ?? null,
        valueScore: overrides.valueScore ?? null,
        pickOdds: overrides.pickOdds ?? null,
        oddsBookmakers: overrides.oddsBookmakers ?? null,
        oddsFetchedAt: overrides.oddsFetchedAt ?? null,
        source: overrides.source ?? 'ai',
        fitScore: overrides.fitScore,
    };
}

/** Safe + mid-risk + long-odds candidate so the match can fill any tier. */
function strongCandidates(matchId: string): CandidatePick[] {
    return [
        cand(matchId, { market: 'double_chance', selection: '1X', probability: 80, confidence: 80, risk: 'low', pickOdds: 1.5, pick: 'Double Chance 1X' }),
        cand(matchId, { market: '1x2', selection: 'home', probability: 66, confidence: 66, risk: 'medium', pickOdds: 2.0, pick: 'Home Win' }),
        cand(matchId, { market: 'asian_handicap', selection: 'home', line: -0.5, probability: 52, confidence: 52, risk: 'high', pickOdds: 2.8, pick: 'Asian Handicap Home -0.5' }),
    ];
}

function weakCandidate(matchId: string): CandidatePick {
    return cand(matchId, { market: '1x2', selection: 'home', probability: 52, confidence: 52, risk: 'high', pickOdds: 1.9, pick: 'Home Win' });
}

/** A per-match ranker input: the top-level candidate plus the alternatives. */
function perMatchFor(matchId: string, candidates: CandidatePick[]): PerMatchResult {
    const [first, ...rest] = candidates;
    if (!first) throw new Error('perMatchFor needs at least one candidate');
    return { ...first, alternatives: rest };
}

function storedCandidate(candidate: CandidatePick): StoredCandidatePick {
    return {
        pick: candidate.pick,
        confidence: candidate.confidence,
        risk: candidate.risk,
        suggestedBet: candidate.suggestedBet,
        reasoning: candidate.reasoning,
        sources: candidate.sources,
        ...(candidate.market ? { market: candidate.market } : {}),
        ...(candidate.selection ? { selection: candidate.selection } : {}),
        line: candidate.line,
        pickReason: candidate.pickReason,
        probability: candidate.probability,
        edge: candidate.edge,
        valueScore: candidate.valueScore,
        pickOdds: candidate.pickOdds,
        oddsBookmakers: candidate.oddsBookmakers,
        oddsFetchedAt: candidate.oddsFetchedAt,
        source: candidate.source,
        fitScore: candidate.fitScore,
    };
}

function storedProposalFor(matchId: string, candidates: CandidatePick[]): StoredProposal {
    const [first, ...rest] = candidates;
    if (!first) throw new Error('storedProposalFor needs at least one candidate');
    return {
        matchId,
        pick: first.pick,
        confidence: first.confidence,
        risk: first.risk,
        suggestedBet: first.suggestedBet,
        reasoning: first.reasoning,
        sources: first.sources,
        homeTeam: first.homeTeam,
        awayTeam: first.awayTeam,
        league: first.league,
        timestamp: first.timestamp,
        oddsScore: first.oddsScore,
        market: first.market ?? undefined,
        selection: first.selection ?? undefined,
        line: first.line,
        pickReason: first.pickReason,
        probability: first.probability,
        edge: first.edge,
        valueScore: first.valueScore,
        pickOdds: first.pickOdds,
        oddsBookmakers: first.oddsBookmakers,
        oddsFetchedAt: first.oddsFetchedAt,
        source: first.source,
        ...(rest.length > 0 ? { alternatives: rest.map(storedCandidate) } : {}),
    };
}

function analysisRow(
    id: string,
    proposals: StoredProposal[],
    status: 'pending' | 'verified' | 'approved' | 'rejected' = 'verified',
    recommendations: { free: Recommendation[]; vip: Recommendation[]; paid: Recommendation[] } = { free: [], vip: [], paid: [] },
): MockRow {
    return {
        id,
        date: TODAY,
        analysis_type: 'daily',
        status,
        free_recommendations: recommendations.free,
        vip_recommendations: recommendations.vip,
        paid_recommendations: recommendations.paid,
        proposals,
        verification_notes: null,
        removed_matches: null,
        confidence_adjustment: null,
        model: 'deepseek-chat',
        generated_at: new Date().toISOString(),
        verified_at: null,
        approved_at: null,
        approved_by: null,
        approve_report: null,
        created_at: new Date().toISOString(),
        updated_at: null,
    };
}

function recommendation(matchId: string, tier: 'free' | 'vip' | 'paid', overrides: Partial<Recommendation> = {}): Recommendation {
    return {
        matchId,
        homeTeam: `Home ${matchId.slice(-3)}`,
        awayTeam: `Away ${matchId.slice(-3)}`,
        league: 'Test League',
        timestamp: FUTURE,
        recommendedType: tier,
        confidence: overrides.confidence ?? 78,
        reasoning: ['Strong form', 'Clean sheet run', 'Line value'],
        suggestedBet: overrides.suggestedBet ?? 'Home Win',
        pick: overrides.pick ?? 'Home Win',
        sources: ['https://example.com/form'],
        risk: 'low',
        ...overrides,
    };
}

function readRecommendations(store: MockStore, tier: 'free' | 'vip' | 'paid'): Recommendation[] {
    const row = store.analysis_results?.[0];
    return ((row?.[`${tier}_recommendations`] as Recommendation[] | undefined) ?? []);
}

function allIds(split: { free: string[]; vip: string[]; paid: string[] }): string[] {
    return [...split.free, ...split.vip, ...split.paid];
}

// ---------------------------------------------------------------------------
// Quotas and optimal assignment
// ---------------------------------------------------------------------------

describe('tier quota constants', () => {
    it('exposes the 3/3/4 default quota and the 10-match total', () => {
        expect(FREE_QUOTA).toBe(3);
        expect(VIP_QUOTA).toBe(3);
        expect(PAID_QUOTA).toBe(4);
        expect(TOTAL_QUOTA).toBe(10);
        expect(exactTierQuotas()).toEqual({ free: 3, vip: 3, paid: 4 });
        expect(MAX_MATCHES_LIMIT >= 30).toBe(true);
    });

    it('distributes a short match list proportionally, every tier at least one from 3 matches', () => {
        expect(proportionalTierTargets(0)).toEqual({ free: 0, vip: 0, paid: 0 });
        expect(proportionalTierTargets(10)).toEqual(exactTierQuotas());
        expect(proportionalTierTargets(3)).toEqual({ free: 1, vip: 1, paid: 1 });
        for (const count of [1, 2, 3, 4, 5, 6]) {
            const targets = proportionalTierTargets(count);
            expect(targets.free + targets.vip + targets.paid).toBe(count);
        }
    });
});

describe('optimal assignment', () => {
    function bruteMin(costs: number[][]): number {
        const rows = costs.length;
        const cols = costs[0]?.length ?? 0;
        const used = new Set<number>();
        let best = Number.POSITIVE_INFINITY;
        const walk = (row: number, sum: number): void => {
            if (row === rows) {
                best = Math.min(best, sum);
                return;
            }
            for (let col = 0; col < cols; col += 1) {
                if (used.has(col)) continue;
                used.add(col);
                walk(row + 1, sum + costs[row][col]);
                used.delete(col);
            }
        };
        walk(0, 0);
        return best;
    }

    it('matches brute force on a rectangular cost matrix where greedy would fail', () => {
        const costs = [
            [1, 9, 1, 9],
            [9, 1, 9, 1],
            [2, 2, 8, 8],
        ];
        const assignment = optimalAssignment(costs);
        const chosen = assignment.reduce((sum, col, row) => sum + costs[row][col], 0);
        expect(chosen).toBe(bruteMin(costs));
        expect(new Set(assignment).size).toBe(assignment.length);
    });

    it('maximises total fit across tier slots (compared with brute force)', () => {
        const profileSets = Array.from({ length: 5 }, (_, index) => {
            const matchId = `m${index + 1}`;
            const base = cand(matchId, { market: 'double_chance', selection: '1X', probability: 70, pickOdds: 1.5 });
            const profiles: TierProfileSet = {
                free: { ...base, fitScore: 10 + index },
                vip: { ...base, fitScore: 40 - index * 3 },
                paid: { ...base, fitScore: index % 2 === 0 ? 30 : 5 },
            };
            return { matchId, profiles };
        });
        const quotas: TierQuotas = { free: 1, vip: 1, paid: 1 };
        const result = assignTierProfilesToQuotas(profileSets, quotas);

        let best = Number.NEGATIVE_INFINITY;
        for (let f = 0; f < profileSets.length; f += 1) {
            for (let v = 0; v < profileSets.length; v += 1) {
                if (v === f) continue;
                for (let p = 0; p < profileSets.length; p += 1) {
                    if (p === f || p === v) continue;
                    const total = (profileSets[f].profiles.free.fitScore ?? 0)
                        + (profileSets[v].profiles.vip.fitScore ?? 0)
                        + (profileSets[p].profiles.paid.fitScore ?? 0);
                    best = Math.max(best, total);
                }
            }
        }
        expect(result.totalFit).toBe(best);
        expect(result.targets).toEqual(quotas);
        expect(new Set(allIds(result.split)).size).toBe(3);
    });
});

// ---------------------------------------------------------------------------
// Ranker
// ---------------------------------------------------------------------------

describe('rankPicksInCode forced-fill quotas', () => {
    it('fills exactly 3/3/4 from ten strong matches and uses every match once', () => {
        const picks: PerMatchResult[] = Array.from({ length: 10 }, (_, index) =>
            perMatchFor(`m${index + 1}`, strongCandidates(`m${index + 1}`)),
        );
        const split = rankPicksInCode(picks);
        expect(split.free).toHaveLength(3);
        expect(split.vip).toHaveLength(3);
        expect(split.paid).toHaveLength(4);
        expect(new Set(allIds(split)).size).toBe(10);
    });

    it('fills every tier even when no candidate passes any threshold', () => {
        const picks: PerMatchResult[] = Array.from({ length: 10 }, (_, index) => weakCandidate(`m${index + 1}`));
        const split = rankPicksInCode(picks);
        expect(split.free).toHaveLength(3);
        expect(split.vip).toHaveLength(3);
        expect(split.paid).toHaveLength(4);
        expect(new Set(allIds(split)).size).toBe(10);
    });
});

// ---------------------------------------------------------------------------
// Completed run: quota report, forced flags, honesty fields
// ---------------------------------------------------------------------------

describe('maybeCompleteRanking', () => {
    it('publishes exact quotas, marks no strong pick forced, and keeps honest values', async () => {
        const proposals = Array.from({ length: 10 }, (_, index) =>
            storedProposalFor(`m${index + 1}`, strongCandidates(`m${index + 1}`)),
        );
        const store = emptyStore();
        store.analysis_results.push(analysisRow('result-1', proposals));
        const db = createMockDb(store);

        const complete = await maybeCompleteRanking(db, TODAY, 'daily', {}, 10);

        expect(complete.quota.free).toEqual({ target: 3, actual: 3, forced: 0 });
        expect(complete.quota.vip).toEqual({ target: 3, actual: 3, forced: 0 });
        expect(complete.quota.paid).toEqual({ target: 4, actual: 4, forced: 0 });
        expect(complete.quota.total).toEqual({ target: 10, actual: 10, forced: 0 });
        expect(complete.quota.shortfalls).toEqual([]);
        expect(complete.quota.poolSize).toBe(10);

        const ids = allIds(complete.ranked);
        expect(ids).toHaveLength(10);
        expect(new Set(ids).size).toBe(10);

        const free = readRecommendations(store, 'free');
        const vip = readRecommendations(store, 'vip');
        const paid = readRecommendations(store, 'paid');
        expect(free).toHaveLength(3);
        expect(vip).toHaveLength(3);
        expect(paid).toHaveLength(4);
        for (const rec of [...free, ...vip, ...paid]) {
            expect(rec.forced).toBe(false);
            expect(rec.forcedReason).toBe(undefined);
            expect(typeof rec.probability).toBe('number');
            expect((rec.probability ?? 0) > 0).toBe(true);
            expect(rec.source).toBe('ai');
        }
        // The free pick is the safe market, not a copied paid pick.
        expect(free.every((rec) => rec.market === 'double_chance')).toBe(true);
    });

    it('forced-fills every tier from weak matches and keeps their real probability/odds', async () => {
        const proposals = Array.from({ length: 10 }, (_, index) =>
            storedProposalFor(`w${index + 1}`, [weakCandidate(`w${index + 1}`)]),
        );
        const store = emptyStore();
        store.analysis_results.push(analysisRow('result-2', proposals));
        const db = createMockDb(store);

        const complete = await maybeCompleteRanking(db, TODAY, 'daily', {}, 10);

        expect(complete.quota.free.actual).toBe(3);
        expect(complete.quota.vip.actual).toBe(3);
        expect(complete.quota.paid.actual).toBe(4);
        expect(complete.quota.total.forced).toBe(10);
        expect(complete.quota.shortfalls).toEqual([]);
        for (const tier of ['free', 'vip', 'paid'] as const) {
            const recs = readRecommendations(store, tier);
            expect(recs).toHaveLength(exactTierQuotas()[tier]);
            for (const rec of recs) {
                expect(rec.forced).toBe(true);
                expect(typeof rec.forcedReason).toBe('string');
                expect((rec.forcedReason ?? '').length > 0).toBe(true);
                expect(rec.probability).toBe(52);
                expect(rec.pickOdds).toBe(1.9);
            }
        }
    });

    it('reports an exact shortfall with the reason when only three matches exist', async () => {
        const proposals = Array.from({ length: 3 }, (_, index) =>
            storedProposalFor(`s${index + 1}`, strongCandidates(`s${index + 1}`)),
        );
        const store = emptyStore();
        store.analysis_results.push(analysisRow('result-3', proposals));
        const db = createMockDb(store);

        const complete = await maybeCompleteRanking(db, TODAY, 'daily', {}, 3);

        expect(complete.ranked.free).toHaveLength(1);
        expect(complete.ranked.vip).toHaveLength(1);
        expect(complete.ranked.paid).toHaveLength(1);
        expect(new Set(allIds(complete.ranked)).size).toBe(3);
        expect(complete.quota.total.actual).toBe(3);
        expect(complete.quota.shortfalls).toHaveLength(3);
        for (const entry of complete.quota.shortfalls) {
            expect(entry.reason).toContain('Only 3 match');
        }
    });
});

// ---------------------------------------------------------------------------
// Odds fallback and the "no odds" path
// ---------------------------------------------------------------------------

describe('odds fallback', () => {
    it('derives a truthful fallback pick from bookmaker odds (margin removed)', () => {
        const bookmakers = [
            {
                id: 1,
                name: 'Book',
                bets: [
                    {
                        id: 1,
                        name: 'Match Winner',
                        values: [
                            { value: 'Home', odd: 2.0 },
                            { value: 'Draw', odd: 3.4 },
                            { value: 'Away', odd: 4.2 },
                        ],
                    },
                ],
            },
        ];
        const fallback = bestOddsFallbackPick(bookmakers);
        expect(fallback).not.toBeNull();
        if (!fallback) return;
        expect(fallback.market).toBe('1x2');
        expect(fallback.selection).toBe('home');
        expect(fallback.odds).toBe(2);
        expect(fallback.probability > 40).toBe(true);
        expect(fallback.probability < 100).toBe(true);
    });
});

const originalFetch = globalThis.fetch;
const originalDeepSeekKey = process.env.DEEPSEEK_API_KEY;
const originalApiFootballKey = process.env.API_FOOTBALL_KEY;

afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalDeepSeekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = originalDeepSeekKey;
    if (originalApiFootballKey === undefined) delete process.env.API_FOOTBALL_KEY;
    else process.env.API_FOOTBALL_KEY = originalApiFootballKey;
});

const VALID_ANALYST_CONTENT = JSON.stringify({
    candidates: [
        { market: 'double_chance', selection: '1X', probability: 80, reasoning: ['safe', 'stable', 'value'] },
        { market: '1x2', selection: 'home', probability: 66, reasoning: ['form', 'home edge', 'odds'] },
        { market: 'asian_handicap', selection: 'home', line: -0.5, probability: 52, reasoning: ['line', 'value', 'long'] },
    ],
    best: {
        market: 'double_chance',
        selection: '1X',
        line: null,
        pick: 'Double Chance 1X',
        confidence: 80,
        risk: 'low',
        reasoning: ['safe', 'stable', 'value'],
        sources: [],
    },
});

function mockDeepSeek(content: string): void {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('api.deepseek.com')) {
            return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
        }
        throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
}

describe('run endpoint helpers', () => {
    it('extends the pool past "matches to analyse" when the window cannot reach the quota', async () => {
        process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
        delete process.env.API_FOOTBALL_KEY;
        mockDeepSeek(VALID_ANALYST_CONTENT);

        const store = emptyStore();
        for (let index = 0; index < 10; index += 1) {
            store.matches.push(matchRow(`match-${index}`, `af-${8000 + index}`));
        }
        const db = createMockDb(store);

        const first = await processRunChunk(db, TODAY, 'daily', false, 2, {});
        // maxMatches was 2, but the pool was extended so the quota is reachable.
        expect(first.total).toBe(10);
        expect(first.state).toBe('running');
        expect(first.deepseekCalls > 0).toBe(true);

        let complete = first;
        for (let attempt = 0; attempt < 10 && complete.state === 'running'; attempt += 1) {
            complete = await processRunChunk(db, TODAY, 'daily', false, 10, {});
        }
        expect(complete.state).toBe('complete');
        expect(complete.complete?.quota.poolSize).toBe(10);
        expect(complete.complete?.quota.analysed).toBe(10);
        expect(complete.complete?.quota.free.actual).toBe(3);
        expect(complete.complete?.quota.vip.actual).toBe(3);
        expect(complete.complete?.quota.paid.actual).toBe(4);
    });

    it('records a concrete no-pick reason instead of inventing a pick when odds are missing', async () => {
        process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
        delete process.env.API_FOOTBALL_KEY;
        mockDeepSeek(JSON.stringify({ pick: 'No pick', confidence: 0, risk: 'high', reasoning: ['Thin data'], sources: [] }));

        const store = emptyStore();
        store.matches.push(matchRow('match-nopick', 'af-9002'));
        const db = createMockDb(store);

        const first = await processRunChunk(db, TODAY, 'daily', false, 10, {});
        expect(first.noPicks).toHaveLength(1);
        expect((first.noPicks[0]?.reason.length ?? 0) > 0).toBe(true);

        const complete = await processRunChunk(db, TODAY, 'daily', false, 10, {});
        expect(complete.state).toBe('complete');
        expect(complete.complete?.quota.total.actual).toBe(0);
        const proposals = (store.analysis_results[0]?.proposals ?? []) as StoredProposal[];
        expect(proposals).toHaveLength(1);
        expect(proposals[0]?.noPick).toBe(true);
        expect(store.matches[0]?.ai_prediction).toBeNull();
    });

    it('still produces an odds-fallback pick when DeepSeek fails after retries', async () => {
        process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';

        // Only DeepSeek is called: odds are injected, so the budget-guarded
        // API-Football fetch (and its process-global mock) never runs.
        globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('api.deepseek.com')) {
                return new Response('server error', { status: 500 });
            }
            throw new Error(`unexpected fetch ${url}`);
        }) as typeof fetch;

        const bookmakers: OddsBookmaker[] = [
            {
                id: 1,
                name: 'Book',
                bets: [
                    {
                        id: 1,
                        name: 'Match Winner',
                        values: [
                            { value: 'Home', odd: 2.0, handicap: null },
                            { value: 'Draw', odd: 3.4, handicap: null },
                            { value: 'Away', odd: 4.2, handicap: null },
                        ],
                    },
                ],
            },
        ];
        const row = matchRow('match-odds', 'af-9001') as unknown as MatchRow;

        const analysis = await analyseMatch(row, 'test-deepseek-key', { bookmakers });

        expect(analysis.noPick).toBe(undefined);
        expect(analysis.proposal.source).toBe('odds-fallback');
        const probability = analysis.proposal.probability ?? 0;
        expect(probability > 0).toBe(true);
        expect(probability <= 100).toBe(true);
        const pickOdds = analysis.proposal.pickOdds ?? 0;
        expect(pickOdds > 1).toBe(true);
        expect(analysis.proposal.reasoning.some((line) => line.toLowerCase().includes('odds fallback'))).toBe(true);
        expect(analysis.proposal.reasoning.some((line) => line.toLowerCase().includes('ai analysis did not produce'))).toBe(true);
    });

    it('passes the external prediction to every prompt as one evidence-only line', async () => {
        process.env.DEEPSEEK_API_KEY = 'test-deepseek-key';
        delete process.env.API_FOOTBALL_KEY;

        const bodies: string[] = [];
        globalThis.fetch = (async (
            input: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1],
        ) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('api.deepseek.com')) {
                bodies.push(typeof init?.body === 'string' ? init.body : '');
                return new Response(JSON.stringify({ choices: [{ message: { content: VALID_ANALYST_CONTENT } }] }), { status: 200 });
            }
            throw new Error(`unexpected fetch ${url}`);
        }) as typeof fetch;

        const prediction: ApiFixturePrediction = {
            advice: 'Home win',
            underOver: '-2.5',
            expectedGoals: { home: 1.6, away: 0.9 },
            percent: { home: 55, draw: 25, away: 20 },
        };
        const summary = externalPredictionSummary(prediction);
        const row = matchRow('match-external', 'af-9100') as unknown as MatchRow;

        // Both the analyst and verifier prompts see the line, and neither
        // publishes it as our pick.
        const analysis = await analyseMatch(row, 'test-deepseek-key', { bookmakers: null, prediction });

        expect(bodies.length).toBeGreaterThanOrEqual(2);
        for (const body of bodies) {
            expect(body.split('externalData:').length - 1).toBe(1);
            expect(body).toContain('API-Football says: advice Home win');
            expect(body).toContain('under 2.5 goals');
            expect(body).toContain('expected goals 1.6-0.9');
        }
        expect(analysis.proposal.externalPrediction).toBe(summary);
        expect(analysis.proposal.suggestedBet).not.toBe('Home win');
    });
});

// ---------------------------------------------------------------------------
// Admin move / replace
// ---------------------------------------------------------------------------

describe('adjustAnalysisPick', () => {
    function adminStore(): { store: MockStore; free: Recommendation[]; vip: Recommendation[]; paid: Recommendation[] } {
        const free = [
            recommendation('f1', 'free', { fitScore: 50 }),
            recommendation('f2', 'free', { fitScore: 40 }),
            recommendation('f3', 'free', { fitScore: 30 }),
        ];
        const vip = [
            recommendation('v1', 'vip', { fitScore: 10 }),
            recommendation('v2', 'vip', { fitScore: 20 }),
            recommendation('v3', 'vip', { fitScore: 30 }),
        ];
        const paid = [
            recommendation('p1', 'paid'),
            recommendation('p2', 'paid'),
            recommendation('p3', 'paid'),
            recommendation('p4', 'paid'),
        ];
        const store = emptyStore();
        store.analysis_results.push(analysisRow('admin-1', [], 'verified', { free, vip, paid }));
        return { store, free, vip, paid };
    }

    it('moves a pick into a full tier by swapping its lowest-fit pick back', async () => {
        const { store } = adminStore();
        const db = createMockDb(store);

        const result = await adjustAnalysisPick(db, {
            resultId: 'admin-1',
            matchId: 'f1',
            action: 'move',
            targetTier: 'vip',
        });

        expect(result.from).toBe('free');
        expect(result.to).toBe('vip');
        expect(result.swappedMatchId).toBe('v1');
        expect(result.free).toHaveLength(3);
        expect(result.vip).toHaveLength(3);
        expect(result.paid).toHaveLength(4);
        expect(result.vip.map((rec) => rec.matchId)).toContain('f1');
        expect(result.free.map((rec) => rec.matchId)).toContain('v1');
        expect(new Set([...result.free, ...result.vip, ...result.paid].map((rec) => rec.matchId)).size).toBe(10);
    });

    it('replaces a pick with the match second-best candidate', async () => {
        const current = recommendation('r1', 'free', {
            market: 'btts',
            selection: 'yes',
            line: null,
            probability: 70,
            pickOdds: 1.5,
            pick: 'BTTS Yes',
            confidence: 70,
        });
        const better: StoredCandidatePick = {
            market: 'double_chance',
            selection: '1X',
            line: null,
            pick: 'Double Chance 1X',
            suggestedBet: 'Double Chance 1X',
            confidence: 85,
            risk: 'low',
            reasoning: ['safe', 'stable', 'value'],
            sources: [],
            probability: 85,
            pickOdds: 1.5,
        };
        current.alternatives = [better];
        const store = emptyStore();
        store.analysis_results.push(analysisRow('admin-2', [], 'verified', { free: [current], vip: [], paid: [] }));
        const db = createMockDb(store);

        const result = await adjustAnalysisPick(db, {
            resultId: 'admin-2',
            matchId: 'r1',
            action: 'replace',
        });

        expect(result.free).toHaveLength(1);
        expect(result.free[0]?.matchId).toBe('r1');
        expect(result.free[0]?.pick).toBe('Double Chance 1X');
        expect(result.free[0]?.market).toBe('double_chance');
        expect(result.free[0]?.probability).toBe(85);
    });

    it('refuses to change an approved analysis', async () => {
        const { store } = adminStore();
        store.analysis_results[0]!.status = 'approved';
        const db = createMockDb(store);

        let failure: unknown = null;
        try {
            await adjustAnalysisPick(db, {
                resultId: 'admin-1',
                matchId: 'f1',
                action: 'move',
                targetTier: 'vip',
            });
        } catch (error) {
            failure = error;
        }
        expect(failure instanceof Error).toBe(true);
        expect(failure instanceof Error ? failure.message : '').toContain('Approved analysis');
    });
});

// ---------------------------------------------------------------------------
// Approve
// ---------------------------------------------------------------------------

describe('approveAnalysis quota publication', () => {
    it('publishes all tiers, verifies the row writes and leaves unrelated rows untouched', async () => {
        const store = emptyStore();
        store.matches.push(
            matchRow('m-free', 'af-7001'),
            matchRow('m-vip', 'af-7002'),
            matchRow('m-paid', 'af-7003'),
        );
        const untouched = matchRow('m-old', 'af-7004');
        untouched.tier = 'vip';
        untouched.ai_prediction = { prediction: 'Old pick', confidence: 55, reasoning: ['old'], suggestedBet: 'Old bet', generatedAt: '2020-01-01T00:00:00.000Z' };
        store.matches.push(untouched);

        store.analysis_results.push(analysisRow('approve-1', [], 'verified', {
            free: [recommendation('af-7001', 'free', { forced: true, forcedReason: 'forced free', source: 'ai', probability: 76, pickOdds: 1.5 })],
            vip: [recommendation('af-7002', 'vip', { source: 'ai', probability: 68, pickOdds: 2.1 })],
            paid: [recommendation('af-7003', 'paid', { source: 'odds-fallback', probability: 52, pickOdds: 2.8 })],
        }));
        const db = createMockDb(store);

        const report = await approveAnalysis(db, { resultId: 'approve-1', approvedBy: 'admin' });

        expect(report.success).toBe(true);
        expect(report.verified).toBe(true);
        expect(report.applied).toBe(3);
        expect(report.errors).toEqual([]);

        expect(store.matches.find((row) => row.id === 'm-free')?.tier).toBe('free');
        expect(store.matches.find((row) => row.id === 'm-vip')?.tier).toBe('vip');
        expect(store.matches.find((row) => row.id === 'm-paid')?.tier).toBe('paid');

        const freePrediction = store.matches.find((row) => row.id === 'm-free')?.ai_prediction as Record<string, unknown>;
        expect(freePrediction.forced).toBe(true);
        expect(freePrediction.forced_reason).toBe('forced free');
        expect(freePrediction.probability).toBe(76);
        const paidPrediction = store.matches.find((row) => row.id === 'm-paid')?.ai_prediction as Record<string, unknown>;
        expect(paidPrediction.source).toBe('odds-fallback');

        // An unselected row keeps its previous tier and prediction.
        expect(untouched.tier).toBe('vip');
        expect((untouched.ai_prediction as Record<string, unknown>).prediction).toBe('Old pick');

        expect(store.analysis_results[0]?.status).toBe('approved');
    });

    it('reports verified=false when a match row is not written', async () => {
        const store = emptyStore();
        store.matches.push(matchRow('m1', 'af-6001'));
        store.analysis_results.push(analysisRow('approve-2', [], 'verified', {
            free: [recommendation('af-6001', 'free')],
            vip: [],
            paid: [],
        }));
        const db = {
            from: (name: string) => ({
                select: () => new MockQuery(name, store, 'select'),
                update: (values: MockRow) => {
                    if (name === 'matches') {
                        return { eq: () => Promise.resolve({ data: [], error: { message: 'write failed' }, count: 0 }) };
                    }
                    return new MockQuery(name, store, 'update', values);
                },
            }),
        } as unknown as SupabaseClient;

        const report = await approveAnalysis(db, { resultId: 'approve-2', approvedBy: 'admin' });
        expect(report.success).toBe(false);
        expect(report.verified).toBe(false);
        expect(report.applied).toBe(0);
        expect(report.errors[0]?.reason).toContain('write failed');
    });
});
