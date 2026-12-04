import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import type { MailOptions } from '../lib/mailer';
import { createFakeDb, type FakeDb, type Row } from './helpers/fake-supabase';

/**
 * Regression tests for "Approve & send token". The fake Supabase builder
 * rejects Date objects / non-ISO strings on timestamptz columns exactly like
 * PostgREST, so the original `.lte('send_after', new Date())` bug is
 * reproducible here without a database or a real SMTP server.
 */

const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = '33333333-3333-4333-8333-333333333333';
const REQUEST_EMAIL = 'Buyer@Example.com';
const USERNAME = 'Test Buyer';
const TOKEN_FROM_REQUEST = 'VIP-ABCDE-FGHJ-KLMN-PQRS';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

let db: FakeDb;
let providerAccepts = true;
const deliveries: string[] = [];
const afterTasks: Array<() => Promise<unknown>> = [];
const previousEnv: Record<string, string | undefined> = {};

mock.module('nodemailer', () => ({
    default: {
        createTransport: () => ({
            verify: async () => undefined,
            sendMail: async (options: MailOptions) => {
                deliveries.push(options.to);
                if (!providerAccepts) {
                    return {
                        accepted: [],
                        rejected: [options.to],
                        response: '550 rejected',
                        messageId: 'test-message-id',
                    };
                }
                return {
                    messageId: 'test-message-id',
                    response: '250 ok',
                    accepted: [options.to],
                    rejected: [],
                };
            },
        }),
    },
}));

mock.module('@/lib/db/client', () => ({ createDb: () => db.client }));
// Keep the real scheduler here: after() is mocked below, so approval only
// queues a task instead of sending twice, and the same task is asserted by the
// opportunistic trigger tests at the end of this file.
mock.module('@/lib/server-after', () => ({
    after: (task: () => Promise<unknown>) => { afterTasks.push(task); },
}));

const { sendDueEmails } = await import('../lib/db/email-outbox');
const { syncResults, hasPublishedTipAwaitingResult } = await import('../lib/sync-results');
const requestsRoute = await import('../app/api/admin/requests/route');
const emailRoute = await import('../app/api/admin/tokens/email/route');
const cronRoute = await import('../app/api/cron/send-emails/route');
const verifyRoute = await import('../app/api/app/tokens/verify-token/route');
const historyRoute = await import('../app/api/app/matches/history/route');
const { scheduleDueEmails, scheduleTokenEmail } = await import('../lib/email-opportunistic');

// Bun module mocks are process-global; restore them when this file finishes so
// later test files observe the real modules.
afterAll(() => {
    mock.restore();
});

function setEnv(key: string, value: string): void {
    if (!(key in previousEnv)) previousEnv[key] = process.env[key];
    process.env[key] = value;
}

beforeAll(() => {
    // Harmless dummy configuration; no real credentials or addresses are used.
    setEnv('SMTP_HOST', 'smtp.invalid');
    setEnv('SMTP_PORT', '587');
    setEnv('SMTP_USER', 'sender@example.com');
    setEnv('SMTP_PASS', 'dummy-local-test-value');
    setEnv('MAIL_FROM', 'sender@example.com');
    setEnv('CRON_SECRET', 'dummy-local-cron-secret');
    setEnv('API_FOOTBALL_KEY', 'x'.repeat(32));
    // Admin route handlers require a credential; Basic auth keeps these tests
    // simple and exercises the operator fallback path.
    setEnv('ADMIN_PASSWORD', 'dummy-local-admin-password');
});

