/**
 * Central API-Football gateway.
 *
 * This is the only module in apps/web allowed to call
 * https://v3.football.api-sports.io. Every caller goes through `hubGet`, which
 * enforces, in order:
 *
 *   1. the environment kill switch and the admin kill switch;
 *   2. a persisted suspension pause (until the next 00:00 UTC);
 *   3. a hard daily cap (`API_FOOTBALL_DAILY_CAP`, default 80) counted in
 *      `api_usage` with per-feature daily shares;
 *   4. the provider's own `x-ratelimit-requests-remaining` when it is stricter;
 *   5. a serialised per-minute throttle (`API_FOOTBALL_RPM`, default 10);
 *   6. a cache-first read from `api_cache`, with single-flight de-duplication
 *      and negative caching of empty responses.
 *
 * Failed attempts are counted too: the usage row is claimed before the HTTP
 * request, so an API failure still consumes the daily budget. When the cap is
 * reached no request is made and a typed `BudgetExhausted` error is thrown.
 *
 * Keys are read through `getApiFootballKey` only and are never logged or
 * returned in error messages.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createDb } from './db/client';
import { toIso } from './db/dates';
import { ApiFootballError, getApiFootballKey } from './api-football-key';
import {
    collectApiFootballErrors,
    type ApiFootballEnvelope,
} from './api-football-parse';

export const API_FOOTBALL_HOST = 'https://v3.football.api-sports.io';

export const API_FOOTBALL_FEATURES = [
    'settlement',
    'published-tips',
    'analysis',
    'goals',
    'other',
] as const;

export type ApiFootballFeature = (typeof API_FOOTBALL_FEATURES)[number];

/**
 * Endpoint-level switches requested on the API Budget card. They gate the two
 * enrichment endpoints without changing the fixed daily shares: settlement
 * keeps its 30% share, predictions and odds stop being requested entirely.
 */
export const API_FOOTBALL_SWITCHES = ['predictions', 'odds'] as const;

export type ApiFootballSwitchKey = (typeof API_FOOTBALL_SWITCHES)[number];

export const SWITCH_LABELS: Record<ApiFootballSwitchKey, string> = {
    predictions: 'Predictions',
    odds: 'Odds',
};

/**
 * Fixed daily shares. Goals Predictor (10%) plus everything else (5%) is the
 * required 15%; settlement and published-tip data are protected at 30% each.
 */
export const FEATURE_BASE_SHARES: Record<ApiFootballFeature, number> = {
    settlement: 30,
    'published-tips': 30,
    analysis: 25,
    goals: 10,
    other: 5,
};

export const FEATURE_LABELS: Record<ApiFootballFeature, string> = {
    settlement: 'Settlement',
    'published-tips': 'Published-tip data',
    analysis: 'Analysis / predictions',
    goals: 'Goals Predictor',
    other: 'Other',
};

/** Cache lifetimes required by the hub specification. */
export const API_CACHE_TTL = {
    fixturesByDate: 3 * 60 * 60 * 1000,
    teamRecentResults: 24 * 60 * 60 * 1000,
    predictions: 12 * 60 * 60 * 1000,
    odds: 3 * 60 * 60 * 1000,
    injuries: 6 * 60 * 60 * 1000,
    headToHead: 7 * 24 * 60 * 60 * 1000,
    teamSearch: 7 * 24 * 60 * 60 * 1000,
    status: 5 * 60 * 1000,
} as const;

export type BudgetBlockReason =
    | 'daily-cap'
    | 'feature-share'
    | 'provider-remaining'
    | 'paused'
    | 'disabled'
    | 'feature-disabled'
    | 'endpoint-disabled';

/** Typed refusal thrown before any API call is made. */
export class BudgetExhausted extends Error {
    readonly reason: BudgetBlockReason;

    constructor(reason: BudgetBlockReason, message: string) {
        super(message);
        this.name = 'BudgetExhausted';
        this.reason = reason;
    }
}

/** Thrown by the admin resume action while a provider suspension is active. */
export class ResumeRefusedError extends Error {
    readonly pausedUntil: string;

    constructor(message: string, pausedUntil: string) {
        super(message);
        this.name = 'ResumeRefusedError';
        this.pausedUntil = pausedUntil;
    }
}

export interface HubSettings {
    features?: Partial<Record<ApiFootballFeature, boolean>>;
    /** Endpoint switches for /predictions and /odds. */
    endpoints?: Partial<Record<ApiFootballSwitchKey, boolean>>;
}

export interface ApiFootballHubError {
    at: string;
    feature: ApiFootballFeature | 'admin';
    endpoint: string;
    status: number | null;
    message: string;
}

export interface ApiFootballState {
    disabled: boolean;
    pausedUntil: string | null;
    pausedReason: string | null;
    providerRemaining: number | null;
    /** UTC day the provider remaining belongs to. */
    providerDay: string | null;
    settings: HubSettings;
    recentErrors: ApiFootballHubError[];
}

export interface FeatureBudget {
    feature: ApiFootballFeature;
    label: string;
    share: number;
    cap: number;
    used: number;
    enabled: boolean;
}

/** Per-endpoint switch plus today's spend on that endpoint. */
export interface ApiFootballSwitchSnapshot {
    key: ApiFootballSwitchKey;
    label: string;
    enabled: boolean;
    /** Requests attempted today for this endpoint. */
    used: number;
}

export interface ApiFootballBudgetSnapshot {
    day: string;
    /** Server time used for this snapshot, for pause/expiry comparisons. */
    now: string;
    cap: number;
    used: number;
    remaining: number;
    providerRemaining: number | null;
    /** The stricter of our own remaining and the provider's remaining. */
    effectiveRemaining: number;
    state: ApiFootballState;
    providerPaused: boolean;
    features: FeatureBudget[];
    switches: ApiFootballSwitchSnapshot[];
    rpm: number;
}

