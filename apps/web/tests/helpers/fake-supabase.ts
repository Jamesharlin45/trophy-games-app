import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '../../lib/db/dates';

/**
 * In-memory Supabase/PostgREST stand-in used by the approval/email tests.
 *
 * It deliberately rejects Date objects and non-ISO strings in filters and
 * writes on timestamptz columns with the same error Postgres returns, so a
 * regression like `.lte('send_after', new Date())` fails the test exactly as
 * it fails in production. Column types mirror supabase/setup.sql: the legacy
 * Convex-shaped date columns (access_tokens.expires_at,
 * membership_requests.requested_at, users.last_active_at, …) are **text** and
 * keep the ISO strings they already store.
 */

export type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;

const TIMESTAMPTZ_COLUMNS: Record<string, ReadonlySet<string>> = {
    matches: new Set(['kickoff']),
    leagues: new Set(['created_at']),
    access_tokens: new Set(['created_at']),
    membership_requests: new Set(['created_at']),
    users: new Set(['created_at']),
    devices: new Set(['created_at']),
    alerts: new Set(['created_at']),
    purchases: new Set(['created_at']),
    analysis_results: new Set(['created_at']),
    email_outbox: new Set(['send_after', 'sent_at', 'cancelled_at', 'created_at']),
    sync_state: new Set(['last_synced_at', 'results_synced_at']),
    team_recent_results: new Set(['fetched_at', 'expires_at']),
    goal_predictions: new Set(['created_at', 'published_at']),
    api_usage: new Set(['updated_at']),
    api_state: new Set(['paused_until', 'updated_at']),
    api_cache: new Set(['fetched_at', 'expires_at']),
    api_capabilities: new Set(['probed_at']),
    match_stats: new Set(['fetched_at']),
    match_enrichment: new Set(['fetched_at']),
};

/** PostgREST returns SQL defaults for omitted nullable columns. Without these
 * defaults an unset `sent_at` is `undefined`, which would incorrectly look like
 * a non-null timestamp to consumers written for real Supabase rows. */
const NULLABLE_COLUMNS: Record<string, ReadonlySet<string>> = {
    access_tokens: new Set(['match_id', 'expires_at', 'revoked_at', 'last_error', 'plan_id', 'duration_days', 'requested_plan_id', 'granted_by']),
    membership_requests: new Set(['resolved_at', 'issued_token', 'revoked_at', 'plan_id']),
    purchases: new Set(['plan_id']),
    email_outbox: new Set([
        'sent_at', 'cancelled_at', 'last_error', 'provider_response',
        'message_id', 'purchase_id', 'request_id', 'body_html',
    ]),
    users: new Set(['last_active_at', 'last_failed_at']),
};

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const TIMESTAMPTZ_ERROR = 'invalid input syntax for type timestamp with time zone';

export interface QueryCall {
    table: string;
    mode: 'select' | 'insert' | 'update' | 'delete' | 'upsert';
    filters: Array<{ column: string; op: string; value: unknown }>;
}

export interface ForeignKey {
    table: string;
    column: string;
    parentTable: string;
    parentColumn: string;
    constraint: string;
}

export interface FailureDetail {
    message: string;
    code?: string;
    constraint?: string;
}

export interface FakeDb {
    client: SupabaseClient;
    rows: (table: string) => Row[];
    calls: () => QueryCall[];
    failOn: (table: string, mode: QueryCall['mode'], message: string | FailureDetail) => void;
}

export interface FakeDbOptions {
    foreignKeys?: ForeignKey[];
}

interface Result {
    data: Row[] | Row | null;
    error: { message: string; code?: string; details?: string; constraint?: string } | null;
    count?: number;
}

function serialized(value: unknown): string {
    if (value instanceof Date) return value.toString();
    return String(value);
}

function timestampValueError(value: unknown): { message: string; code: string } | null {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) {
        for (const entry of value) {
            const error = timestampValueError(entry);
            if (error) return error;
        }
        return null;
    }
    const text = serialized(value);
    if (typeof value === 'string' && ISO_TIMESTAMP.test(text)) return null;
    return {
        message: `${TIMESTAMPTZ_ERROR}: "${text}"`,
        code: '22P02',
    };
}

