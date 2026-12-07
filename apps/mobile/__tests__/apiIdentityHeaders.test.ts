/**
 * Every `/api/app/*` request must identify the caller so the server can decide
 * membership itself: X-Device-Id (the install UUID), X-App-Version and
 * X-App-Build. The device id is never logged, and a failure to read it only
 * omits that one header.
 */

interface FetchCall {
    url: string;
    init?: RequestInit;
}

const DEVICE_ID = '3f1c2a4e-8b7d-4c6a-9f10-2d4e6a8c0b13';

const mockGetDeviceId = jest.fn(async (): Promise<string> => DEVICE_ID);

jest.mock('../src/utils/deviceId', () => ({
    getDeviceId: () => mockGetDeviceId(),
}));

jest.mock('expo-application', () => ({
    nativeApplicationVersion: '1.0.3',
    nativeBuildVersion: '54',
}));

jest.mock('expo-constants', () => ({
    __esModule: true,
    default: { expoConfig: { version: '1.0.3' } },
}));

function response(body: unknown, status = 200): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(body),
    } as Response;
}

function headersOf(call: FetchCall): Record<string, string> {
    return (call.init?.headers ?? {}) as Record<string, string>;
}

describe('API identification headers', () => {
    const originalEnv = process.env.EXPO_PUBLIC_API_URL;
    let calls: FetchCall[];
    let client: typeof import('../src/api/client');

    beforeEach(() => {
        calls = [];
        mockGetDeviceId.mockReset();
        mockGetDeviceId.mockResolvedValue(DEVICE_ID);
        process.env.EXPO_PUBLIC_API_URL = 'https://api.example.test';
        jest.resetModules();
        jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            calls.push({ url: String(url), init: init as RequestInit | undefined });
            return response([]);
        });
        client = require('../src/api/client') as typeof import('../src/api/client');
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    afterAll(() => {
        if (originalEnv === undefined) delete process.env.EXPO_PUBLIC_API_URL;
        else process.env.EXPO_PUBLIC_API_URL = originalEnv;
    });

    it('sends X-Device-Id, X-App-Version and X-App-Build on a sample of calls', async () => {
        await client.api.matches.byTypeAndDate('vip', '2026-12-07', 50);
        await client.api.matches.byId('match-1');
        await client.api.tokens.verifyToken('VIP-SECRET-TOKEN', DEVICE_ID);
        await client.api.purchases.recordPurchase({
            deviceId: DEVICE_ID,
            productId: 'com.khanblair.trophygames.vip.monthly',
            purchaseToken: 'purchase-token-value',
        });
        await client.api.alerts.getAlerts(DEVICE_ID);

        expect(calls).toHaveLength(5);
        for (const call of calls) {
            expect(call.url.startsWith('https://api.example.test/api/app/')).toBe(true);
            const headers = headersOf(call);
            expect(headers['X-Device-Id']).toBe(DEVICE_ID);
            expect(headers['X-App-Version']).toBe('1.0.3');
            expect(headers['X-App-Build']).toBe('54');
            expect(headers.Accept).toBe('application/json');
        }
    });

    it('omits only X-Device-Id when getDeviceId fails', async () => {
        mockGetDeviceId.mockRejectedValueOnce(new Error('secure storage unavailable'));

        await client.api.matches.byDate('2026-12-07');

        const headers = headersOf(calls[0]);
        expect(headers).not.toHaveProperty('X-Device-Id');
        expect(headers['X-App-Version']).toBe('1.0.3');
        expect(headers['X-App-Build']).toBe('54');
    });

    it('never logs the device id or token values', async () => {
        const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
            jest.spyOn(console, method).mockImplementation(() => {}),
        );

        await client.api.tokens.verifyToken('VIP-SECRET-TOKEN', DEVICE_ID);

        const logged = consoleSpies.flatMap((spy) =>
            spy.mock.calls.map((args) => args.map((arg) => String(arg)).join(' ')),
        );
        expect(logged.some((line) => line.includes(DEVICE_ID))).toBe(false);
        expect(logged.some((line) => line.includes('VIP-SECRET-TOKEN'))).toBe(false);
    });
});
