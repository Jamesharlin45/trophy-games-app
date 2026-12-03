/**
 * Optional DeepSeek fallback for picks the deterministic grading engine cannot
 * settle (for example "correct score" with no explicit score, or an exotic
 * market). The client is injectable so tests never call the network and no
 * API key is ever logged or returned to a caller.
 *
 * The answer must be strict JSON:
 *   { "result": "won" | "lost" | "void" | "unknown", "reason": "<sentence>" }
 *
 * won/lost/void are accepted only with a non-empty reason. "unknown", invalid
 * JSON and network/parse failures leave the pick pending. 401/402 are fatal
 * (the run stops) while 408/429/5xx are retried.
 */

import type { SettlementOutcome } from './grading';

const DEFAULT_MODEL = 'deepseek-chat';
const DEEPSEEK_URL = 'https://api.deepseek.com/v1/chat/completions';
const DEFAULT_MAX_ATTEMPTS = 3;

export interface SettlementAiRequest {
    market: string;
    homeTeam: string;
    awayTeam: string;
    homeScore: number | null;
    awayScore: number | null;
    htHomeScore?: number | null;
    htAwayScore?: number | null;
    status?: string | null;
    /** Human-readable summary of any stored statistics (corners, cards, …). */
    statistics?: string | null;
}

export interface SettlementAiResult {
    outcome: SettlementOutcome | null;
    reason: string;
    model: string;
}

export interface SettlementAiClient {
    settle(request: SettlementAiRequest): Promise<SettlementAiResult>;
}

/** Thrown for HTTP 401/402 — the caller must stop the whole run. */
export class SettlementAiFatalError extends Error {
    constructor(
        message: string,
        readonly status: number,
    ) {
        super(message);
        this.name = 'SettlementAiFatalError';
    }
}

/** True when an error from `settle()` means "stop asking DeepSeek". */
export function isSettlementAiFatal(error: unknown): error is SettlementAiFatalError {
    return error instanceof SettlementAiFatalError;
}

interface DeepSeekChatResponse {
    choices?: Array<{ message?: { content?: string } }>;
}

interface RetryableStatus {
    status: number;
    retry: boolean;
    fatal: boolean;
}

function classifyStatus(status: number): RetryableStatus {
    if (status === 401 || status === 402) return { status, retry: false, fatal: true };
    if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
        return { status, retry: true, fatal: false };
    }
    return { status, retry: false, fatal: false };
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function trimReason(value: unknown): string {
    if (typeof value !== 'string') return 'AI settlement returned no explanation';
    return value.trim().slice(0, 300) || 'AI settlement returned no explanation';
}

function parseStrictResult(value: unknown): SettlementOutcome | null {
    if (value === 'won' || value === 'lost' || value === 'void') return value;
    return null;
}

interface ParsedContent {
    outcome: SettlementOutcome | null;
    reason: string;
}

/**
 * Validate the model's JSON. won/lost/void require a reason; anything else
 * (including "unknown" and malformed output) stays pending.
 */