export interface ApiFootballCapabilities {
    probedAt: string | null;
    plan: string | null;
    active: boolean | null;
    requestsToday: number | null;
    dailyLimit: number | null;
    fixturesByDate: boolean | null;
    fixturesByIds: boolean | null;
    lastParameter: boolean | null;
    predictions: boolean | null;
    odds: boolean | null;
    details: Record<string, unknown>;
    errors: string[];
}

export interface HubResult<T> {
    body: ApiFootballEnvelope<T>;
    fromCache: boolean;
    remaining: number | null;
    fetchedAt: string;
}

export interface HubGetOptions {
    feature: ApiFootballFeature;
    /** API path without the leading slash, e.g. "fixtures". */
    endpoint: string;
    query?: Record<string, string | number | undefined>;
    /** Cache-first read/write. Omit for uncached calls (e.g. probes). */
    cache?: { key: string; ttlMs: number };
    /** Omit to let the hub create its own Supabase client. */
    db?: SupabaseClient | null;
    now?: Date;
    /** Test override; production always waits at least 15 seconds. */
    retryDelayMs?: number;
    /** Set false to disable the single per-minute retry. */
    retryOnRateLimit?: boolean;
}

interface StateRow {
    id?: number;
    paused_until?: string | null;
    paused_reason?: string | null;
    disabled?: boolean | null;
    provider_remaining?: number | null;
    provider_day?: string | null;
    settings?: unknown;
    recent_errors?: unknown;
    updated_at?: string | null;
}

interface UsageRow {
    day?: string;
    feature?: string;
    endpoint?: string;
    status?: string;
    count?: number | null;
}

interface CacheRow {
    key?: string;
    payload?: unknown;
    fetched_at?: string;
    expires_at?: string;
    empty?: boolean | null;
}

interface CapabilityRow {
    id?: string;
    probed_at?: string | null;
    plan?: string | null;
    active?: boolean | null;
    requests_today?: number | null;
    daily_limit?: number | null;
    fixtures_by_date?: boolean | null;
    fixtures_by_ids?: boolean | null;
    last_parameter?: boolean | null;
    predictions?: boolean | null;
    odds?: boolean | null;
    details?: unknown;
    errors?: unknown;
}

interface MemoryUsage {
    day: string;
    total: number;
    byFeature: Record<ApiFootballFeature, number>;
    byKey: Map<string, number>;
}

interface MemoryCacheEntry {
    payload: unknown;
    fetchedAt: string;
    expiresAt: number;
    empty: boolean;
}

const DEFAULT_DAILY_CAP = 80;
const DEFAULT_RPM = 10;
const PRODUCTION_RETRY_DELAY_MS = 15_000;

const memoryState: ApiFootballState = {
    disabled: false,
    pausedUntil: null,
    pausedReason: null,
    providerRemaining: null,
    providerDay: null,
    settings: {},
    recentErrors: [],
};

let memoryUsage: MemoryUsage = emptyMemoryUsage();
const memoryCache = new Map<string, MemoryCacheEntry>();
const inflight = new Map<string, Promise<unknown>>();
let lastPersistedRemaining: number | null = null;
let lastPersistedProviderDay: string | null = null;

let throttleTail: Promise<void> = Promise.resolve();
let lastRequestStartedAt = 0;

function emptyMemoryUsage(): MemoryUsage {
    return {
        day: '',
        total: 0,
        byFeature: { settlement: 0, 'published-tips': 0, analysis: 0, goals: 0, other: 0 },
        byKey: new Map<string, number>(),
    };
}

function envInt(name: string, fallback: number, min: number, max: number): number {
    const raw = process.env[name];
    if (raw === undefined) return fallback;
    const parsed = Number(raw.trim());
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function getDailyCap(): number {
    return envInt('API_FOOTBALL_DAILY_CAP', DEFAULT_DAILY_CAP, 1, 100_000);
}

export function getRequestsPerMinute(): number {
    return envInt('API_FOOTBALL_RPM', DEFAULT_RPM, 1, 6000);
}

export function isApiFootballDisabledByEnv(): boolean {
    const raw = process.env.API_FOOTBALL_DISABLED;
    return raw !== undefined && raw.trim().toLowerCase() === 'true';
}

function utcDay(now: Date): string {
    return toIso(now).slice(0, 10);
}

function nextUtcMidnight(now: Date): string {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
    ).toISOString();
}

function parseRemainingHeader(value: string | null): number | null {
    if (value === null) return null;
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Provider remaining as last observed today (null until a header is seen). */
export function getRateLimitRemaining(): number | null {
    return memoryState.providerRemaining;
}

/**
 * Split a list of fixture ids into valid, de-duplicated batches of at most 20
 * so a single `/fixtures?ids=` request never exceeds the provider's limit.
 */
export function batchFixtureIds(ids: number[], size = 20): number[][] {
    const limit = Math.max(1, Math.min(20, Math.floor(size)));
    const unique = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
    const batches: number[][] = [];
    for (let index = 0; index < unique.length; index += limit) {
        batches.push(unique.slice(index, index + limit));
    }
    return batches;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asSettings(value: unknown): HubSettings {
    if (!isRecord(value)) return {};
    const features = value.features;
    const parsed: Partial<Record<ApiFootballFeature, boolean>> = {};
    if (isRecord(features)) {
        for (const feature of API_FOOTBALL_FEATURES) {
            if (typeof features[feature] === 'boolean') parsed[feature] = features[feature];
        }
    }
    const endpoints: Partial<Record<ApiFootballSwitchKey, boolean>> = {};
    if (isRecord(value.endpoints)) {
        for (const key of API_FOOTBALL_SWITCHES) {
            if (typeof value.endpoints[key] === 'boolean') endpoints[key] = value.endpoints[key];
        }
    }
    return { features: parsed, endpoints };
}

function asErrors(value: unknown): ApiFootballHubError[] {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const feature = entry.feature;
        if (
            typeof feature !== 'string' ||
            !(API_FOOTBALL_FEATURES as readonly string[]).includes(feature)
        ) {
            return [];
        }
        return [{
            at: typeof entry.at === 'string' ? entry.at : '',
            feature: feature as ApiFootballFeature,
            endpoint: typeof entry.endpoint === 'string' ? entry.endpoint : '',
            status: typeof entry.status === 'number' ? entry.status : null,
            message: typeof entry.message === 'string' ? entry.message : '',
        }];
    }).slice(0, 10);
}

