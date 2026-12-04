import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { NextRequest } from 'next/server';
import {
    ADMIN_COOKIE_NAME,
    clearLoginFailures,
    isAdminRequestAuthorized,
    isLoginLocked,
    isSameOrigin,
    recordLoginFailure,
    requireAdmin,
    signSession,
    timingSafeStringEqual,
    verifySessionToken,
} from '../lib/admin-auth';
import { isCronRequestAuthorized } from '../lib/cron-auth';
import proxy, { shouldRequireAdmin } from '../proxy';

const PASSWORD = 'test-only-admin-password';
const previous: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
    if (!(key in previous)) previous[key] = process.env[key];
    process.env[key] = value;
}

function restoreEnv(): void {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
}

function basic(password: string): string {
    return `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;
}

function request(
    path: string,
    init: RequestInit & { headers?: Record<string, string> } = {},
): Request {
    return new Request(`http://localhost${path}`, init);
}

beforeAll(() => {
    setEnv('ADMIN_PASSWORD', PASSWORD);
    setEnv('CRON_SECRET', 'test-only-cron-secret');
});

afterAll(() => {
    restoreEnv();
});

describe('admin session signing', () => {
    it('accepts a freshly signed session and rejects tampering or expiry', async () => {
        const now = Date.now();
        const { token } = await signSession('admin', PASSWORD, now);
        expect(await verifySessionToken(token, PASSWORD, now)).toBe(true);
        expect(await verifySessionToken(token, 'different-password', now)).toBe(false);
        expect(await verifySessionToken(`${token}x`, PASSWORD, now)).toBe(false);
        expect(await verifySessionToken(token, PASSWORD, now + 9 * 60 * 60 * 1000)).toBe(false);
        expect(await verifySessionToken('not-a-token', PASSWORD, now)).toBe(false);
    });

    it('compares secrets without an early-exit equality check', async () => {
        expect(await timingSafeStringEqual('same-value', 'same-value')).toBe(true);
        expect(await timingSafeStringEqual('same-value', 'other-value')).toBe(false);
        expect(await timingSafeStringEqual('short', 'a-much-longer-value')).toBe(false);
    });
});

describe('CSRF origin guard', () => {
    it('allows reads and same-origin mutations, and rejects a foreign Origin', () => {
        expect(isSameOrigin(request('/api/admin/tokens'))).toBe(true);
        expect(isSameOrigin(request('/api/admin/tokens', {
            method: 'POST',
            headers: { origin: 'http://localhost', host: 'localhost' },
        }))).toBe(true);
        expect(isSameOrigin(request('/api/admin/tokens', {
            method: 'POST',
            headers: { origin: 'https://evil.example', host: 'localhost' },
        }))).toBe(false);
        expect(isSameOrigin(request('/api/admin/tokens', {
            method: 'POST',
            headers: { referer: 'https://evil.example/attack', host: 'localhost' },
        }))).toBe(false);
    });
});

describe('login lockout', () => {
    it('locks a key after the configured number of failures and clears on success', () => {
        const key = 'lockout-test-key';
        clearLoginFailures(key);
        for (let attempt = 0; attempt < 4; attempt += 1) {
            expect(isLoginLocked(key)).toBe(false);
            recordLoginFailure(key);
        }
        expect(isLoginLocked(key)).toBe(false);
        recordLoginFailure(key);
        expect(isLoginLocked(key)).toBe(true);
        clearLoginFailures(key);
        expect(isLoginLocked(key)).toBe(false);
    });
});

describe('requireAdmin (in-handler second layer)', () => {
    it('returns 503 when no admin password is configured', async () => {
        const saved = process.env.ADMIN_PASSWORD;
        delete process.env.ADMIN_PASSWORD;
        try {
            const denied = await requireAdmin(request('/api/admin/tokens'));
            expect(denied?.status).toBe(503);
        } finally {
            process.env.ADMIN_PASSWORD = saved;
        }
    });

    it('rejects missing, wrong and cross-origin credentials', async () => {
        expect((await requireAdmin(request('/api/admin/tokens')))?.status).toBe(401);
        expect((await requireAdmin(request('/api/admin/tokens', {
            headers: { authorization: basic('wrong-password') },
        })))?.status).toBe(401);
        expect((await requireAdmin(request('/api/admin/tokens', {
            method: 'POST',
            headers: {
                authorization: basic(PASSWORD),
                origin: 'https://evil.example',
                host: 'localhost',
            },
        })))?.status).toBe(403);
    });

    it('accepts valid Basic auth and a valid signed session cookie', async () => {
        expect(await requireAdmin(request('/api/admin/tokens', {
            headers: { authorization: basic(PASSWORD) },
        }))).toBeNull();

        const { token } = await signSession('admin', PASSWORD);
        expect(await requireAdmin(request('/api/admin/tokens', {
            headers: { cookie: `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}` },
        }))).toBeNull();
        expect(await isAdminRequestAuthorized(request('/api/admin/tokens', {
            headers: { cookie: `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}` },
        }))).toBe(true);
    });
});

describe('cron secret', () => {
    it('accepts the header and bearer forms only when they match', () => {
        expect(isCronRequestAuthorized(request('/api/cron/send-emails', {
            headers: { 'x-cron-secret': 'test-only-cron-secret' },
        }))).toBe(true);
        expect(isCronRequestAuthorized(request('/api/cron/send-emails', {
            headers: { authorization: 'Bearer test-only-cron-secret' },
        }))).toBe(true);
        expect(isCronRequestAuthorized(request('/api/cron/send-emails', {
            headers: { 'x-cron-secret': 'wrong' },
        }))).toBe(false);
        expect(isCronRequestAuthorized(request('/api/cron/send-emails'))).toBe(false);

        const saved = process.env.CRON_SECRET;
        delete process.env.CRON_SECRET;
        try {
            expect(isCronRequestAuthorized(request('/api/cron/send-emails', {
                headers: { 'x-cron-secret': 'test-only-cron-secret' },
            }))).toBe(false);
        } finally {
            process.env.CRON_SECRET = saved;
        }
    });
});

describe('proxy deny-by-default routing', () => {
    it('classifies public and protected paths', () => {
        for (const path of ['/api/app/users/by-device', '/api/cron/send-emails', '/admin/login', '/api/admin/auth/login', '/logo.png']) {
            expect(shouldRequireAdmin(path)).toBe(false);
        }
        for (const path of ['/api/stats', '/api/match-stats', '/api/admin/tokens', '/admin', '/admin/security']) {
            expect(shouldRequireAdmin(path)).toBe(true);
        }
    });

    it('returns 401 for a protected API route without credentials', async () => {
        const response = await proxy(new NextRequest('http://localhost/api/stats'));
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toContain('Basic');
    });

    it('redirects a protected page to the login screen with a safe next path', async () => {
        const response = await proxy(new NextRequest('http://localhost/admin/security?tab=log'));
        expect(response.status).toBe(307);
        const location = response.headers.get('location') ?? '';
        expect(location).toContain('/admin/login');
        expect(location).toContain('next=%2Fadmin%2Fsecurity');
    });

    it('lets public routes and static assets through', async () => {
        for (const path of ['/api/app/users/by-device', '/api/cron/send-emails', '/admin/login', '/logo.png']) {
            const response = await proxy(new NextRequest(`http://localhost${path}`));
            expect(response.status).toBe(200);
        }
    });

    it('lets a valid Basic credential through to a protected route', async () => {
        const response = await proxy(new NextRequest('http://localhost/api/stats', {
            headers: { authorization: basic(PASSWORD) },
        }));
        expect(response.status).toBe(200);
    });
});
