import { describe, expect, it } from 'bun:test';
import {
    buildCleanupCsv,
    cleanupRowsForBackup,
    CleanupFailure,
    CleanupRequestError,
    deleteOldMatches,
    type CleanupScopes,
} from '../lib/db/cleanup';
import { createFakeDb, type ForeignKey, type Row } from './helpers/fake-supabase';

function utcDate(daysFromNow: number): string {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysFromNow))
        .toISOString().slice(0, 10);
}

function match(id: string, overrides: Row = {}): Row {
    return {
        id,
        external_id: `af-${Number(id.replace(/[^0-9]/g, '')) + 1}`,
        home_team: `Home ${id}`,
        away_team: `Away ${id}`,
        league: 'Test League',
        match_date: utcDate(-5),
        kickoff: `${utcDate(-5)}T18:00:00Z`,
        tier: 'unassigned',
        status: 'Scheduled',
        result: null,
        score: '',
        ...overrides,
    };
}

const foreignKeys: ForeignKey[] = [
    { table: 'analysis_results', column: 'match_id', parentTable: 'matches', parentColumn: 'id', constraint: 'analysis_results_match_id_fkey' },
    { table: 'alerts', column: 'match_id', parentTable: 'matches', parentColumn: 'id', constraint: 'alerts_match_id_fkey' },
];

async function preview(rows: Row[], date: string, scopes: CleanupScopes, mode: 'on_date' | 'before_date' = 'before_date') {
    const fake = createFakeDb({ matches: rows }, { foreignKeys });
    const result = await deleteOldMatches(fake.client, { mode, date, scopes, dryRun: true });
    return { fake, result };
}

describe('cleanup date guard', () => {
    it('never deletes today or a future date, in either mode', async () => {
        const rows = [match('m1', { match_date: utcDate(0), kickoff: `${utcDate(0)}T10:00:00Z` })];
        for (const mode of ['on_date', 'before_date'] as const) {
            const fake = createFakeDb({ matches: rows }, { foreignKeys });
            let error: unknown = null;
            try {
                await deleteOldMatches(fake.client, { mode, date: utcDate(0), scopes: ['unpublished'], dryRun: false, confirm: 'DELETE', expectedCount: 1 });
            } catch (caught) {
                error = caught;
            }
            expect(error instanceof CleanupRequestError).toBeTruthy();
            expect((error as CleanupRequestError).status).toBe(400);
            expect(fake.rows('matches').length).toBe(1);
        }
    });

    it('rejects malformed dates and empty scope lists', async () => {
        const fake = createFakeDb({}, { foreignKeys });
        let error: unknown;
        try {
            await deleteOldMatches(fake.client, { mode: 'before_date', date: '2026-02-30', scopes: ['unpublished'], dryRun: true });
        } catch (caught) {
            error = caught;
        }
        expect(error instanceof CleanupRequestError).toBe(true);
        error = undefined;
        try {
            await deleteOldMatches(fake.client, { mode: 'before_date', date: utcDate(-1), scopes: [], dryRun: true });
        } catch (caught) {
            error = caught;
        }
        expect(error instanceof CleanupRequestError).toBe(true);
    });
});