function stateFromRow(row: StateRow | null): ApiFootballState {
    if (!row) {
        return {
            disabled: memoryState.disabled,
            pausedUntil: memoryState.pausedUntil,
            pausedReason: memoryState.pausedReason,
            providerRemaining: memoryState.providerRemaining,
            providerDay: memoryState.providerDay,
            settings: memoryState.settings,
            recentErrors: memoryState.recentErrors,
        };
    }
    const providerRemaining = typeof row.provider_remaining === 'number'
        ? row.provider_remaining
        : memoryState.providerRemaining;
    return {
        disabled: row.disabled === true,
        pausedUntil: typeof row.paused_until === 'string' ? row.paused_until : null,
        pausedReason: typeof row.paused_reason === 'string' ? row.paused_reason : null,
        providerRemaining,
        providerDay: typeof row.provider_day === 'string'
            ? row.provider_day
            : (typeof row.provider_remaining === 'number' ? null : memoryState.providerDay),
        settings: asSettings(row.settings),
        recentErrors: asErrors(row.recent_errors),
    };
}

function applyMemoryState(next: ApiFootballState): void {
    memoryState.disabled = next.disabled;
    memoryState.pausedUntil = next.pausedUntil;
    memoryState.pausedReason = next.pausedReason;
    memoryState.providerRemaining = next.providerRemaining;
    memoryState.providerDay = next.providerDay;
    memoryState.settings = next.settings;
    memoryState.recentErrors = next.recentErrors;
}

async function readState(db: SupabaseClient | null): Promise<ApiFootballState> {
    if (!db) return stateFromRow(null);
    try {
        const { data, error } = await db
            .from('api_state')
            .select('*')
            .eq('id', 1)
            .limit(1);
        if (error || !data || data.length === 0) {
            return stateFromRow(null);
        }
        const state = stateFromRow(data[0] as StateRow);
        applyMemoryState(state);
        return state;
    } catch {
        return stateFromRow(null);
    }
}

async function patchState(
    db: SupabaseClient | null,
    patch: Record<string, unknown>,
): Promise<void> {
    const current = await readState(db);
    const next: ApiFootballState = {
        ...current,
        ...(typeof patch.disabled === 'boolean' ? { disabled: patch.disabled } : {}),
        ...(patch.paused_until === null || typeof patch.paused_until === 'string'
            ? { pausedUntil: patch.paused_until as string | null }
            : {}),
        ...(patch.paused_reason === null || typeof patch.paused_reason === 'string'
            ? { pausedReason: patch.paused_reason as string | null }
            : {}),
        ...(typeof patch.provider_remaining === 'number'
            ? { providerRemaining: patch.provider_remaining }
            : {}),
        ...(patch.provider_day === null || typeof patch.provider_day === 'string'
            ? { providerDay: patch.provider_day as string | null }
            : {}),
        ...(isRecord(patch.settings) ? { settings: asSettings(patch.settings) } : {}),
        ...(Array.isArray(patch.recent_errors)
            ? { recentErrors: asErrors(patch.recent_errors) }
            : {}),
    };
    applyMemoryState(next);
    if (!db) return;
    try {
        const values: Record<string, unknown> = {
            id: 1,
            disabled: next.disabled,
            paused_until: next.pausedUntil,
            paused_reason: next.pausedReason,
            provider_remaining: next.providerRemaining,
            provider_day: next.providerDay,
            settings: next.settings,
            recent_errors: next.recentErrors,
            updated_at: toIso(new Date()),
            ...patch,
        };
        await db.from('api_state').upsert(values, { onConflict: 'id' });
    } catch {
        // Persistence is best-effort in offline/dev runs; the in-memory state
        // still enforces the same rules for this instance.
    }
}

function featureEnabled(settings: HubSettings, feature: ApiFootballFeature): boolean {
    return settings.features?.[feature] !== false;
}

