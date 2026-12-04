import { describe, expect, it } from 'bun:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
    approveAnalysis,
    republishApprovedResults,
    type AnalysisResultRow,
    type Recommendation,
} from '../lib/db/analysis';
import {
    EXCLUDE_UNPUBLISHED_PICKS_FILTER,
    getByDate,
    getById,
    getByTypeAndDate,
} from '../lib/db/matches';
import { getMembershipStatus } from '../lib/db/tokens';
import { normalizeAiPrediction } from '../../mobile/src/utils/matchData';

type MockRow = Record<string, unknown>;

interface MockTables {
    matches: MockRow[];
    analysis_results: MockRow[];
    access_tokens: MockRow[];
    membership_requests: MockRow[];
    purchases: MockRow[];
}

type MockTable = keyof MockTables;

interface QueryResult {
    data: MockRow[] | MockRow | null;
    error: { message: string } | null;
    count?: number;
}

interface Filter {
    column: string;
    op: 'eq' | 'or';
    value: unknown;
}

/** Split a PostgREST expression on top-level commas only (parentheses are
 * nested in `not.and(...,or(...))`). */
function splitTopLevel(input: string, separator: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (char === '(') depth++;
        else if (char === ')') depth--;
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
    const regex = new RegExp(`^${escaped}$`, 'i');
    return regex.test(value);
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
        if (filter.op === 'eq') return row[filter.column] === filter.value;
        return splitTopLevel(String(filter.value), ',').some((term) => evalTerm(row, term));
    });
}

/** A thenable fluent builder implementing only the PostgREST operations the
 * publishing pipeline uses. Reads and writes go against the same in-memory
 * tables, and update() reports the exact number of matched rows. */
class MockQuery implements PromiseLike<QueryResult> {
    private readonly filters: Filter[] = [];
    private orderColumn: string | null = null;
    private orderAscending = true;
    private rowLimit: number | null = null;
    private singleRow = false;