function validateWrite(table: string, values: Row): { message: string; code: string } | null {
    const columns = TIMESTAMPTZ_COLUMNS[table];
    if (!columns) return null;
    for (const [column, value] of Object.entries(values)) {
        if (!columns.has(column)) continue;
        const error = timestampValueError(value);
        if (error) return error;
    }
    return null;
}

function compare(left: unknown, right: unknown): number {
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    const a = String(left ?? '');
    const b = String(right ?? '');
    return a < b ? -1 : a > b ? 1 : 0;
}

function coerce(raw: string): unknown {
    if (raw === 'null') return null;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
}

function likePattern(value: string, pattern: string): boolean {
    const escaped = pattern
        .split('*')
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp(`^${escaped}$`, 'i').test(value);
}

/** Split a PostgREST expression on top-level commas only. */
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

function evalTerm(row: Row, term: string): boolean {
    const trimmed = term.trim();
    if (trimmed.startsWith('or(') && trimmed.endsWith(')')) {
        return splitTopLevel(trimmed.slice(3, -1), ',').some((part) => evalTerm(row, part));
    }
    if (trimmed.startsWith('and(') && trimmed.endsWith(')')) {
        return splitTopLevel(trimmed.slice(4, -1), ',').every((part) => evalTerm(row, part));
    }
    if (trimmed.startsWith('not.and(') && trimmed.endsWith(')')) {
        return !splitTopLevel(trimmed.slice(8, -1), ',').every((part) => evalTerm(row, part));
    }
    const [column, op, ...rest] = trimmed.split('.');
    if (!column || !op) return false;
    const raw = rest.join('.');
    const value = row[column];
    switch (op) {
        case 'is':
            return raw === 'null' ? value === null || value === undefined : String(value) === raw;
        case 'eq':
            return value === coerce(raw);
        case 'neq':
            return value !== coerce(raw);
        case 'like':
            return typeof value === 'string' && likePattern(value, raw);
        default:
            throw new Error(`Fake Supabase: unsupported or() operator ${op}`);
    }
}

function matchesFilter(row: Row, filter: { column: string; op: string; value: unknown }): boolean {
    const actual = filter.column === '*' ? undefined : row[filter.column];
    switch (filter.op) {
        case 'eq':
            return actual === filter.value;
        case 'neq':
            return actual !== filter.value;
        case 'lt':
            return compare(actual, filter.value) < 0;
        case 'lte':
            return compare(actual, filter.value) <= 0;
        case 'gt':
            return compare(actual, filter.value) > 0;
        case 'gte':
            return compare(actual, filter.value) >= 0;
        case 'in':
            return Array.isArray(filter.value) && filter.value.some((entry) => entry === actual);
        case 'is':
            return filter.value === null
                ? actual === null || actual === undefined
                : actual === filter.value;
        case 'or':
            return splitTopLevel(String(filter.value), ',').some((term) => evalTerm(row, term));
        case 'not':
            return false; // set by not(); evaluated below
        case 'match': {
            const expected = (filter.value ?? {}) as Row;
            return Object.entries(expected).every(([key, value]) => row[key] === value);
        }
        default:
            throw new Error(`Fake Supabase: unsupported operator ${filter.op}`);
    }
}

class FakeQuery implements PromiseLike<Result> {
    private readonly filters: Array<{ column: string; op: string; value: unknown; negate?: boolean }> = [];
    private orderColumn: string | null = null;
    private orderAscending = true;
    private rowLimit: number | null = null;
    private rangeFrom = 0;
    private rangeTo: number | null = null;
    private singleRow = false;
    private maybeSingleRow = false;

    constructor(
        private readonly table: string,
        private readonly store: Tables,
        private readonly mode: QueryCall['mode'],
        private readonly call: QueryCall,
        private readonly values: Row | null,
        private readonly failure: FailureDetail | null,
        private readonly onResult?: (result: Result) => void,
        private readonly foreignKeys: readonly ForeignKey[] = [],
        private readonly onConflict: readonly string[] = [],
    ) {}