describe('cleanup modes and scopes', () => {
    const oldDate = utcDate(-5);
    const beforeDate = utcDate(-4);
    const rows = [
        match('u1'),
        match('f1', { external_id: 'af-100', tier: 'free', status: 'FT', result: 'win' }),
        match('o1', { external_id: 'af-101', tier: 'paid', status: 'Scheduled', result: null }),
        match('today', { match_date: utcDate(0), kickoff: `${utcDate(0)}T10:00:00Z` }),
    ];

    it('on_date matches only the selected date', async () => {
        const { result } = await preview(rows, oldDate, ['unpublished', 'published_finished', 'published_open'], 'on_date');
        expect(result.total).toBe(3);
        const other = await preview(rows, utcDate(-4), ['unpublished', 'published_finished', 'published_open'], 'on_date');
        expect(other.result.total).toBe(0);
    });

    it('before_date includes every earlier date', async () => {
        const rowsWithOlder = [...rows, match('older', { match_date: utcDate(-9), kickoff: `${utcDate(-9)}T10:00:00Z` })];
        const { result } = await preview(rowsWithOlder, beforeDate, ['unpublished'], 'before_date');
        expect(result.total).toBe(2); // u1 + older; f1/o1 are published
    });

    it('counts each scope separately and deletes only selected scopes', async () => {
        const all = await preview(rows, beforeDate, ['unpublished', 'published_finished', 'published_open']);
        expect(all.result.scopes.unpublished.count).toBe(1);
        expect(all.result.scopes.published_finished.count).toBe(1);
        expect(all.result.scopes.published_open.count).toBe(1);

        const fake = createFakeDb({ matches: rows }, { foreignKeys });
        const result = await deleteOldMatches(fake.client, {
            mode: 'before_date', date: beforeDate, scopes: ['published_finished'],
            dryRun: false, confirm: 'DELETE', expectedCount: 1,
        });
        expect(result.deleted).toBe(1);
        expect(fake.rows('matches').find((row) => row.id === 'f1')).toBe(undefined);
        expect(fake.rows('matches').find((row) => row.id === 'u1') !== undefined).toBe(true);
    });

    it('falls back to the UTC date of kickoff when match_date is null', async () => {
        const rowsWithNullDate = [match('null-date', { match_date: null, kickoff: `${oldDate}T23:30:00Z` })];
        const { result } = await preview(rowsWithNullDate, oldDate, ['unpublished'], 'on_date');
        expect(result.total).toBe(1);
    });

    it('explains zero results with totals, null dates and protected dates', async () => {
        const rowsForZero = [
            match('no-date', { match_date: null, kickoff: null }),
            match('today', { match_date: utcDate(0), kickoff: `${utcDate(0)}T10:00:00Z` }),
            match('future', { match_date: utcDate(2), kickoff: `${utcDate(2)}T10:00:00Z` }),
        ];
        const { result } = await preview(rowsForZero, oldDate, ['unpublished']);
        expect(result.total).toBe(0);
        expect(result.explanations.nullDateMatches).toBe(1);
        expect(result.explanations.protectedTodayFuture).toBe(2);
    });
});

