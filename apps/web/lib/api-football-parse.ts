/**
 * Parsing helpers shared by the API-Football gateway and the public wrappers.
 *
 * This module never performs a network request. It only understands the
 * API-Football envelope (HTTP 200/403 with the failure inside the JSON
 * "errors" field) so the gateway is the single module that talks to the host.
 */

import { ApiFootballError, type ApiFootballErrorCode } from './api-football-key';

export interface ApiFootballEnvelope<T> {
    response?: T[];
    errors?: unknown;
    results?: number;
}

function messagesFromErrorValue(value: unknown): string[] {
    if (typeof value === 'string') {
        const message = value.trim();
        return message.length > 0 ? [message] : [];
    }
    if (Array.isArray(value)) {
        return value.flatMap(messagesFromErrorValue);
    }
    if (value !== null && typeof value === 'object') {
        return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
            const messages = messagesFromErrorValue(entry);
            return messages.map((message) => (key.length > 0 ? `${key}: ${message}` : message));
        });
    }
    return [];
}

/**
 * Gateway entry point for error extraction.
 *
 * Kept under a distinct name from the legacy `extractApiFootballErrors`
 * re-export so Bun's process-global `mock.module` calls for the public
 * wrappers cannot replace the binding the gateway relies on.
 */
export function collectApiFootballErrors(errors: unknown): string[] {
    return messagesFromErrorValue(errors);
}

/** Extract human-readable messages from the API's "errors" field. */
export function extractApiFootballErrors(errors: unknown): string[] {
    return collectApiFootballErrors(errors);
}

export function errorCodeForMessages(messages: string[]): ApiFootballErrorCode {
    return messages.some((message) => /(plan|limit|request|subscription|quota|rate)/i.test(message))
        ? 'PLAN_LIMIT'
        : 'API_FAILURE';
}

/**
 * Read an API-Football response. The API can return HTTP 200 or 403 with the
 * failure in the JSON "errors" field, so errors are checked before the HTTP
 * status. Messages are surfaced to the admin UI; the key is never included.
 *
 * Kept for callers/tests that already have a Response. The gateway performs
 * the same checks without consuming the body twice.
 */
export async function readApiFootballResponse<T>(
    res: Response,
    context: string,
): Promise<ApiFootballEnvelope<T>> {
    let body: ApiFootballEnvelope<T> | null = null;
    try {
        body = (await res.json()) as ApiFootballEnvelope<T>;
    } catch {
        body = null;
    }

    if (body !== null) {
        const messages = extractApiFootballErrors(body.errors);
        if (messages.length > 0) {
            throw new ApiFootballError(messages.join('; '), errorCodeForMessages(messages));
        }
    }

    if (!res.ok) {
        throw new ApiFootballError(
            `API-Football returned HTTP ${res.status} for ${context}`,
            'API_FAILURE',
        );
    }
    if (body === null) {
        throw new ApiFootballError('API-Football returned an unparseable response', 'API_FAILURE');
    }

    return body;
}