/** Map a gateway endpoint to its admin switch, if it has one. */
export function switchForEndpoint(endpoint: string): ApiFootballSwitchKey | null {
    const first = endpoint
        .replace(/^\/+/, '')
        .split(/[/?#]/, 1)[0]
        .trim()
        .toLowerCase();
    return (API_FOOTBALL_SWITCHES as readonly string[]).includes(first)
        ? (first as ApiFootballSwitchKey)
        : null;
}

function endpointEnabled(settings: HubSettings, endpoint: string): boolean {
    const key = switchForEndpoint(endpoint);
    return key === null || settings.endpoints?.[key] !== false;
}

function assertEndpointEnabled(settings: HubSettings, endpoint: string): void {
    const key = switchForEndpoint(endpoint);
    if (key === null || settings.endpoints?.[key] !== false) return;
    throw new BudgetExhausted(
        'endpoint-disabled',
        `${SWITCH_LABELS[key]} requests are switched off in the admin API Budget card. No request was made.`,
    );
}

/** Compute effective daily caps, flowing disabled shares down the priority list. */
export function computeFeatureCaps(
    totalCap: number,
    settings: HubSettings,
): Record<ApiFootballFeature, { cap: number; share: number; enabled: boolean }> {
    const caps = {} as Record<ApiFootballFeature, { cap: number; share: number; enabled: boolean }>;
    let carry = 0;
    let lastEnabled: ApiFootballFeature | null = null;
    let assigned = 0;
    for (const feature of API_FOOTBALL_FEATURES) {
        const enabled = featureEnabled(settings, feature);
        if (!enabled) {
            carry += FEATURE_BASE_SHARES[feature];
            caps[feature] = { cap: 0, share: 0, enabled: false };
            continue;
        }
        const share = FEATURE_BASE_SHARES[feature] + carry;
        carry = 0;
        const cap = Math.floor((totalCap * share) / 100);
        caps[feature] = { cap, share, enabled: true };
        assigned += cap;
        lastEnabled = feature;
    }
    // Integer rounding must never silently shrink the daily cap.
    if (lastEnabled !== null && assigned < totalCap) {
        caps[lastEnabled].cap += totalCap - assigned;
    }
    return caps;
}

async function readUsage(db: SupabaseClient | null, day: string): Promise<UsageRow[]> {
    if (!db) return [];
    try {
        const { data, error } = await db
            .from('api_usage')
            .select('day, feature, endpoint, status, count')
            .eq('day', day);
        if (error || !data) return [];
        return data as UsageRow[];
    } catch {
        return [];
    }
}

function memoryUsageFor(day: string): MemoryUsage {
    if (memoryUsage.day !== day) memoryUsage = emptyMemoryUsage();
    if (memoryUsage.day === '') memoryUsage.day = day;
    return memoryUsage;
}

function sumUsage(rows: UsageRow[], feature?: ApiFootballFeature): number {
    return rows.reduce((total, row) => {
        if (feature !== undefined && row.feature !== feature) return total;
        return total + (typeof row.count === 'number' ? row.count : 0);
    }, 0);
}

interface ClaimResult {
    allowed: boolean;
    totalUsed: number;
    featureUsed: number;
}

async function claimWithRpc(
    db: SupabaseClient,
    day: string,
    feature: ApiFootballFeature,
    endpoint: string,
    dailyCap: number,
    featureCap: number,
): Promise<ClaimResult | null> {
    if (typeof db.rpc !== 'function') return null;
    try {
        const { data, error } = await db.rpc('api_football_claim_request', {
            p_day: day,
            p_feature: feature,
            p_endpoint: endpoint,
            p_daily_cap: dailyCap,
            p_feature_cap: featureCap,
        });
        if (error) return null;
        const row = Array.isArray(data) ? data[0] : data;
        if (!isRecord(row)) return null;
        return {
            allowed: row.allowed === true,
            totalUsed: typeof row.total_used === 'number' ? row.total_used : 0,
            featureUsed: typeof row.feature_used === 'number' ? row.feature_used : 0,
        };
    } catch {
        return null;
    }
}

async function claimWithTable(
    db: SupabaseClient,
    day: string,
    feature: ApiFootballFeature,
    endpoint: string,
    dailyCap: number,
    featureCap: number,
): Promise<ClaimResult | null> {
    try {
        const rows = await readUsage(db, day);
        const totalUsed = sumUsage(rows);
        const featureUsed = sumUsage(rows, feature);
        if (totalUsed >= dailyCap || featureUsed >= featureCap) {
            return { allowed: false, totalUsed, featureUsed };
        }
        const existing = rows.find(
            (row) => row.feature === feature && row.endpoint === endpoint && row.status === 'attempt',
        );
        const count = (typeof existing?.count === 'number' ? existing.count : 0) + 1;
        const { error } = await db.from('api_usage').upsert(
            {
                day,
                feature,
                endpoint,
                status: 'attempt',
                count,
                updated_at: toIso(new Date()),
            },
            { onConflict: 'day,feature,endpoint,status' },
        );
        if (error) return null;
        return { allowed: true, totalUsed: totalUsed + 1, featureUsed: featureUsed + 1 };
    } catch {
        return null;
    }
}

function claimInMemory(
    day: string,
    feature: ApiFootballFeature,
    endpoint: string,
    dailyCap: number,
    featureCap: number,
): ClaimResult {
    const usage = memoryUsageFor(day);
    if (usage.total >= dailyCap) {
        return { allowed: false, totalUsed: usage.total, featureUsed: usage.byFeature[feature] };
    }
    if (usage.byFeature[feature] >= featureCap) {
        return { allowed: false, totalUsed: usage.total, featureUsed: usage.byFeature[feature] };
    }
    usage.total += 1;
    usage.byFeature[feature] += 1;
    const key = `${feature}:${endpoint}`;
    usage.byKey.set(key, (usage.byKey.get(key) ?? 0) + 1);
    return { allowed: true, totalUsed: usage.total, featureUsed: usage.byFeature[feature] };
}

async function claimRequest(
    db: SupabaseClient | null,
    day: string,
    feature: ApiFootballFeature,
    endpoint: string,
    dailyCap: number,
    featureCap: number,
): Promise<ClaimResult> {
    if (db) {
        const viaRpc = await claimWithRpc(db, day, feature, endpoint, dailyCap, featureCap);
        if (viaRpc) return viaRpc;
        const viaTable = await claimWithTable(db, day, feature, endpoint, dailyCap, featureCap);
        if (viaTable) return viaTable;
    }
    return claimInMemory(day, feature, endpoint, dailyCap, featureCap);
}

async function ensureAvailable(
    db: SupabaseClient | null,
    now: Date,
): Promise<ApiFootballState> {
    if (isApiFootballDisabledByEnv()) {
        throw new BudgetExhausted(
            'disabled',
            'API-Football is disabled by the API_FOOTBALL_DISABLED kill switch. No request was made.',
        );
    }
    const state = await readState(db);
    if (state.disabled) {
        throw new BudgetExhausted(
            'disabled',
            'API-Football is disabled in the admin API Budget card. No request was made.',
        );
    }
    if (state.pausedUntil !== null && Date.parse(state.pausedUntil) > now.getTime()) {
        throw new BudgetExhausted(
            'paused',
            `API-Football is paused until ${state.pausedUntil} (${state.pausedReason ?? 'provider refusal'}). No request was made.`,
        );
    }
    if (
        state.providerRemaining !== null &&
        state.providerRemaining <= 0 &&
        (state.providerDay === null || state.providerDay === utcDay(now))
    ) {
        throw new BudgetExhausted(
            'provider-remaining',
            'API-Football reported 0 requests remaining today. No request was made.',
        );
    }
    return state;
}

async function rememberProviderRemaining(
    db: SupabaseClient | null,
    value: number | null,
    day: string,
): Promise<void> {
    if (value === null) return;
    memoryState.providerRemaining = value;
    memoryState.providerDay = day;
    if (!db && memoryUsage.day !== day) return;
    if (lastPersistedRemaining === value && lastPersistedProviderDay === day) return;
    lastPersistedRemaining = value;
    lastPersistedProviderDay = day;
    await patchState(db, { provider_remaining: value, provider_day: day });
}

function appendError(
    state: ApiFootballState,
    error: ApiFootballHubError,
): ApiFootballHubError[] {
    return [error, ...state.recentErrors].slice(0, 10);
}

async function recordError(
    db: SupabaseClient | null,
    feature: ApiFootballFeature,
    endpoint: string,
    status: number | null,
    message: string,
): Promise<void> {
    const state = await readState(db);
    const recent = appendError(state, {
        at: toIso(new Date()),
        feature,
        endpoint,
        status,
        message: message.slice(0, 500),
    });
    await patchState(db, { recent_errors: recent });
}

async function pauseUntilMidnight(
    db: SupabaseClient | null,
    now: Date,
    reason: string,
): Promise<string> {
    const until = nextUtcMidnight(now);
    await patchState(db, {
        paused_until: until,
        paused_reason: reason,
        disabled: (await readState(db)).disabled,
    });
    return until;
}

async function throttleRequest(): Promise<void> {
    const previous = throttleTail;
    let release: () => void = () => {};
    throttleTail = new Promise<void>((resolve) => {
        release = resolve;
    });
    await previous;
    const isTest = process.env.NODE_ENV === 'test';
    const spacingMs = isTest ? 0 : Math.ceil(60_000 / getRequestsPerMinute());
    const wait = spacingMs - (Date.now() - lastRequestStartedAt);
    if (wait > 0) await sleep(wait);
    lastRequestStartedAt = Date.now();
    release();
}

function buildUrl(endpoint: string, query: HubGetOptions['query']): string {
    const url = new URL(`${API_FOOTBALL_HOST}/${endpoint.replace(/^\/+/, '')}`);
    for (const [key, value] of Object.entries(query ?? {})) {
        if (value === undefined || value === '') continue;
        url.searchParams.set(key, String(value));
    }
    return url.toString();
}

type FailureKind = 'ok' | 'per-minute' | 'daily' | 'suspended' | 'failure';

interface Classification {
    kind: FailureKind;
    message: string;
}

function classifyFailure(
    status: number,
    messages: string[],
    rawText: string,
    remaining: number | null,
): Classification {
    const bodyText = messages.join('; ').trim();
    const text = `${bodyText} ${rawText}`.toLowerCase();
    if (messages.length === 0 && status >= 200 && status < 300) {
        return { kind: 'ok', message: '' };
    }
    // Any unknown refusal that mentions suspension, blocking or access is
    // treated as a plan/account refusal: stop and pause instead of retrying.
    if (/(suspend|blocked|refus|\baccess\b|account .*(disabled|inactive))/i.test(text)) {
        return { kind: 'suspended', message: bodyText || `API-Football refused the request (HTTP ${status})` };
    }
    if (/(per day|daily|day limit|quota|monthly|subscription|plan)/i.test(text)) {
        return { kind: 'daily', message: bodyText || `API-Football daily quota refused the request (HTTP ${status})` };
    }
    if (
        status === 429 ||
        /(per minute|minute|rate limit|too many requests|request limit)/i.test(text)
    ) {
        if (remaining === 0) {
            return { kind: 'daily', message: bodyText || 'API-Football daily request limit reached' };
        }
        return { kind: 'per-minute', message: bodyText || 'API-Football per-minute rate limit reached' };
    }
    if (status === 403 && messages.length > 0) {
        return { kind: 'suspended', message: bodyText };
    }
    if (messages.length > 0) {
        return { kind: 'failure', message: bodyText };
    }
    return { kind: 'failure', message: `API-Football returned HTTP ${status}` };
}

async function performRequest<T>(
    options: HubGetOptions,
    db: SupabaseClient | null,
    now: Date,
    onRetry: () => Promise<void>,
): Promise<{ body: ApiFootballEnvelope<T>; remaining: number | null }> {
    const key = getApiFootballKey();
    const url = buildUrl(options.endpoint, options.query);
    const isTest = process.env.NODE_ENV === 'test';
    const retryDelayMs = options.retryDelayMs
        ?? envInt('API_FOOTBALL_RETRY_DELAY_MS', PRODUCTION_RETRY_DELAY_MS, isTest ? 1 : 15_000, 60_000);
    let retried = false;

    for (;;) {
        let res: Response;
        try {
            res = await fetch(url, {
                headers: { 'x-apisports-key': key },
                cache: 'no-store',
            });
        } catch (error) {
            const reason = error instanceof Error ? error.message : 'network error';
            await recordError(db, options.feature, options.endpoint, null, `network: ${reason}`);
            throw new ApiFootballError(`Failed to reach API-Football: ${reason}`, 'API_FAILURE');
        }

        const remaining = parseRemainingHeader(res.headers.get('x-ratelimit-requests-remaining'));
        await rememberProviderRemaining(db, remaining, utcDay(now));

        const text = await res.text();
        let body: ApiFootballEnvelope<T> | null = null;
        try {
            const parsed: unknown = JSON.parse(text);
            body = isRecord(parsed) ? (parsed as ApiFootballEnvelope<T>) : null;
        } catch {
            body = null;
        }
        const messages = body ? collectApiFootballErrors(body.errors) : [];
        const classification = classifyFailure(res.status, messages, text, remaining);

        if (classification.kind === 'ok' && body !== null) {
            return { body, remaining };
        }

        if (
            classification.kind === 'per-minute' &&
            !retried &&
            options.retryOnRateLimit !== false
        ) {
            retried = true;
            await sleep(retryDelayMs);
            // The retry is another HTTP attempt and therefore another
            // budgeted request; it can also be refused at the cap.
            await onRetry();
            continue;
        }

        if (classification.kind === 'daily' || classification.kind === 'suspended') {
            const until = await pauseUntilMidnight(
                db,
                now,
                classification.kind === 'suspended' ? 'suspended' : 'quota',
            );
            await recordError(db, options.feature, options.endpoint, res.status, classification.message);
            throw new ApiFootballError(
                `${classification.message}. API-Football is paused until ${until}.`,
                'PLAN_LIMIT',
            );
        }

        await recordError(db, options.feature, options.endpoint, res.status, classification.message);
        throw new ApiFootballError(classification.message, 'API_FAILURE');
    }
}

async function readCache<T>(
    db: SupabaseClient | null,
    key: string,
    now: Date,
): Promise<{ body: ApiFootballEnvelope<T>; fetchedAt: string; empty: boolean } | null> {
    if (!db) {
        const entry = memoryCache.get(key);
        if (entry && entry.expiresAt > now.getTime()) {
            return {
                body: entry.payload as ApiFootballEnvelope<T>,
                fetchedAt: entry.fetchedAt,
                empty: entry.empty,
            };
        }
        return null;
    }
    try {
        const { data, error } = await db
            .from('api_cache')
            .select('*')
            .eq('key', key)
            .gt('expires_at', toIso(now))
            .limit(1);
        if (error || !data || data.length === 0) return null;
        const row = data[0] as CacheRow;
        return {
            body: row.payload as ApiFootballEnvelope<T>,
            fetchedAt: typeof row.fetched_at === 'string' ? row.fetched_at : toIso(now),
            empty: row.empty === true,
        };
    } catch {
        return null;
    }
}

async function writeCache(
    db: SupabaseClient | null,
    key: string,
    ttlMs: number,
    body: ApiFootballEnvelope<unknown>,
    now: Date,
): Promise<void> {
    const fetchedAt = toIso(now);
    const expiresAt = new Date(now.getTime() + ttlMs);
    const empty = Array.isArray(body.response) && body.response.length === 0;
    memoryCache.set(key, {
        payload: body,
        fetchedAt,
        expiresAt: expiresAt.getTime(),
        empty,
    });
    if (!db) return;
    try {
        await db.from('api_cache').upsert(
            {
                key,
                payload: body,
                fetched_at: fetchedAt,
                expires_at: expiresAt.toISOString(),
                empty,
            },
            { onConflict: 'key' },
        );
    } catch {
        // The in-memory cache still prevents repeated calls this instance.
    }
}

async function executeHubGet<T>(
    options: HubGetOptions,
    db: SupabaseClient | null,
    now: Date,
): Promise<HubResult<T>> {
    const day = utcDay(now);
    const state = await ensureAvailable(db, now);
    const settings = state.settings;
    if (!featureEnabled(settings, options.feature)) {
        throw new BudgetExhausted(
            'feature-disabled',
            `${FEATURE_LABELS[options.feature]} is switched off in the admin API Budget card. No request was made.`,
        );
    }
    assertEndpointEnabled(settings, options.endpoint);

    const dailyCap = getDailyCap();
    const caps = computeFeatureCaps(dailyCap, settings);
    const featureCap = caps[options.feature].cap;
    const claimOrThrow = async (): Promise<void> => {
        const claim = await claimRequest(db, day, options.feature, options.endpoint, dailyCap, featureCap);
        if (claim.allowed) return;
        if (claim.totalUsed >= dailyCap) {
            throw new BudgetExhausted(
                'daily-cap',
                `API-Football daily cap reached: ${claim.totalUsed}/${dailyCap}. No request was made.`,
            );
        }
        throw new BudgetExhausted(
            'feature-share',
            `${FEATURE_LABELS[options.feature]} daily share reached: ${claim.featureUsed}/${featureCap}. No request was made.`,
        );
    };

    await claimOrThrow();
    await throttleRequest();
    const { body, remaining } = await performRequest<T>(options, db, now, async () => {
        await claimOrThrow();
        await throttleRequest();
    });
    if (options.cache && options.cache.ttlMs > 0) {
        await writeCache(db, options.cache.key, options.cache.ttlMs, body, now);
    }
    return {
        body,
        fromCache: false,
        remaining,
        fetchedAt: toIso(now),
    };
}

/**
 * Cache-first gateway read. Concurrent calls for the same cache key share one
 * in-flight request. Cache hits never spend the daily budget.
 */
export async function hubGet<T>(options: HubGetOptions): Promise<HubResult<T>> {
    const db = options.db === undefined ? createDb() : options.db;
    const now = options.now ?? new Date();
    const cacheKey = options.cache?.key;

    if (cacheKey) {
        const cached = await readCache<T>(db, cacheKey, now);
        if (cached) {
            // A switched-off endpoint must not keep serving cached rows either:
            // the admin switch stops the feature, not just new HTTP calls.
            if (switchForEndpoint(options.endpoint) !== null) {
                const state = await readState(db);
                assertEndpointEnabled(state.settings, options.endpoint);
            }
            return {
                body: cached.body,
                fromCache: true,
                remaining: getRateLimitRemaining(),
                fetchedAt: cached.fetchedAt,
            };
        }
        const pending = inflight.get(cacheKey);
        if (pending) {
            const result = (await pending) as HubResult<T>;
            return { ...result, fromCache: true };
        }
        const promise = executeHubGet<T>(options, db, now).finally(() => {
            inflight.delete(cacheKey);
        });
        inflight.set(cacheKey, promise as Promise<unknown>);
        return promise;
    }

    return executeHubGet<T>(options, db, now);
}

/** Read the persisted hub state without making an API call. */
export async function getApiFootballState(db?: SupabaseClient | null): Promise<ApiFootballState> {
    return readState(db === undefined ? createDb() : db);
}

export async function getApiFootballBudgetSnapshot(
    db?: SupabaseClient | null,
    now: Date = new Date(),
): Promise<ApiFootballBudgetSnapshot> {
    const client = db === undefined ? createDb() : db;
    const day = utcDay(now);
    const state = await readState(client);
    const rows = await readUsage(client, day);
    const memory = memoryUsageFor(day);
    const used = rows.length > 0
        ? sumUsage(rows)
        : memory.total;
    const cap = getDailyCap();
    const caps = computeFeatureCaps(cap, state.settings);
    const features = API_FOOTBALL_FEATURES.map((feature) => ({
        feature,
        label: FEATURE_LABELS[feature],
        share: caps[feature].share,
        cap: caps[feature].cap,
        used: rows.length > 0 ? sumUsage(rows, feature) : memory.byFeature[feature],
        enabled: caps[feature].enabled,
    }));
    const endpointUsed = (endpoint: ApiFootballSwitchKey): number => rows.length > 0
        ? rows.reduce((total, row) => (
            row.endpoint === endpoint ? total + (typeof row.count === 'number' ? row.count : 0) : total
        ), 0)
        : [...memory.byKey.entries()].reduce((total, [key, count]) => (
            key.endsWith(`:${endpoint}`) ? total + count : total
        ), 0);
    const switches = API_FOOTBALL_SWITCHES.map((key) => ({
        key,
        label: SWITCH_LABELS[key],
        enabled: state.settings.endpoints?.[key] !== false,
        used: endpointUsed(key),
    }));
    const ourRemaining = Math.max(0, cap - used);
    const providerRemaining = state.providerDay !== null && state.providerDay !== day
        ? null
        : state.providerRemaining;
    const effectiveRemaining = providerRemaining === null
        ? ourRemaining
        : Math.min(ourRemaining, Math.max(0, providerRemaining));
    return {
        day,
        now: toIso(now),
        cap,
        used,
        remaining: ourRemaining,
        providerRemaining,
        effectiveRemaining,
        state,
        providerPaused: providerRemaining !== null && providerRemaining <= 0,
        features,
        switches,
        rpm: getRequestsPerMinute(),
    };
}

export interface ApiFootballBlockMessage {
    reason: BudgetBlockReason | 'provider-paused';
    message: string;
}

/**
 * Non-throwing gate for cron/admin routes: returns the reason calls would be
 * refused, or null when requests are currently allowed. A missing/invalid
 * database is treated as "unknown" so offline dev does not hard-fail.
 */
export async function getApiFootballBlockMessage(
    db?: SupabaseClient | null,
    now: Date = new Date(),
): Promise<ApiFootballBlockMessage | null> {
    if (isApiFootballDisabledByEnv()) {
        return {
            reason: 'disabled',
            message: 'API-Football is disabled by the API_FOOTBALL_DISABLED kill switch. No request was made.',
        };
    }
    const client = db === undefined ? createDb() : db;
    if (!client) return null;
    const state = await getApiFootballState(client);
    if (state.disabled) {
        return {
            reason: 'disabled',
            message: 'API-Football is disabled in the admin API Budget card. No request was made.',
        };
    }
    if (state.pausedUntil !== null && Date.parse(state.pausedUntil) > now.getTime()) {
        return {
            reason: 'paused',
            message: `API-Football is paused until ${state.pausedUntil} (${state.pausedReason ?? 'provider refusal'}). No request was made.`,
        };
    }
    if (
        state.providerRemaining !== null &&
        state.providerRemaining <= 0 &&
        (state.providerDay === null || state.providerDay === utcDay(now))
    ) {
        return {
            reason: 'provider-paused',
            message: 'API-Football reported 0 requests remaining today. No request was made.',
        };
    }
    const snapshot = await getApiFootballBudgetSnapshot(client, now);
    if (snapshot.effectiveRemaining <= 0) {
        return {
            reason: 'daily-cap',
            message: `API-Football daily cap reached (${snapshot.used}/${snapshot.cap}). No request was made.`,
        };
    }
    return null;
}

export async function setApiFootballFeatureEnabled(
    db: SupabaseClient | null,
    feature: ApiFootballFeature,
    enabled: boolean,
): Promise<void> {
    const state = await readState(db);
    const features = { ...(state.settings.features ?? {}), [feature]: enabled };
    await patchState(db, { settings: { ...state.settings, features } });
}

/** Toggle one endpoint-level switch (/predictions or /odds). */
export async function setApiFootballSwitch(
    db: SupabaseClient | null,
    key: ApiFootballSwitchKey,
    enabled: boolean,
): Promise<void> {
    const state = await readState(db);
    const endpoints = { ...(state.settings.endpoints ?? {}), [key]: enabled };
    await patchState(db, { settings: { ...state.settings, endpoints } });
}

export async function setApiFootballDisabled(
    db: SupabaseClient | null,
    disabled: boolean,
): Promise<void> {
    await patchState(db, { disabled });
}

export async function resumeApiFootball(
    db: SupabaseClient | null,
    now: Date = new Date(),
): Promise<void> {
    const state = await readState(db);
    if (
        state.pausedReason === 'suspended' &&
        state.pausedUntil !== null &&
        Date.parse(state.pausedUntil) > now.getTime()
    ) {
        throw new ResumeRefusedError(
            `The provider reported a suspension. Resume is refused until ${state.pausedUntil} (00:00 UTC).`,
            state.pausedUntil,
        );
    }
    if (state.pausedReason === 'quota' && state.pausedUntil !== null && Date.parse(state.pausedUntil) > now.getTime()) {
        throw new ResumeRefusedError(
            `The provider reported its daily quota was exhausted. Resume is refused until ${state.pausedUntil} (00:00 UTC).`,
            state.pausedUntil,
        );
    }
    await patchState(db, { paused_until: null, paused_reason: null });
}

function asCapabilityRow(row: CapabilityRow | null): ApiFootballCapabilities {
    const details = isRecord(row?.details) ? row.details : {};
    return {
        probedAt: typeof row?.probed_at === 'string' ? row.probed_at : null,
        plan: typeof row?.plan === 'string' ? row.plan : null,
        active: typeof row?.active === 'boolean' ? row.active : null,
        requestsToday: typeof row?.requests_today === 'number' ? row.requests_today : null,
        dailyLimit: typeof row?.daily_limit === 'number' ? row.daily_limit : null,
        fixturesByDate: typeof row?.fixtures_by_date === 'boolean' ? row.fixtures_by_date : null,
        fixturesByIds: typeof row?.fixtures_by_ids === 'boolean' ? row.fixtures_by_ids : null,
        lastParameter: typeof row?.last_parameter === 'boolean' ? row.last_parameter : null,
        predictions: typeof row?.predictions === 'boolean' ? row.predictions : null,
        odds: typeof row?.odds === 'boolean' ? row.odds : null,
        details,
        errors: Array.isArray(row?.errors)
            ? row.errors.filter((entry): entry is string => typeof entry === 'string')
            : [],
    };
}

export async function getApiFootballCapabilities(
    db?: SupabaseClient | null,
): Promise<ApiFootballCapabilities> {
    const client = db === undefined ? createDb() : db;
    if (!client) return asCapabilityRow(null);
    try {
        const { data, error } = await client
            .from('api_capabilities')
            .select('*')
            .eq('id', 'latest')
            .limit(1);
        if (error || !data || data.length === 0) return asCapabilityRow(null);
        return asCapabilityRow(data[0] as CapabilityRow);
    } catch {
        return asCapabilityRow(null);
    }
}

interface ProbeFixture {
    fixture?: { id?: number };
    teams?: { home?: { id?: number }; away?: { id?: number } };
}

interface ProbeStatus {
    subscription?: { plan?: string; active?: boolean };
    requests?: { current?: number; limit_day?: number };
}

/** Capability probe: at most six requests, every dependent call skipped when
 * the fixtures-by-date result is empty. Results include exact error text. */
export async function runApiFootballCapabilityProbe(
    db?: SupabaseClient | null,
    now: Date = new Date(),
): Promise<ApiFootballCapabilities> {
    const client = db === undefined ? createDb() : db;
    const errors: string[] = [];
    const details: Record<string, unknown> = {};
    let plan: string | null = null;
    let active: boolean | null = null;
    let requestsToday: number | null = null;
    let dailyLimit: number | null = null;
    let fixtureId: number | null = null;
    let teamId: number | null = null;
    let fixturesByDate: boolean | null = null;
    let fixturesByIds: boolean | null = null;
    let lastParameter: boolean | null = null;
    let predictions: boolean | null = null;
    let odds: boolean | null = null;

    const probe = async <T>(
        endpoint: string,
        query: Record<string, string | number | undefined>,
    ): Promise<ApiFootballEnvelope<T> | null> => {
        try {
            const result = await hubGet<T>({
                feature: 'other',
                endpoint,
                query,
                db: client,
                now,
            });
            return result.body;
        } catch (error) {
            errors.push(`${endpoint}: ${error instanceof Error ? error.message : String(error)}`);
            return null;
        }
    };

    const status = await probe<ProbeStatus>('status', {});
    const statusRow = status?.response?.[0];
    plan = typeof statusRow?.subscription?.plan === 'string' ? statusRow.subscription.plan : null;
    active = typeof statusRow?.subscription?.active === 'boolean' ? statusRow.subscription.active : null;
    requestsToday = typeof statusRow?.requests?.current === 'number' ? statusRow.requests.current : null;
    dailyLimit = typeof statusRow?.requests?.limit_day === 'number' ? statusRow.requests.limit_day : null;
    details.status = { plan, active, requestsToday, dailyLimit };

    const date = utcDay(now);
    const fixtures = await probe<ProbeFixture>('fixtures', { date });
    if (fixtures) {
        fixturesByDate = true;
        const first = fixtures.response?.[0];
        fixtureId = typeof first?.fixture?.id === 'number' ? first.fixture.id : null;
        teamId = typeof first?.teams?.home?.id === 'number' ? first.teams.home.id : null;
        details.fixturesByDate = Array.isArray(fixtures.response) ? fixtures.response.length : 0;
    }

    if (fixtureId !== null) {
        const byIds = await probe<ProbeFixture>('fixtures', { ids: fixtureId });
        fixturesByIds = byIds !== null;
        details.fixturesByIds = fixturesByIds ? 'ok' : 'failed';
    }

    if (teamId !== null) {
        const team = await probe<ProbeFixture>('fixtures', { team: teamId, last: 5, status: 'FT-AET-PEN' });
        lastParameter = team !== null;
        details.lastParameter = lastParameter ? 'ok' : 'failed';
    }

    if (fixtureId !== null) {
        const prediction = await probe<unknown>('predictions', { fixture: fixtureId });
        predictions = prediction !== null;
        details.predictions = predictions ? 'ok' : 'failed';

        const oddsBody = await probe<unknown>('odds', { fixture: fixtureId });
        odds = oddsBody !== null;
        details.odds = odds ? 'ok' : 'failed';
    }

    const capabilities: ApiFootballCapabilities = {
        probedAt: toIso(now),
        plan,
        active,
        requestsToday,
        dailyLimit,
        fixturesByDate,
        fixturesByIds,
        lastParameter,
        predictions,
        odds,
        details,
        errors,
    };

    if (client) {
        try {
            await client.from('api_capabilities').upsert(
                {
                    id: 'latest',
                    probed_at: capabilities.probedAt,
                    plan: capabilities.plan,
                    active: capabilities.active,
                    requests_today: capabilities.requestsToday,
                    daily_limit: capabilities.dailyLimit,
                    fixtures_by_date: capabilities.fixturesByDate,
                    fixtures_by_ids: capabilities.fixturesByIds,
                    last_parameter: capabilities.lastParameter,
                    predictions: capabilities.predictions,
                    odds: capabilities.odds,
                    details: capabilities.details,
                    errors: capabilities.errors,
                },
                { onConflict: 'id' },
            );
        } catch {
            // Probe results are diagnostics; failing to persist is non-fatal.
        }
    }

    return capabilities;
}

/** Reset process-local state. Test-only; production state is in Supabase. */
export function resetApiFootballHubForTests(): void {
    memoryUsage = emptyMemoryUsage();
    memoryCache.clear();
    inflight.clear();
    lastPersistedRemaining = null;
    throttleTail = Promise.resolve();
    lastRequestStartedAt = 0;
    memoryState.disabled = false;
    memoryState.pausedUntil = null;
    memoryState.pausedReason = null;
    memoryState.providerRemaining = null;
    memoryState.providerDay = null;
    memoryState.settings = {};
    memoryState.recentErrors = [];
}
