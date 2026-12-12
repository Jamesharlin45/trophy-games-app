/**
 * Typed client for the web app's mobile API (`/api/app/*`).
 *
 * Base URL comes from EXPO_PUBLIC_API_URL and is stored without a trailing
 * slash. Every request has a timeout and throws a descriptive ApiError so
 * callers can distinguish configuration, network, timeout and HTTP failures.
 */

import type { MatchData } from '@trophy-games/shared';
import type { PlanId } from '@trophy-games/shared/plans';
import { recordApiRequest, setApiHost } from '../lib/connectionDiagnostics';
import { getAppIdentity } from '../utils/appInfo';
import { getDeviceId } from '../utils/deviceId';

const RAW_BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? '';

/** Normalised API origin, e.g. https://trophy-games-app.vercel.app */
export const API_BASE_URL = RAW_BASE_URL.replace(/\/+$/, '');
setApiHost(API_BASE_URL);

export const isApiConfigured = API_BASE_URL.length > 0;

/** All mobile endpoints live under this prefix on the web app. */
const API_PREFIX = '/api/app';

export type ApiErrorCode = 'config' | 'network' | 'timeout' | 'http' | 'parse';

export class ApiError extends Error {
    readonly code: ApiErrorCode;
    readonly status: number | null;
    readonly body: unknown;

    constructor(
        message: string,
        code: ApiErrorCode,
        status: number | null = null,
        body: unknown = null,
    ) {
        super(message);
        this.name = 'ApiError';
        this.code = code;
        this.status = status;
        this.body = body;
    }
}

export function toApiError(error: unknown): ApiError {
    if (error instanceof ApiError) return error;
    if (error instanceof Error) return new ApiError(error.message, 'network');
    return new ApiError(String(error), 'network');
}

// ---------------------------------------------------------------------------
// Response types (mirror the JSON bodies of apps/web/app/api/app/*)
// ---------------------------------------------------------------------------

export type MatchTier = 'free' | 'paid' | 'vip' | 'unassigned';

/** Server-side mask for VIP/Paid predictions without membership. */
export interface MaskedAiPrediction {
    locked: true;
}

/** A prediction is either the full payload, a mask, or absent. */
export type ApiAiPrediction = MatchData['aiPrediction'] | MaskedAiPrediction | null;

/** A match document as returned by the API (same shape as the old Convex doc). */
export type ApiMatch = Omit<MatchData, 'aiPrediction'> & {
    _id?: string;
    aiPrediction?: ApiAiPrediction;
};

/** Result vocabulary of GET /api/app/matches/history. The deployed route
 * returns 'pending' | 'win' | 'lose' | 'draw'; older payloads used
 * 'won' / 'lost' / 'void', so both sets are accepted. */
export type HistoryResult =
    | 'won'
    | 'lost'
    | 'void'
    | 'pending'
    | 'win'
    | 'lose'
    | 'draw';

export interface HistoryResponse {
    /** Finished matches with a published tip for the selected date. */
    matches: Array<Omit<ApiMatch, 'result'> & { result?: HistoryResult }>;
    /** Strike rate (percentage) for the selected date, from the server. */
    strikeRate: number;
    /** Strike rate (percentage) for the last 30 days, from the server. */
    strikeRate30d: number;
    /** Wins in the last 30 days; absent on older deployments. */
    wins30d?: number;
    /** Losses in the last 30 days; absent on older deployments. */
    losses30d?: number;
}

export interface ApiUser {
    _id: string;
    username: string;
    deviceId: string;
    createdAt: string;
    lastActiveAt?: string;
    isBlocked?: boolean;
    failedAttempts?: number;
    lastFailedAt?: string;
}

export interface ApiAlert {
    _id: string;
    title: string;
    body: string;
    deviceId?: string;
    data?: unknown;
    readBy: string[];
    createdAt: string;
}

export type MembershipRequestStatus = 'pending' | 'approved' | 'rejected';

export type MembershipStatus =
    | {
          status: 'active';
          token: string;
          matchId?: string;
          /** Fixed plan granted by the live token (absent on legacy rows). */
          planId?: PlanId;
          /** Exact end of the grant. */
          expiresAt?: string;
          durationDays?: number;
      }
    | { status: 'none' }
    | {
          status: MembershipRequestStatus;
          requestId: string;
          planId?: PlanId;
          expiresAt?: string;
      };

