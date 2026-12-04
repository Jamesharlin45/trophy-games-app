import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { ADMIN_COOKIE_NAME } from '../lib/admin-auth';
import * as loginRoute from '../app/api/admin/auth/login/route';
import * as logoutRoute from '../app/api/admin/auth/logout/route';

const PASSWORD = 'route-test-admin-password';
const previous: Record<string, string | undefined> = {};

function setEnv(key: string, value: string): void {
    if (!(key in previous)) previous[key] = process.env[key];
    process.env[key] = value;
}

function post(
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
): Request {
    return new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'localhost', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
    });
}

beforeAll(() => {
    setEnv('ADMIN_PASSWORD', PASSWORD);
    setEnv('ADMIN_SESSION_SECRET', 'route-test-session-secret');
});

afterAll(() => {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

describe('POST /api/admin/auth/login', () => {
    it('sets an httpOnly strict session cookie for the correct password', async () => {
        const response = await loginRoute.POST(post('/api/admin/auth/login', {
            username: 'admin',
            password: PASSWORD,
        }, { 'x-forwarded-for': '198.51.100.1' }));
        expect(response.status).toBe(200);
        const setCookie = response.headers.get('set-cookie') ?? '';
        expect(setCookie).toContain(ADMIN_COOKIE_NAME);
        expect(setCookie.toLowerCase()).toContain('httponly');
        expect(setCookie.toLowerCase()).toContain('samesite=strict');
    });

    it('rejects a wrong password without revealing which field failed', async () => {
        const response = await loginRoute.POST(post('/api/admin/auth/login', {
            username: 'admin',
            password: 'wrong-password',
        }, { 'x-forwarded-for': '198.51.100.2' }));
        expect(response.status).toBe(401);
        const body = await response.json() as { error?: string };
        expect(body.error).toBe('Invalid credentials');
        expect(response.headers.get('set-cookie')).toBeNull();
    });

    it('locks an IP after five failures, including a later correct password', async () => {
        const ip = '198.51.100.3';
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const response = await loginRoute.POST(post('/api/admin/auth/login', {
                password: 'wrong-password',
            }, { 'x-forwarded-for': ip }));
            expect(response.status).toBe(401);
        }
        const locked = await loginRoute.POST(post('/api/admin/auth/login', {
            password: PASSWORD,
        }, { 'x-forwarded-for': ip }));
        expect(locked.status).toBe(429);
        expect(locked.headers.get('set-cookie')).toBeNull();
    });

    it('rejects a cross-origin login attempt with 403', async () => {
        const response = await loginRoute.POST(post('/api/admin/auth/login', {
            password: PASSWORD,
        }, { origin: 'https://evil.example', 'x-forwarded-for': '198.51.100.4' }));
        expect(response.status).toBe(403);
    });

    it('returns 503 when the admin password is not configured', async () => {
        const saved = process.env.ADMIN_PASSWORD;
        delete process.env.ADMIN_PASSWORD;
        try {
            const response = await loginRoute.POST(post('/api/admin/auth/login', {
                password: 'anything',
            }, { 'x-forwarded-for': '198.51.100.5' }));
            expect(response.status).toBe(503);
        } finally {
            process.env.ADMIN_PASSWORD = saved;
        }
    });
});

describe('POST /api/admin/auth/logout', () => {
    it('clears the session cookie', async () => {
        const response = await logoutRoute.POST(post('/api/admin/auth/logout', {}, {
            'x-forwarded-for': '198.51.100.6',
        }));
        expect(response.status).toBe(200);
        const setCookie = response.headers.get('set-cookie') ?? '';
        expect(setCookie).toContain(`${ADMIN_COOKIE_NAME}=`);
        expect(setCookie.toLowerCase()).toContain('max-age=0');
    });

    it('rejects a cross-origin logout attempt', async () => {
        const response = await logoutRoute.POST(post('/api/admin/auth/logout', {}, {
            origin: 'https://evil.example',
        }));
        expect(response.status).toBe(403);
    });
});