export function parseSettlementContent(content: string): ParsedContent {
    let parsed: unknown;
    try {
        const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
        parsed = JSON.parse(fenced ? fenced[1] : content);
    } catch {
        return { outcome: null, reason: 'AI settlement returned invalid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { outcome: null, reason: 'AI settlement returned an invalid object' };
    }
    const object = parsed as Record<string, unknown>;
    const result = typeof object.result === 'string' ? object.result.trim().toLowerCase() : '';
    if (result === 'unknown' || result === 'ungradable') {
        return { outcome: null, reason: trimReason(object.reason) };
    }
    const outcome = parseStrictResult(result);
    if (!outcome) {
        return { outcome: null, reason: `AI settlement returned an unknown result: ${result || '(empty)'}` };
    }
    const reason = typeof object.reason === 'string' ? object.reason.trim() : '';
    if (reason === '') {
        return { outcome: null, reason: 'AI settlement omitted the required reason' };
    }
    return { outcome, reason: reason.slice(0, 300) };
}

function promptFor(request: SettlementAiRequest): string {
    const ht = request.htHomeScore != null || request.htAwayScore != null
        ? `Half-time score: ${request.htHomeScore ?? '?'} - ${request.htAwayScore ?? '?'}.`
        : 'Half-time score: unavailable.';
    const statistics = request.statistics && request.statistics.trim() !== ''
        ? `Statistics: ${request.statistics.trim()}.`
        : 'Statistics: unavailable.';
    return [
        'Settle this football pick using ONLY the facts below. Do not browse the web.',
        `Match: ${request.homeTeam} vs ${request.awayTeam}.`,
        `Regular-time (90 minute) score: ${request.homeScore ?? '?'} - ${request.awayScore ?? '?'}.`,
        ht,
        statistics,
        `Fixture status: ${request.status ?? 'unknown'}.`,
        `Pick / market: ${request.market}.`,
        'Decide whether the pick won, lost, or was voided (push/cancelled).',
        'If the outcome cannot be determined from these facts, use "unknown".',
        'Reply with JSON only: {"result":"won|lost|void|unknown","reason":"one sentence"}.',
    ].join('\n');
}

export interface SettlementAiDeps {
    apiKey?: string;
    model?: string;
    fetchImpl?: typeof fetch;
    /** Injected in tests; defaults to a real setTimeout wait. */
    delay?: (ms: number) => Promise<void>;
    maxAttempts?: number;
}

/**
 * Build a DeepSeek-backed client. Returns null when no API key is configured,
 * so callers can silently fall back to leaving the row for an admin.
 */
export function createDeepSeekSettlementClient(
    deps: SettlementAiDeps = {},
): SettlementAiClient | null {
    const apiKey = (deps.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '').trim();
    if (!apiKey) return null;
    const model = (deps.model ?? process.env.DEEPSEEK_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
    const fetchImpl: typeof fetch = deps.fetchImpl ?? fetch;
    const delay = deps.delay ?? wait;
    const maxAttempts = Math.max(1, Math.min(5, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));

    return {
        async settle(request: SettlementAiRequest): Promise<SettlementAiResult> {
            const body = {
                model,
                messages: [
                    {
                        role: 'system',
                        content: 'You are a strict football bet settlement assistant. Answer with JSON only and never use the web.',
                    },
                    { role: 'user', content: promptFor(request) },
                ],
                temperature: 0,
                max_tokens: 200,
                response_format: { type: 'json_object' },
                // Explicitly disable chain-of-thought where the provider supports it.
                thinking: { type: 'disabled' },
            };

            let lastReason = 'AI settlement request failed';
            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
                let response: Response;
                try {
                    response = await fetchImpl(DEEPSEEK_URL, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Authorization: `Bearer ${apiKey}`,
                        },
                        body: JSON.stringify(body),
                    });
                } catch {
                    lastReason = 'AI settlement request failed';
                    if (attempt < maxAttempts) {
                        await delay(250 * attempt);
                        continue;
                    }
                    return { outcome: null, reason: lastReason, model };
                }

                if (!response.ok) {
                    const classification = classifyStatus(response.status);
                    if (classification.fatal) {
                        throw new SettlementAiFatalError(
                            `AI settlement stopped (HTTP ${response.status})`,
                            response.status,
                        );
                    }
                    lastReason = `AI settlement failed (HTTP ${response.status})`;
                    if (classification.retry && attempt < maxAttempts) {
                        await delay(250 * attempt);
                        continue;
                    }
                    return { outcome: null, reason: lastReason, model };
                }

                try {
                    const data = (await response.json()) as DeepSeekChatResponse;
                    const content = data.choices?.[0]?.message?.content ?? '';
                    const parsed = parseSettlementContent(content);
                    return { ...parsed, model };
                } catch {
                    lastReason = 'AI settlement response could not be read';
                    if (attempt < maxAttempts) {
                        await delay(250 * attempt);
                        continue;
                    }
                    return { outcome: null, reason: lastReason, model };
                }
            }
            return { outcome: null, reason: lastReason, model };
        },
    };
}