export type ClaimTokenResult =
    | { success: false; reason: string }
    | { success: true; type: MatchTier; matchId?: string };

export type VerifyTokenResult =
    | { valid: false; reason: string }
    | { valid: true; type: MatchTier; matchId?: string };

export type MembershipRequestResult =
    | { success: true; requestId: string; alreadyPending?: boolean }
    | { success: false; reason: string; requestId?: string };

export type RecordPurchaseResult =
    | { success: false; reason: string }
    | { success: true; alreadyRecorded: true; token: string }
    | {
          success: true;
          alreadyRecorded: false;
          token: string;
          tier: 'vip' | 'paid';
          expiresAt: string;
      };

export interface ActiveSubscription {
    tier: 'vip' | 'paid';
    productId: string;
    expiresAt?: string;
    purchaseToken: string;
    transactionId?: string;
}

export type SetPurchaseEmailResult =
    | { success: false; reason: string }
    | { success: true; action: 'inserted' | 'updated' | 'already_sent' };

export interface TeamColorResult {
    /** Dominant colour of the crest, e.g. "#2A4A2A". */
    hex: string;
}

export interface RegisterUserResult {
    success: boolean;
    reason?: string;
}

export interface CheckUsernameResult {
    available: boolean;
    /** True when this device already owns the username (repeat login). */
    ownedByDevice?: boolean;
}

export type RequestQuery = Record<string, string | number | boolean | undefined>;

interface RequestOptions {
    method?: 'GET' | 'POST';
    query?: RequestQuery;
    body?: unknown;
    timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15000;

function buildQuery(query: RequestQuery | undefined): string {
    if (!query) return '';
    const parts: string[] = [];
    for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return parts.length > 0 ? `?${parts.join('&')}` : '';
}

function readErrorMessage(body: unknown): string | null {
    if (typeof body !== 'object' || body === null) return null;
    const record = body as Record<string, unknown>;
    const candidate = record.error ?? record.reason ?? record.message;
    return typeof candidate === 'string' ? candidate : null;
}

/**
 * Identification headers for every `/api/app/*` request.
 *
 * `X-Device-Id` is the install UUID from getDeviceId() (never a legacy id).
 * It is omitted when the device id cannot be resolved, and the value is never
 * logged, stored or included in diagnostics. Version/build are not secrets.
 */
async function identificationHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {};
    try {
        const deviceId = await getDeviceId();
        if (typeof deviceId === 'string' && deviceId.trim().length > 0) {
            headers['X-Device-Id'] = deviceId;
        }
    } catch {
        // Best effort: the request still runs without the header.
    }

    const { version, build } = getAppIdentity();
    headers['X-App-Version'] = version;
    headers['X-App-Build'] = build;
    return headers;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    if (!isApiConfigured) {
        throw new ApiError(
            'EXPO_PUBLIC_API_URL is not set. Configure it before building the app.',
            'config',
        );
    }

    const url = `${API_BASE_URL}${API_PREFIX}${path}${buildQuery(options.query)}`;
    const headers: Record<string, string> = {
        Accept: 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(await identificationHeaders()),
    };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    let response: Response;
    try {
        response = await fetch(url, {
            method: options.method ?? 'GET',
            headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
            signal: controller.signal,
        });
    } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
            throw new ApiError(`Request timed out: ${path}`, 'timeout');
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new ApiError(`Network request failed: ${path} (${detail})`, 'network');
    } finally {
        clearTimeout(timeout);
    }

    const rawBody = await response.text();
    let body: unknown = null;
    if (rawBody.length > 0) {
        try {
            body = JSON.parse(rawBody) as unknown;
        } catch {
            throw new ApiError(
                `Invalid JSON from ${path} (HTTP ${response.status})`,
                'parse',
                response.status,
            );
        }
    }

    // Diagnostics stores the host (set above), path, status and match count —
    // never the full URL, query string or any credentials.
    recordApiRequest({ path: `${API_PREFIX}${path}`, status: response.status, body });

    if (!response.ok) {
        const message =
            readErrorMessage(body) ?? `Request failed with HTTP ${response.status}: ${path}`;
        throw new ApiError(message, 'http', response.status, body);
    }

    return body as T;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