afterAll(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

function now(): string {
    return new Date().toISOString();
}

function seedRequest(overrides: Row = {}): FakeDb {
    db = createFakeDb({
        membership_requests: [{
            id: REQUEST_ID,
            device_id: DEVICE_ID,
            username: USERNAME,
            email: REQUEST_EMAIL,
            type: 'vip',
            status: 'pending',
            requested_at: now(),
            created_at: now(),
            resolved_at: null,
            issued_token: null,
            revoked_at: null,
            ...overrides,
        }],
        users: [{
            id: '44444444-4444-4444-8444-444444444444',
            device_id: DEVICE_ID,
            username: USERNAME,
            is_blocked: false,
            failed_attempts: 0,
            last_active_at: null,
            last_failed_at: null,
            created_at: now(),
        }],
        access_tokens: [],
        email_outbox: [],
        sync_state: [],
        matches: [],
    });
    providerAccepts = true;
    deliveries.length = 0;
    afterTasks.length = 0;
    return db;
}

function jsonPost(path: string, body: Row): Request {
    const basic = Buffer.from('admin:dummy-local-admin-password').toString('base64');
    return new Request(`http://local${path}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            authorization: `Basic ${basic}`,
            host: 'local',
        },
        body: JSON.stringify(body),
    });
}

function stubFetch(): typeof fetch {
    return Object.assign(
        async () => new Response(JSON.stringify({ response: [], errors: [] }), {
            status: 200,
            headers: { 'x-ratelimit-requests-remaining': '90' },
        }),
        { preconnect: () => undefined },
    ) as unknown as typeof fetch;
}

async function approve(): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await requestsRoute.POST(jsonPost('/api/admin/requests', {
        requestId: REQUEST_ID,
        action: 'approve',
    }));
    return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function verify(token: string, deviceId: string): Promise<Record<string, unknown>> {
    const res = await verifyRoute.POST(jsonPost('/api/app/tokens/verify-token', {
        token,
        deviceId,
        username: USERNAME,
    }));
    return await res.json() as Record<string, unknown>;
}

function outboxRows(): Row[] {
    return db.rows('email_outbox');
}

function tokenRows(): Row[] {
    return db.rows('access_tokens');
}

function requestRow(): Row {
    return db.rows('membership_requests')[0] ?? {};
}

describe('due email sender (reproduces the timestamptz bug)', () => {
    it('picks up an ISO due row and marks it sent only after provider acceptance', async () => {
        seedRequest();
        db.rows('access_tokens').push({
            id: '55555555-5555-4555-8555-555555555555',
            token: TOKEN_FROM_REQUEST,
            device_id: DEVICE_ID,
            username: USERNAME,
            type: 'vip',
            is_active: true,
            is_claimed: false,
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
            revoked_at: null,
            created_at: now(),
        });
        db.rows('email_outbox').push({
            id: '66666666-6666-4666-8666-666666666666',
            token: TOKEN_FROM_REQUEST,
            to_email: 'buyer@example.com',
            subject: 'Trophy Games — Your Access Token',
            body_text: 'body',
            body_html: null,
            send_after: now(),
            sent_at: null,
            cancelled_at: null,
            attempts: 0,
            last_error: null,
            provider_response: null,
            message_id: null,
            created_at: now(),
        });

        const result = await sendDueEmails(db.client);
        expect(result.sent).toBe(1);
        expect(result.failed).toBe(0);
        const row = outboxRows()[0] ?? {};
        expect(typeof row.sent_at).toBe('string');
        expect(ISO.test(String(row.sent_at))).toBe(true);
        expect(row.message_id).toBe('test-message-id');
        expect(row.provider_response).toBe('250 ok');
        expect(deliveries).toEqual(['buyer@example.com']);
    });

    it('does not mark a row sent when the provider rejected the recipient', async () => {
        seedRequest();
        providerAccepts = false;
        db.rows('access_tokens').push({
            id: '55555555-5555-4555-8555-555555555555',
            token: TOKEN_FROM_REQUEST,
            device_id: DEVICE_ID,
            username: USERNAME,
            type: 'vip',
            is_active: true,
            is_claimed: false,
            expires_at: null,
            revoked_at: null,
            created_at: now(),
        });
        db.rows('email_outbox').push({
            id: '66666666-6666-4666-8666-666666666666',
            token: TOKEN_FROM_REQUEST,
            to_email: 'buyer@example.com',
            subject: 'subject',
            body_text: 'body',
            body_html: null,
            send_after: now(),
            sent_at: null,
            cancelled_at: null,
            attempts: 0,
            last_error: null,
            provider_response: null,
            message_id: null,
            created_at: now(),
        });

        const result = await sendDueEmails(db.client);
        expect(result.failed).toBe(1);
        expect(result.sent).toBe(0);
        expect(outboxRows()[0]?.sent_at).toBeNull();
        expect(String(outboxRows()[0]?.last_error)).toContain('Recipient was not accepted');
    });
});

describe('approve and verify token (reproduces token-not-found)', () => {
    it('creates a database-backed token, approves the request and mails the exact request address', async () => {
        seedRequest();
        const approved = await approve();
        expect(approved.status).toBe(200);
        expect(approved.body.success).toBe(true);
        const token = String(approved.body.token ?? '');
        expect(token.length > 0).toBe(true);

        // Read back from the database: the displayed token must really exist.
        expect(tokenRows()).toHaveLength(1);
        const stored = tokenRows()[0] ?? {};
        expect(stored.token).toBe(token);
        expect(stored.device_id).toBe(DEVICE_ID);
        expect(stored.username).toBe(USERNAME);
        expect(stored.is_active).toBe(true);
        expect(stored.revoked_at).toBeNull();
        expect(ISO.test(String(stored.created_at))).toBe(true);
        expect(requestRow().status).toBe('approved');
        expect(requestRow().issued_token).toBe(token);

        expect(outboxRows()).toHaveLength(1);
        const email = outboxRows()[0] ?? {};
        expect(email.to_email).toBe(REQUEST_EMAIL.toLowerCase());
        expect(ISO.test(String(email.send_after))).toBe(true);
        expect(ISO.test(String(email.created_at))).toBe(true);
        expect(email.sent_at !== null && ISO.test(String(email.sent_at))).toBe(true);
        expect(deliveries).toEqual([REQUEST_EMAIL.toLowerCase()]);

        for (const variant of [token, token.toUpperCase(), token.toLowerCase(), `  ${token}  `]) {
            const result = await verify(variant, DEVICE_ID);
            expect(result.valid).toBe(true);
        }
    });

    it('reports a device mismatch clearly instead of "Token not found"', async () => {
        seedRequest();
        const approved = await approve();
        const token = String(approved.body.token ?? '');
        const result = await verify(token, OTHER_DEVICE_ID);
        expect(result.valid).toBe(false);
        expect(String(result.reason ?? '')).toContain('belongs to another device');
        expect(String(result.reason ?? '')).not.toContain('Token not found');
    });

    it('keeps a valid approval when only the email fails and resend really retries', async () => {
        seedRequest();
        providerAccepts = false;
        const approved = await approve();
        expect(approved.status).toBe(200);
        expect(approved.body.success).toBe(true);
        const token = String(approved.body.token ?? '');
        expect(deliveries).toEqual([REQUEST_EMAIL.toLowerCase()]);
        expect(outboxRows()[0]?.last_error).not.toBeNull();
        expect(outboxRows()[0]?.sent_at).toBeNull();
        expect(String(approved.body.emailStatus)).toBe('failed');
        expect(String(approved.body.emailError ?? '')).toContain('Recipient was not accepted');
        expect(tokenRows()).toHaveLength(1);
        expect(requestRow().status).toBe('approved');
        expect(requestRow().issued_token).toBe(token);
        expect(String(outboxRows()[0]?.last_error)).toContain('Recipient was not accepted');
        expect((await verify(token, DEVICE_ID)).valid).toBe(true);

        providerAccepts = true;
        const resend = await emailRoute.POST(jsonPost('/api/admin/tokens/email', {
            token,
            email: 'admin-typo@example.com',
        }));
        const resent = await resend.json() as Record<string, unknown>;
        expect(resend.status).toBe(200);
        expect(resent.success).toBe(true);
        // Resend reuses the failed row, resets its attempts and sends again to
        // the canonical stored address, ignoring the typo in the admin dialog.
        expect(outboxRows()).toHaveLength(1);
        expect(outboxRows()[0]?.attempts).toBe(1);
        expect(outboxRows()[0]?.sent_at).not.toBeNull();
        expect(outboxRows().every((row) => ISO.test(String(row.send_after)))).toBe(true);
        expect(deliveries).toEqual([REQUEST_EMAIL.toLowerCase(), REQUEST_EMAIL.toLowerCase()]);
    });

    it('rolls back created rows and returns the real message on a fatal insert failure', async () => {
        seedRequest();
        db.failOn('access_tokens', 'insert', 'simulated token insert failure');
        const approved = await approve();
        expect(approved.status).toBe(500);
        expect(String(approved.body.error ?? '')).toContain('simulated token insert failure');
        expect('token' in approved.body).toBe(false);
        expect(tokenRows()).toHaveLength(0);
        expect(requestRow().status).toBe('pending');
        expect(requestRow().issued_token).toBeNull();
    });

    it('rolls back the token when the request update fails', async () => {
        seedRequest();
        db.failOn('membership_requests', 'update', 'simulated request update failure');
        const approved = await approve();
        expect(approved.status).toBe(500);
        expect(String(approved.body.error ?? '')).toContain('simulated request update failure');
        expect('token' in approved.body).toBe(false);
        expect(tokenRows()).toHaveLength(0);
        expect(requestRow().status).toBe('pending');
    });
});

describe('cron sender and results/history routes against the fake', () => {
    it('sends due emails from the cron route', async () => {
        seedRequest();
        db.rows('access_tokens').push({
            id: '55555555-5555-4555-8555-555555555555',
            token: TOKEN_FROM_REQUEST,
            device_id: DEVICE_ID,
            username: USERNAME,
            type: 'vip',
            is_active: true,
            is_claimed: false,
            expires_at: null,
            revoked_at: null,
            created_at: now(),
        });
        db.rows('email_outbox').push({
            id: '66666666-6666-4666-8666-666666666666',
            token: TOKEN_FROM_REQUEST,
            to_email: 'buyer@example.com',
            subject: 'subject',
            body_text: 'body',
            body_html: null,
            send_after: now(),
            sent_at: null,
            cancelled_at: null,
            attempts: 0,
            last_error: null,
            provider_response: null,
            message_id: null,
            created_at: now(),
        });
        const res = await cronRoute.GET(new Request('http://local/api/cron/send-emails', {
            headers: { 'x-cron-secret': 'dummy-local-cron-secret' },
        }));
        expect(res.status).toBe(200);
        const body = await res.json() as { sent?: number };
        expect(body.sent).toBe(1);
    });

    it('runs the results sync with ISO date filters and writes ISO markers', async () => {
        seedRequest();
        db.rows('matches').push({
            id: '77777777-7777-4777-8777-777777777777',
            external_id: 'af-123',
            tier: 'vip',
            status: 'Scheduled',
            result: null,
            is_history: false,
            kickoff: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
            match_date: now().slice(0, 10),
        });
        expect(await hasPublishedTipAwaitingResult(db.client)).toBe(true);
        const originalFetch = globalThis.fetch;
        globalThis.fetch = stubFetch();
        try {
            const result = await syncResults(db.client, { force: true });
            expect(result.errors).toEqual([]);
            expect(result.fetched).toBe(0);
        } finally {
            globalThis.fetch = originalFetch;
        }
        const marker = db.rows('sync_state')[0] ?? {};
        expect(ISO.test(String(marker.results_synced_at))).toBe(true);
        expect(ISO.test(String(marker.last_synced_at))).toBe(true);
    });

    it('serves the history route and runs its after() results-sync task', async () => {
        seedRequest();
        db.rows('matches').push({
            id: '88888888-8888-4888-8888-888888888888',
            external_id: 'af-999',
            home_team: 'Home',
            away_team: 'Away',
            league: 'Test League',
            kickoff: now(),
            score: '2-1',
            status: 'Finished',
            result: 'win',
            tier: 'free',
            is_history: true,
            match_date: now().slice(0, 10),
            ai_prediction: { prediction: 'Home', confidence: 70, reasoning: [], generatedAt: now() },
        });
        const res = await historyRoute.GET(new Request(`http://local/api/app/matches/history?date=${now().slice(0, 10)}`));
        expect(res.status).toBe(200);
        const body = await res.json() as { matches?: Row[] };
        expect(body.matches?.length).toBe(1);
        expect(afterTasks.length > 0).toBe(true);
        const originalFetch = globalThis.fetch;
        globalThis.fetch = stubFetch();
        try {
            for (const task of afterTasks.splice(0)) await task();
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});

describe('opportunistic email trigger', () => {
    it('runs the token send in after() with an ISO due filter', async () => {
        seedRequest();
        db.rows('access_tokens').push({
            id: '55555555-5555-4555-8555-555555555555',
            token: TOKEN_FROM_REQUEST,
            device_id: DEVICE_ID,
            username: USERNAME,
            type: 'vip',
            is_active: true,
            is_claimed: false,
            expires_at: null,
            revoked_at: null,
            created_at: now(),
        });
        db.rows('email_outbox').push({
            id: '66666666-6666-4666-8666-666666666666',
            token: TOKEN_FROM_REQUEST,
            to_email: 'buyer@example.com',
            subject: 'subject',
            body_text: 'body',
            body_html: null,
            send_after: now(),
            sent_at: null,
            cancelled_at: null,
            attempts: 0,
            last_error: null,
            provider_response: null,
            message_id: null,
            created_at: now(),
        });

        scheduleTokenEmail(TOKEN_FROM_REQUEST);
        expect(afterTasks).toHaveLength(1);
        for (const task of afterTasks.splice(0)) await task();
        expect(outboxRows()[0]?.sent_at).not.toBeNull();
        const dueCall = db.calls().find((call) => call.table === 'email_outbox'
            && call.filters.some((filter) => filter.column === 'send_after' && filter.op === 'lte'));
        expect(dueCall !== undefined).toBe(true);
        expect(typeof dueCall?.filters.find((filter) => filter.column === 'send_after')?.value).toBe('string');
    });

    it('schedules the general sweep too', () => {
        seedRequest();
        scheduleDueEmails();
        expect(afterTasks).toHaveLength(1);
    });
});
