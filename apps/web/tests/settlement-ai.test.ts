import { describe, expect, it } from 'bun:test';
import {
    createDeepSeekSettlementClient,
    isSettlementAiFatal,
    parseSettlementContent,
    SettlementAiFatalError,
    type SettlementAiRequest,
} from '../lib/settlement-ai';

const request: SettlementAiRequest = {
    market: 'Correct Score 2-1',
    homeTeam: 'Arsenal',
    awayTeam: 'Chelsea',
    homeScore: 2,
    awayScore: 1,
    htHomeScore: 1,
    htAwayScore: 0,
    status: 'Finished',
    statistics: 'corners 6-4',
};

function chatResponse(content: string, status = 200): Response {
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function emptyResponse(status: number): Response {
    return new Response('', { status });
}

const noDelay = async (): Promise<void> => {};

describe('parseSettlementContent', () => {
    it('accepts a valid won answer with a reason', () => {
        const parsed = parseSettlementContent('{"result":"won","reason":"Exact score matched."}');
        expect(parsed.outcome).toBe('won');
        expect(parsed.reason).toBe('Exact score matched.');
    });

    it('accepts a fenced JSON answer', () => {
        const parsed = parseSettlementContent('```json\n{"result":"lost","reason":"Score differed."}\n```');
        expect(parsed.outcome).toBe('lost');
    });

    it('leaves an unknown answer pending', () => {
        const parsed = parseSettlementContent('{"result":"unknown","reason":"Insufficient data."}');
        expect(parsed.outcome).toBe(null);
        expect(parsed.reason).toBe('Insufficient data.');
    });

    it('leaves invalid JSON pending', () => {
        const parsed = parseSettlementContent('not json at all');
        expect(parsed.outcome).toBe(null);
        expect(parsed.reason).toContain('invalid JSON');
    });

    it('rejects won without a reason', () => {
        const parsed = parseSettlementContent('{"result":"won","reason":""}');
        expect(parsed.outcome).toBe(null);
        expect(parsed.reason).toContain('required reason');
    });

    it('rejects an unrecognised result value', () => {
        const parsed = parseSettlementContent('{"result":"maybe","reason":"Unsure."}');
        expect(parsed.outcome).toBe(null);
        expect(parsed.reason).toContain('unknown result');
    });

    it('rejects a non-object payload', () => {
        const parsed = parseSettlementContent('["won"]');
        expect(parsed.outcome).toBe(null);
    });
});

describe('createDeepSeekSettlementClient', () => {
    it('returns null without an API key', () => {
        expect(createDeepSeekSettlementClient({ apiKey: '' })).toBe(null);
    });

    it('returns a won outcome from valid JSON', async () => {
        const calls: RequestInit[] = [];
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
                calls.push(init ?? {});
                return chatResponse('{"result":"won","reason":"Exact score matched."}');
            }) as unknown as typeof fetch,
        });
        expect(client).not.toBe(null);
        const answer = await client!.settle(request);
        expect(answer.outcome).toBe('won');
        expect(answer.reason).toBe('Exact score matched.');
        expect(calls).toHaveLength(1);
    });

    it('sends a deterministic, non-web prompt', async () => {
        let body: Record<string, unknown> = {};
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
                body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
                return chatResponse('{"result":"lost","reason":"Score differed."}');
            }) as unknown as typeof fetch,
        });
        await client!.settle(request);
        expect(body.temperature).toBe(0);
        expect(body.thinking).toEqual({ type: 'disabled' });
        expect(body.response_format).toEqual({ type: 'json_object' });
        const messages = body.messages as Array<{ content: string }>;
        expect(messages[1].content).toContain('Do not browse the web');
        expect(messages[1].content).toContain('corners 6-4');
    });

    it('leaves a valid "unknown" answer pending', async () => {
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async () => chatResponse('{"result":"unknown","reason":"Need more data."}')) as unknown as typeof fetch,
        });
        const answer = await client!.settle(request);
        expect(answer.outcome).toBe(null);
        expect(answer.reason).toBe('Need more data.');
    });

    it('leaves invalid JSON pending', async () => {
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async () => chatResponse('the score was two one')) as unknown as typeof fetch,
        });
        const answer = await client!.settle(request);
        expect(answer.outcome).toBe(null);
        expect(answer.reason).toContain('invalid JSON');
    });

    it('throws a fatal error on HTTP 401', async () => {
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async () => emptyResponse(401)) as unknown as typeof fetch,
        });
        let caught: unknown;
        try {
            await client!.settle(request);
        } catch (error) {
            caught = error;
        }
        expect(caught instanceof SettlementAiFatalError).toBe(true);
        expect(isSettlementAiFatal(caught)).toBe(true);
        expect((caught as SettlementAiFatalError).status).toBe(401);
    });

    it('throws a fatal error on HTTP 402', async () => {
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async () => emptyResponse(402)) as unknown as typeof fetch,
        });
        let caught: unknown;
        try {
            await client!.settle(request);
        } catch (error) {
            caught = error;
        }
        expect(isSettlementAiFatal(caught)).toBe(true);
        expect((caught as SettlementAiFatalError).status).toBe(402);
    });

    it('retries HTTP 429 and then succeeds', async () => {
        let attempts = 0;
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async () => {
                attempts += 1;
                if (attempts === 1) return emptyResponse(429);
                return chatResponse('{"result":"void","reason":"Match abandoned."}');
            }) as unknown as typeof fetch,
        });
        const answer = await client!.settle(request);
        expect(attempts).toBe(2);
        expect(answer.outcome).toBe('void');
    });

    it('retries HTTP 500 and gives up with a pending reason', async () => {
        let attempts = 0;
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            maxAttempts: 3,
            fetchImpl: (async () => {
                attempts += 1;
                return emptyResponse(500);
            }) as unknown as typeof fetch,
        });
        const answer = await client!.settle(request);
        expect(attempts).toBe(3);
        expect(answer.outcome).toBe(null);
        expect(answer.reason).toContain('HTTP 500');
    });

    it('retries a network failure and gives up pending', async () => {
        let attempts = 0;
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            maxAttempts: 2,
            fetchImpl: (async () => {
                attempts += 1;
                throw new Error('offline');
            }) as unknown as typeof fetch,
        });
        const answer = await client!.settle(request);
        expect(attempts).toBe(2);
        expect(answer.outcome).toBe(null);
    });

    it('does not retry a non-retryable 400', async () => {
        let attempts = 0;
        const client = createDeepSeekSettlementClient({
            apiKey: 'test-key',
            delay: noDelay,
            fetchImpl: (async () => {
                attempts += 1;
                return emptyResponse(400);
            }) as unknown as typeof fetch,
        });
        const answer = await client!.settle(request);
        expect(attempts).toBe(1);
        expect(answer.outcome).toBe(null);
        expect(answer.reason).toContain('HTTP 400');
    });
});