export const api = {
    teamColor: (crestUrl: string) =>
        request<TeamColorResult>('/team-color', { query: { url: crestUrl } }),

    matches: {
        byTypeAndDate: (matchType: MatchTier, date: string, limit?: number) =>
            request<ApiMatch[]>('/matches/by-type-and-date', {
                query: { matchType, date, limit },
            }),
        byDate: (date: string) =>
            request<ApiMatch[]>('/matches/by-date', { query: { date } }),
        all: (limit?: number) =>
            request<ApiMatch[]>('/matches/all', { query: { limit } }),
        /** `tz` is the phone's getTimezoneOffset() in minutes; the server uses it
         * to bucket finished matches into the caller's local calendar day. */
        history: (limit?: number, date?: string, tz?: number) =>
            request<HistoryResponse>('/matches/history', { query: { limit, date, tz } }),
        /** Per-day published-tip counts for the date strip. Returns numbers only. */
        dateCounts: (
            from: string,
            to: string,
            scope: 'all' | 'free' | 'vip' | 'paid' | 'finished',
            tz?: number,
        ) => request<{ counts: Record<string, number> }>('/matches/date-counts', {
            query: { from, to, scope, tz },
        }),
        byId: (matchId: string) =>
            request<ApiMatch | null>('/matches/by-id', { query: { matchId } }),
    },

    users: {
        register: (username: string, deviceId: string) =>
            request<RegisterUserResult>('/users/register', {
                method: 'POST',
                body: { username, deviceId },
            }),
        checkUsername: (username: string, deviceId?: string) =>
            request<CheckUsernameResult>('/users/check-username', { query: { username, deviceId } }),
        byDevice: (deviceId: string) =>
            request<ApiUser | null>('/users/by-device', { query: { deviceId } }),
    },

    tokens: {
        createMembershipRequest: (
            deviceId: string,
            type: 'vip' | 'paid',
            username?: string,
            email?: string,
            planId?: PlanId,
        ) =>
            request<MembershipRequestResult>('/tokens/create-membership-request', {
                method: 'POST',
                body: { deviceId, type, username, email, planId },
            }),
        requestMembership: (
            deviceId: string,
            type: 'vip' | 'paid',
            username?: string,
            email?: string,
            planId?: PlanId,
        ) =>
            request<MembershipRequestResult>('/tokens/request-membership', {
                method: 'POST',
                body: { deviceId, type, username, email, planId },
            }),
        claimToken: (token: string, deviceId: string, username?: string) =>
            request<ClaimTokenResult>('/tokens/claim-token', {
                method: 'POST',
                body: { token, deviceId, username },
            }),
        verifyToken: (token: string, deviceId: string, username?: string) =>
            request<VerifyTokenResult>('/tokens/verify-token', {
                method: 'POST',
                body: { token, deviceId, username },
            }),
        getMembershipStatus: (
            deviceId: string,
            type: 'vip' | 'paid',
            username?: string,
        ) =>
            request<MembershipStatus | null>('/tokens/get-membership-status', {
                query: { deviceId, type, username },
            }),
    },

    purchases: {
        recordPurchase: (input: {
            deviceId: string;
            productId: string;
            purchaseToken: string;
            transactionId?: string;
            receiptData?: string;
        }) =>
            request<RecordPurchaseResult>('/purchases/record-purchase', {
                method: 'POST',
                body: input,
            }),
        getActiveSubscription: (deviceId: string) =>
            request<ActiveSubscription | null>('/purchases/get-active-subscription', {
                query: { deviceId },
            }),
        setEmail: (input: { deviceId: string; purchaseToken: string; email: string }) =>
            request<SetPurchaseEmailResult>('/purchases/set-email', {
                method: 'POST',
                body: input,
            }),
    },

    alerts: {
        getAlerts: (deviceId?: string) =>
            request<ApiAlert[]>('/alerts/get-alerts', { query: { deviceId } }),
        markRead: (alertId: string, deviceId: string) =>
            request<null>('/alerts/mark-read', {
                method: 'POST',
                body: { alertId, deviceId },
            }),
        markAllRead: (deviceId: string) =>
            request<null>('/alerts/mark-all-read', {
                method: 'POST',
                body: { deviceId },
            }),
    },

    devices: {
        registerPushToken: (deviceId: string, pushToken: string) =>
            request<null>('/devices/register-push-token', {
                method: 'POST',
                body: { deviceId, pushToken },
            }),
    },
};

export type ApiClient = typeof api;