    private addFilter(column: string, op: string, value: unknown, negate = false): this {
        this.filters.push({ column, op, value, negate });
        this.call.filters.push({ column, op: negate ? `not.${op}` : op, value });
        return this;
    }

    eq(column: string, value: unknown): this { return this.addFilter(column, 'eq', value); }
    neq(column: string, value: unknown): this { return this.addFilter(column, 'neq', value); }
    lt(column: string, value: unknown): this { return this.addFilter(column, 'lt', value); }
    lte(column: string, value: unknown): this { return this.addFilter(column, 'lte', value); }
    gt(column: string, value: unknown): this { return this.addFilter(column, 'gt', value); }
    gte(column: string, value: unknown): this { return this.addFilter(column, 'gte', value); }
    in(column: string, value: unknown): this { return this.addFilter(column, 'in', value); }
    is(column: string, value: unknown): this { return this.addFilter(column, 'is', value); }
    or(value: string): this { return this.addFilter('*', 'or', value); }
    match(value: Row): this { return this.addFilter('*', 'match', value); }
    filter(column: string, op: string, value: unknown): this { return this.addFilter(column, op, value); }
    not(column: string, op: string, value: unknown): this { return this.addFilter(column, op, value, true); }
    order(column: string, options?: { ascending?: boolean }): this {
        this.orderColumn = column;
        this.orderAscending = options?.ascending !== false;
        return this;
    }
    limit(count: number): this { this.rowLimit = count; return this; }
    range(from: number, to: number): this { this.rangeFrom = from; this.rangeTo = to; return this; }
    single(): this { this.singleRow = true; return this; }
    maybeSingle(): this { this.maybeSingleRow = true; return this; }
    select(_columns?: string): this { return this; }

    private execute(): Result {
        if (this.failure) {
            const result: Result = { data: null, error: { ...this.failure, message: this.failure.message } };
            this.onResult?.(result);
            return result;
        }
        for (const filter of this.filters) {
            // PostgREST rejects Date objects in every filter, not only in
            // timestamptz columns.
            if (filter.value instanceof Date) {
                const result: Result = {
                    data: null,
                    error: { message: 'invalid input syntax: Date object in filter', code: '22P02' },
                };
                this.onResult?.(result);
                return result;
            }
            const columns = TIMESTAMPTZ_COLUMNS[this.table];
            if (!columns || !columns.has(filter.column)) continue;
            const error = timestampValueError(filter.value);
            if (error) {
                const result: Result = { data: null, error };
                this.onResult?.(result);
                return result;
            }
        }
        if ((this.mode === 'insert' || this.mode === 'update' || this.mode === 'upsert') && this.values) {
            const error = validateWrite(this.table, this.values);
            if (error) {
                const result: Result = { data: null, error };
                this.onResult?.(result);
                return result;
            }
        }

        const rows = this.store[this.table] ?? (this.store[this.table] = []);
        let result: Result;
        if (this.mode === 'insert' || this.mode === 'upsert') {
            const value: Row = { ...(this.values ?? {}) };
            if (TIMESTAMPTZ_COLUMNS[this.table]?.has('created_at') && value.created_at === undefined) {
                value.created_at = nowIso();
            }
            for (const column of NULLABLE_COLUMNS[this.table] ?? []) {
                if (value[column] === undefined) value[column] = null;
            }
            if (value.id === undefined) value.id = crypto.randomUUID();
            if (this.mode === 'upsert') {
                const conflictColumns = this.onConflict.length > 0 ? this.onConflict : ['id'];
                const existing = rows.find((row) =>
                    conflictColumns.every((column) => row[column] === value[column]),
                );
                if (existing) Object.assign(existing, value);
                else rows.push(value);
                result = { data: [existing ?? value], error: null };
            } else {
                rows.push(value);
                result = { data: [value], error: null };
            }
        } else {
            let matched = rows.filter((row) =>
                this.filters.every((filter) => {
                    const ok = matchesFilter(row, filter);
                    return filter.negate ? !ok : ok;
                }),
            );
            if (this.mode === 'update') {
                for (const row of matched) Object.assign(row, this.values ?? {});
                result = { data: matched, error: null, count: matched.length };
            } else if (this.mode === 'delete') {
                const removed = new Set(matched.map((row) => row.id));
                for (const fk of this.foreignKeys) {
                    if (fk.parentTable !== this.table || removed.size === 0) continue;
                    const childRows = this.store[fk.table] ?? [];
                    const blocking = childRows.find((child) =>
                        removed.has(child[fk.column]) && child[fk.column] !== null && child[fk.column] !== undefined,
                    );
                    if (blocking) {
                        const result: Result = {
                            data: null,
                            error: {
                                message: `update or delete on table "${this.table}" violates foreign key constraint "${fk.constraint}" on table "${fk.table}"`,
                                code: '23503',
                                details: `Key (${fk.parentColumn}) is still referenced from table "${fk.table}"`,
                                constraint: fk.constraint,
                            },
                        };
                        this.onResult?.(result);
                        return result;
                    }
                }
                this.store[this.table] = rows.filter((row) => !removed.has(row.id));
                result = { data: matched, error: null, count: matched.length };
            } else {
                if (this.orderColumn) {
                    const column = this.orderColumn;
                    const direction = this.orderAscending ? 1 : -1;
                    matched = matched.slice().sort((a, b) => compare(a[column], b[column]) * direction);
                }
                if (this.rangeTo !== null) matched = matched.slice(this.rangeFrom, this.rangeTo + 1);
                if (this.rowLimit !== null) matched = matched.slice(0, this.rowLimit);
                if (this.singleRow || this.maybeSingleRow) {
                    result = {
                        data: matched[0] ?? null,
                        error: this.singleRow && matched.length === 0 ? { message: 'no rows' } : null,
                    };
                } else {
                    result = { data: matched, error: null, count: matched.length };
                }
            }
        }
        this.onResult?.(result);
        return result;
    }