    constructor(
        private readonly table: MockTable,
        private readonly store: MockTables,
        private readonly mode: 'select' | 'update',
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

    private execute(): QueryResult {
        const rows = (this.store[this.table] ?? []).filter((row) => passesFilters(row, this.filters));
        if (this.mode === 'update') {
            for (const row of rows) {
                Object.assign(row, this.values ?? {});
            }
            return { data: rows, error: null, count: rows.length };
        }
        if (this.orderColumn) {
            const column = this.orderColumn;
            const direction = this.orderAscending ? 1 : -1;
            rows.sort((a, b) => {
                const left = String(a[column] ?? '');
                const right = String(b[column] ?? '');
                return left < right ? -direction : left > right ? direction : 0;
            });
        }
        const limited = this.rowLimit === null ? rows : rows.slice(0, this.rowLimit);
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

function createMockDb(store: MockTables): SupabaseClient {
    const table = (name: MockTable) => ({
        select: () => new MockQuery(name, store, 'select'),
        update: (values: MockRow) => new MockQuery(name, store, 'update', values),
    });
    return { from: (name: string) => table(name as MockTable) } as unknown as SupabaseClient;
}

function futureKickoff(dayKey: string): string {
    const endOfDay = Date.parse(`${dayKey}T23:59:00Z`);
    return new Date(Math.max(Date.now() + 3_600_000, endOfDay)).toISOString();
}

function makeMatchRow(id: string, externalId: string, tier: string | null, matchDate: string): MockRow {
    return {
        id,
        external_id: externalId,
        home_team: `Home ${id.slice(-4)}`,
        away_team: `Away ${id.slice(-4)}`,
        league: 'Test League',
        kickoff: futureKickoff(matchDate),
        score: '',
        status: 'Scheduled',
        result: null,
        tier,
        odds: null,
        trending: false,
        is_history: false,
        match_date: matchDate,
        ai_prediction: null,
        details: {},
    };
}

function makeRecommendation(matchId: string, tier: 'free' | 'vip' | 'paid'): Recommendation {
    return {
        matchId,
        homeTeam: `Home ${matchId.slice(-4)}`,
        awayTeam: `Away ${matchId.slice(-4)}`,
        league: 'Test League',
        timestamp: futureKickoff(new Date().toISOString().slice(0, 10)),
        recommendedType: tier,
        confidence: 78,
        reasoning: ['Strong home form', 'Clean sheet run'],
        suggestedBet: 'Home Win',
        keyStats: ['6 wins in last 8'],
        riskLevel: 'low',
        risk: 'low',
        sources: ['https://example.com/form', 'https://example.com/lineups'],
        pick: 'Home Win',
    };
}

function makeAnalysisRow(
    id: string,
    date: string,
    recommendations: { free: Recommendation[]; vip: Recommendation[]; paid: Recommendation[] },
): MockRow {
    const row: MockAnalysisRow = {
        id,
        date,
        analysis_type: 'daily',
        status: 'verified',
        free_recommendations: recommendations.free,
        paid_recommendations: recommendations.paid,
        vip_recommendations: recommendations.vip,
        proposals: [],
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
    return row as unknown as MockRow;
}

type MockAnalysisRow = Omit<AnalysisResultRow, 'free_recommendations' | 'paid_recommendations' | 'vip_recommendations'> & {
    free_recommendations: Recommendation[];
    paid_recommendations: Recommendation[];
    vip_recommendations: Recommendation[];
};

const APP_OPTIONS = { excludeUnpublishedPicks: true, excludeVoid: true };

describe('AI analysis publishing pipeline', () => {
    it('sends a syntactically valid unpublished-picks filter to Supabase', () => {
        let depth = 0;
        for (const char of EXCLUDE_UNPUBLISHED_PICKS_FILTER) {
            if (char === '(') depth++;
            if (char === ')') depth--;
            expect(depth >= 0).toBe(true);
        }
        expect(depth).toBe(0);
    });

    it('approves a split and the app routes and mobile mapper keep tier + prediction for today and tomorrow', async () => {
        const today = new Date().toISOString().slice(0, 10);
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const rows: MockRow[] = [];
        const analyses: MockRow[] = [];
        const freeToday = makeMatchRow('00000000-0000-4000-8000-000000000001', 'af-1001', 'unassigned', today);
        const vipToday = makeMatchRow('00000000-0000-4000-8000-000000000002', 'af-1002', 'unassigned', today);
        const paidToday = makeMatchRow('00000000-0000-4000-8000-000000000003', 'af-1003', 'unassigned', today);
        const freeTomorrow = makeMatchRow('00000000-0000-4000-8000-000000000004', 'af-1004', 'unassigned', tomorrow);
        const vipTomorrow = makeMatchRow('00000000-0000-4000-8000-000000000005', 'af-1005', 'unassigned', tomorrow);
        const paidTomorrow = makeMatchRow('00000000-0000-4000-8000-000000000006', 'af-1006', 'unassigned', tomorrow);
        rows.push(freeToday, vipToday, paidToday, freeTomorrow, vipTomorrow, paidTomorrow);
        analyses.push(
            makeAnalysisRow('11111111-1111-4111-8111-111111111111', today, {
                free: [makeRecommendation('af-1001', 'free')],
                vip: [makeRecommendation('af-1002', 'vip')],
                paid: [makeRecommendation('af-1003', 'paid')],
            }),
            makeAnalysisRow('22222222-2222-4222-8222-222222222222', tomorrow, {
                free: [makeRecommendation('af-1004', 'free')],
                vip: [makeRecommendation('af-1005', 'vip')],
                paid: [makeRecommendation('af-1006', 'paid')],
            }),
        );
        const db = createMockDb({
            matches: rows,
            analysis_results: analyses,
            access_tokens: [],
            membership_requests: [],
            purchases: [],
        });

        for (const resultId of [
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
        ]) {
            const report = await approveAnalysis(db, { resultId, approvedBy: 'admin' });
            expect(report.applied).toBe(3);
            expect(report.skipped).toEqual([]);
            expect(report.success).toBe(true);
        }

        // Re-publishing an already approved split is a no-op: it neither
        // changes the stored timestamp nor reports a fresh publication.
        const republished = await republishApprovedResults(db, { date: today });
        expect(republished.success).toBe(true);
        expect(republished.applied).toBe(0);
        expect(republished.report.every((entry) => entry.status === 'skipped')).toBe(true);
        const generatedAt = (await getById(db, 'af-1001', APP_OPTIONS))?.aiPrediction?.generatedAt;
        await republishApprovedResults(db, { date: today });
        expect((await getById(db, 'af-1001', APP_OPTIONS))?.aiPrediction?.generatedAt).toBe(generatedAt);

        for (const date of [today, tomorrow]) {
            const byDate = await getByDate(db, date, APP_OPTIONS);
            expect(byDate).toHaveLength(3);
            for (const tier of ['free', 'vip', 'paid'] as const) {
                const byTier = await getByTypeAndDate(db, tier, date, 100, APP_OPTIONS);
                expect(byTier).toHaveLength(1);
                expect(byTier[0]?.matchType).toBe(tier);
                expect(byTier[0]?.aiPrediction?.pick).toBe('Home Win');
                expect(byTier[0]?.aiPrediction?.confidence).toBe(78);
                expect(byTier[0]?.aiPrediction?.sources).toHaveLength(2);
                expect(byTier[0]?.aiPrediction?.reasoning).toHaveLength(2);
                expect(byTier[0]?.aiPrediction?.risk).toBe('low');
                expect(byTier[0]?.aiPrediction?.generatedAt).toBeTruthy();
            }
        }

        // The per-id route used by the match detail screen sees the same row.
        const byId = await getById(db, 'af-1002', APP_OPTIONS);
        expect(byId?.matchType).toBe('vip');

        // The mobile mapper accepts the published prediction without dropping
        // the fields the detail page renders.
        const normalized = normalizeAiPrediction(byId?.aiPrediction);
        expect(normalized?.pick).toBe('Home Win');
        expect(normalized?.confidence).toBe(78);
        expect(normalized?.risk).toBe('low');
        expect(normalized?.sources).toEqual(['https://example.com/form', 'https://example.com/lineups']);
        expect(normalized?.reasoning).toEqual(['Strong home form', 'Clean sheet run']);

        // If a published row is reverted, re-publish restores it from the
        // stored approved split.
        freeToday.tier = 'unassigned';
        freeToday.ai_prediction = null;
        const restored = await republishApprovedResults(db, { date: today });
        expect(restored.applied).toBe(1);
        expect(freeToday.tier).toBe('free');
    });

    it('keeps free public and serves vip/paid by tier for UUID and legacy device ids', async () => {
        const date = new Date().toISOString().slice(0, 10);
        const uuid = '33333333-3333-4333-8333-333333333333';
        const legacy = 'com.khanblair.trophygames_v1';
        const rows = [
            makeMatchRow('44444444-4444-4444-8444-444444444441', 'af-2001', 'free', date),
            makeMatchRow('44444444-4444-4444-8444-444444444442', 'af-2002', 'vip', date),
            makeMatchRow('44444444-4444-4444-8444-444444444443', 'af-2003', 'paid', date),
        ];
        const store: MockTables = {
            matches: rows,
            analysis_results: [],
            access_tokens: [
                {
                    id: 'token-1',
                    device_id: uuid,
                    token: 'vip-token-value',
                    type: 'vip',
                    is_active: true,
                    is_claimed: true,
                    revoked_at: null,
                    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                    match_id: null,
                    username: null,
                },
                {
                    id: 'token-2',
                    device_id: legacy,
                    token: 'paid-token-value',
                    type: 'paid',
                    is_active: true,
                    is_claimed: true,
                    revoked_at: null,
                    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                    match_id: null,
                    username: null,
                },
            ],
            membership_requests: [],
            purchases: [],
        };
        const db = createMockDb(store);
        const originalLegacyFlag = process.env.LEGACY_DEVICE_ACCESS;

        try {
            // Legacy access is deny-by-default: without an explicit opt-in the
            // shared package/version id must not receive an active tier.
            delete process.env.LEGACY_DEVICE_ACCESS;
            expect((await getMembershipStatus(db, { deviceId: uuid, type: 'vip' })).status).toBe('active');
            expect((await getMembershipStatus(db, { deviceId: legacy, type: 'paid' })).status).toBe('none');

            // The match routes are keyed by tier, not by device id: a
            // non-member still receives free, and a member receives all tiers.
            expect(await getByDate(db, date, APP_OPTIONS)).toHaveLength(3);
            expect(await getByTypeAndDate(db, 'free', date, 100, APP_OPTIONS)).toHaveLength(1);
            expect(await getByTypeAndDate(db, 'vip', date, 100, APP_OPTIONS)).toHaveLength(1);
            expect(await getByTypeAndDate(db, 'paid', date, 100, APP_OPTIONS)).toHaveLength(1);

            process.env.LEGACY_DEVICE_ACCESS = 'false';
            expect((await getMembershipStatus(db, { deviceId: uuid, type: 'vip' })).status).toBe('active');
            expect((await getMembershipStatus(db, { deviceId: legacy, type: 'paid' })).status).toBe('none');
            expect(await getByTypeAndDate(db, 'paid', date, 100, APP_OPTIONS)).toHaveLength(1);
        } finally {
            if (originalLegacyFlag === undefined) delete process.env.LEGACY_DEVICE_ACCESS;
            else process.env.LEGACY_DEVICE_ACCESS = originalLegacyFlag;
        }
    });

    it('reports a failed database write instead of claiming success', async () => {
        const date = new Date().toISOString().slice(0, 10);
        const match = makeMatchRow('55555555-5555-4555-8555-555555555551', 'af-3001', 'unassigned', date);
        const store: MockTables = {
            matches: [match],
            analysis_results: [
                makeAnalysisRow('66666666-6666-4666-8666-666666666666', date, {
                    free: [makeRecommendation('af-3001', 'free')],
                    vip: [],
                    paid: [],
                }),
            ],
            access_tokens: [],
            membership_requests: [],
            purchases: [],
        };
        const db = createMockDb(store);
        Object.assign(db, {
            from: (name: string) => ({
                select: () => new MockQuery(name as MockTable, store, 'select'),
                update: (values: MockRow) => {
                    if (name === 'matches') {
                        return {
                            eq: () => Promise.resolve({ data: [], error: { message: 'check constraint violation' }, count: 0 }),
                        };
                    }
                    return new MockQuery(name as MockTable, store, 'update', values);
                },
            }),
        });

        const report = await approveAnalysis(db, {
            resultId: '66666666-6666-4666-8666-666666666666',
            approvedBy: 'admin',
        });
        expect(report.success).toBe(false);
        expect(report.applied).toBe(0);
        expect(report.errors).toHaveLength(1);
        expect(report.errors[0]?.reason).toContain('check constraint violation');
    });

    it('merges structured fields on approve without erasing earlier ones', async () => {
        const date = new Date().toISOString().slice(0, 10);
        const legacyMatch = makeMatchRow('77777777-7777-4777-8777-777777777771', 'af-4001', 'unassigned', date);
        legacyMatch.ai_prediction = {
            prediction: 'Earlier pick',
            confidence: 60,
            reasoning: ['Earlier reason'],
            suggestedBet: 'Over 2.5 Goals',
            pick: 'Over 2.5 Goals',
            market: 'total_goals',
            selection: 'over',
            line: 2.5,
            sources: ['https://example.com/earlier'],
            generatedAt: new Date(Date.now() - 86_400_000).toISOString(),
        };
        const structuredMatch = makeMatchRow('77777777-7777-4777-8777-777777777772', 'af-4002', 'unassigned', date);
        structuredMatch.ai_prediction = {
            prediction: 'Earlier pick',
            confidence: 55,
            reasoning: ['Earlier reason'],
            suggestedBet: 'Over 2.5 Goals',
            pick: 'Over 2.5 Goals',
            market: 'total_goals',
            selection: 'over',
            line: 2.5,
            generatedAt: new Date(Date.now() - 86_400_000).toISOString(),
        };
        const legacyRec = makeRecommendation('af-4001', 'free');
        const structuredRec: Recommendation = {
            ...makeRecommendation('af-4002', 'free'),
            market: 'double_chance',
            selection: 'X2',
            line: null,
            pick: 'Double Chance X2',
            suggestedBet: 'Double Chance X2',
        };
        const store: MockTables = {
            matches: [legacyMatch, structuredMatch],
            analysis_results: [
                makeAnalysisRow('88888888-8888-4888-8888-888888888888', date, {
                    free: [legacyRec, structuredRec],
                    vip: [],
                    paid: [],
                }),
            ],
            access_tokens: [],
            membership_requests: [],
            purchases: [],
        };
        const db = createMockDb(store);

        const report = await approveAnalysis(db, {
            resultId: '88888888-8888-4888-8888-888888888888',
            approvedBy: 'admin',
        });
        expect(report.success).toBe(true);
        expect(report.applied).toBe(2);

        const legacyPrediction = legacyMatch.ai_prediction as Record<string, unknown>;
        expect(legacyPrediction.market).toBe('total_goals');
        expect(legacyPrediction.selection).toBe('over');
        expect(legacyPrediction.line).toBe(2.5);
        expect(legacyPrediction.pick).toBe('Home Win');
        expect(legacyPrediction.confidence).toBe(78);

        const structuredPrediction = structuredMatch.ai_prediction as Record<string, unknown>;
        expect(structuredPrediction.market).toBe('double_chance');
        expect(structuredPrediction.selection).toBe('X2');
        expect(structuredPrediction.line).toBeNull();

        const published = report.report.filter((entry) => entry.status === 'published');
        expect(published).toHaveLength(2);
        expect(published.map((entry) => entry.market)).toEqual(['total_goals', 'double_chance']);
    });
});
