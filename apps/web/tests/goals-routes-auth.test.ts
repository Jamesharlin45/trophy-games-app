import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { GET as getAccess } from '../app/api/admin/goals/access/route';
import { GET as getFixtures } from '../app/api/admin/goals/fixtures/route';
import { GET as getPredictions, POST as postPredictions } from '../app/api/admin/goals/predictions/route';
import { POST as postRun } from '../app/api/admin/goals/run/route';
import { shouldRequireAdmin } from '../proxy';

const PASSWORD = 'test-only-goals-admin-password';
let previousPassword: string | undefined;

beforeAll(() => {
    previousPassword = process.env.ADMIN_PASSWORD;
    process.env.ADMIN_PASSWORD = PASSWORD;
});

afterAll(() => {
    if (previousPassword === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = previousPassword;
});

function request(path: string, init: RequestInit = {}): Request {
    return new Request(`http://localhost${path}`, init);
}

describe('Goals Predictor route authentication', () => {
    it('protects the admin page through the deny-by-default proxy', () => {
        expect(shouldRequireAdmin('/goals')).toBe(true);
        expect(shouldRequireAdmin('/api/admin/goals/run')).toBe(true);
    });

    it('requires a session for the fixture list', async () => {
        const response = await getFixtures(request('/api/admin/goals/fixtures?date=2026-12-09'));
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toContain('Basic');
    });

    it('requires a session for the API access probe', async () => {
        const response = await getAccess(request('/api/admin/goals/access'));
        expect(response.status).toBe(401);
    });

    it('requires a session for the model run', async () => {
        const response = await postRun(request('/api/admin/goals/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json', host: 'localhost' },
            body: JSON.stringify({ date: '2026-12-09', matchIds: ['af-101'] }),
        }));
        expect(response.status).toBe(401);
    });

    it('requires a session for listing stored predictions', async () => {
        const response = await getPredictions(request('/api/admin/goals/predictions?date=2026-12-09'));
        expect(response.status).toBe(401);
    });

    it('requires a session for saving, publishing and removing predictions', async () => {
        for (const body of [
            { action: 'save-draft', draft: {} },
            { action: 'publish', predictionId: 'x', tier: 'vip', headline: 'correct_score' },
            { action: 'remove', predictionId: 'x' },
        ]) {
            const response = await postPredictions(request('/api/admin/goals/predictions', {
                method: 'POST',
                headers: { 'content-type': 'application/json', host: 'localhost' },
                body: JSON.stringify(body),
            }));
            expect(response.status).toBe(401);
        }
    });

    it('rejects a mutating request from a foreign origin with a valid-looking path', async () => {
        const response = await postRun(request('/api/admin/goals/run', {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: 'https://evil.example',
                host: 'localhost',
            },
            body: JSON.stringify({ date: '2026-12-09', matchIds: ['af-101'] }),
        }));
        expect(response.status).toBe(403);
    });
});