    then<TResult1 = Result, TResult2 = never>(
        onfulfilled?: ((value: Result) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
        return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
    }
}

export function createFakeDb(initial: Tables = {}, options: FakeDbOptions = {}): FakeDb {
    const store: Tables = {};
    for (const [table, rows] of Object.entries(initial)) {
        store[table] = rows.map((row) => ({ ...row }));
    }
    const calls: QueryCall[] = [];
    const failures = new Map<string, FailureDetail>();

    function query(
        table: string,
        mode: QueryCall['mode'],
        values: Row | null,
        onResult?: (result: Result) => void,
        onConflict?: readonly string[],
    ): FakeQuery {
        const call: QueryCall = { table, mode, filters: [] };
        calls.push(call);
        const failure = failures.get(`${table}.${mode}`) ?? null;
        return new FakeQuery(
            table,
            store,
            mode,
            call,
            values,
            failure,
            onResult,
            options.foreignKeys ?? [],
            onConflict ?? [],
        );
    }

    const client = {
        from: (table: string) => ({
            select: (_columns?: string) => query(table, 'select', null),
            insert: (values: Row | Row[]) => {
                const rows = Array.isArray(values) ? values : [values];
                return query(table, 'insert', rows[0] ?? {});
            },
            update: (values: Row) => query(table, 'update', values),
            upsert: (values: Row | Row[], options?: { onConflict?: string }) => {
                const rows = Array.isArray(values) ? values : [values];
                const onConflict = typeof options?.onConflict === 'string' && options.onConflict !== ''
                    ? options.onConflict.split(',').map((column) => column.trim())
                    : undefined;
                return query(table, 'upsert', rows[0] ?? {}, undefined, onConflict);
            },
            delete: () => query(table, 'delete', null),
        }),
    } as unknown as SupabaseClient;

    return {
        client,
        rows: (table: string) => store[table] ?? [],
        calls: () => calls,
        failOn: (table, mode, message) => {
            failures.set(`${table}.${mode}`, typeof message === 'string' ? { message } : message);
        },
    };
}