describe('cleanup child rows, batching and errors', () => {
    const oldDate = utcDate(-5);
    const beforeDate = utcDate(-4);

    it('deletes children before parents and reports real per-table counts', async () => {
        const rows = [match('m1', { match_date: oldDate, kickoff: `${oldDate}T10:00:00Z` })];
        const fake = createFakeDb({
            matches: rows,
            analysis_results: [{ id: 'ar1', match_id: 'm1', convex_id: 'ar1', convex_created_at: '', date: oldDate, analysis_type: 'daily', status: 'pending', free_recommendations: [], paid_recommendations: [], vip_recommendations: [], generated_at: '', model: '' }],
            alerts: [{ id: 'a1', match_id: 'm1', convex_id: 'a1', convex_created_at: '', device_id: 'd1', title: 't', body: 'b' }],
            access_tokens: [{ id: 't1', match_id: 'm1', convex_id: 't1', convex_created_at: '', token: 'not-in-csv', type: 'vip', device_id: 'd1', is_active: true, is_claimed: false }],
        }, { foreignKeys });
        const result = await deleteOldMatches(fake.client, {
            mode: 'before_date', date: beforeDate, scopes: ['unpublished'],
            dryRun: false, confirm: 'DELETE', expectedCount: 1,
        });
        expect(result.deleted).toBe(1);
        expect(result.remaining).toBe(0);
        expect(result.childCounts.analysis_results).toBe(1);
        expect(result.childCounts.alerts).toBe(1);
        expect(result.childCounts.access_tokens).toBe(1);
        expect(fake.rows('matches').length).toBe(0);
        const deletes = fake.calls().filter((call) => call.mode === 'delete').map((call) => call.table);
        expect(deletes.indexOf('alerts') < deletes.indexOf('matches')).toBe(true);
        expect(deletes.indexOf('access_tokens') < deletes.indexOf('matches')).toBe(true);
    });

    it('deletes at most 300 rows per request and reports the remainder', async () => {
        const rows = Array.from({ length: 350 }, (_, index) =>
            match(`m${index}`, { match_date: oldDate, kickoff: `${oldDate}T10:00:00Z` }));
        const fake = createFakeDb({ matches: rows }, { foreignKeys });
        const first = await deleteOldMatches(fake.client, {
            mode: 'before_date', date: beforeDate, scopes: ['unpublished'],
            dryRun: false, confirm: 'DELETE', expectedCount: 350, limit: 1000,
        });
        expect(first.deleted).toBe(300);
        expect(first.remaining).toBe(50);
        const second = await deleteOldMatches(fake.client, {
            mode: 'before_date', date: beforeDate, scopes: ['unpublished'],
            dryRun: false, confirm: 'DELETE', expectedCount: 50,
        });
        expect(second.deleted).toBe(50);
        expect(second.remaining).toBe(0);
        expect(fake.rows('matches').length).toBe(0);
    });

    it('returns the real Postgres code and constraint name on failure', async () => {
        const rows = [match('m1', { match_date: oldDate, kickoff: `${oldDate}T10:00:00Z` })];
        const fake = createFakeDb({ matches: rows }, { foreignKeys });
        fake.failOn('alerts', 'delete', {
            message: 'permission denied for table alerts', code: '42501', constraint: 'alerts_owner_check',
        });
        let error: unknown = null;
        try {
            await deleteOldMatches(fake.client, {
                mode: 'before_date', date: beforeDate, scopes: ['unpublished'],
                dryRun: false, confirm: 'DELETE', expectedCount: 1,
            });
        } catch (caught) {
            error = caught;
        }
        expect(error instanceof CleanupFailure).toBeTruthy();
        const detail = (error as CleanupFailure).detail;
        expect(detail.step).toBe('children');
        expect(detail.table).toBe('alerts');
        expect(detail.code).toBe('42501');
        expect(detail.constraint).toBe('alerts_owner_check');
        expect(fake.rows('matches').length).toBe(1); // no parent deleted after child failure
    });

    it('surfaces a foreign-key violation if a child row cannot be removed', async () => {
        const rows = [match('m1', { match_date: oldDate, kickoff: `${oldDate}T10:00:00Z` })];
        const fake = createFakeDb({
            matches: rows,
            alerts: [{ id: 'a1', match_id: 'm1', convex_id: 'a1', convex_created_at: '', device_id: 'd1', title: 't', body: 'b' }],
        }, { foreignKeys });
        fake.failOn('alerts', 'delete', { message: 'blocked by policy', code: '42501' });
        let error: unknown;
        try {
            await deleteOldMatches(fake.client, {
                mode: 'before_date', date: beforeDate, scopes: ['unpublished'],
                dryRun: false, confirm: 'DELETE', expectedCount: 1,
            });
        } catch (caught) {
            error = caught;
        }
        expect(error instanceof CleanupFailure).toBe(true);
    });
});

describe('cleanup backup CSV', () => {
    it('contains only public match fields, never tokens', async () => {
        const fake = createFakeDb({
            matches: [match('m1', { external_id: 'af-7' })],
            access_tokens: [{ id: 't1', match_id: 'af-7', token: 'super-secret-token-value' }],
        }, { foreignKeys });
        const rows = await cleanupRowsForBackup(fake.client, {
            mode: 'before_date', date: utcDate(-1), scopes: ['unpublished'], dryRun: true,
        });
        const csv = buildCleanupCsv(rows);
        expect(csv).toContain('"Home m1"');
        expect(csv).toContain('"af-7"');
        expect(csv).not.toContain('super-secret-token-value');
        expect(csv.split('\n')[0]).not.toContain('token');
    });
});
