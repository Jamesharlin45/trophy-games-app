/**
 * Analysis/history screen tests.
 *
 * The screen must render finished tips for the phone's local day, send the
 * local timezone offset, expose tier filters, and apply the same tier lock
 * rules as the rest of the app — while still showing the result badge.
 * Assertions go through helpers/visibility so a collapsed wrapper cannot
 * make a "rendered" element pass while occupying zero pixels.
 */

import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import type { HistoryResponse } from '../src/api/client';

jest.mock('expo-router', () => require('./helpers/mockModules').createRouterMock());
jest.mock('@react-native-async-storage/async-storage', () => require('./helpers/mockModules').createStorageMock());
jest.mock('lucide-react-native', () => require('./helpers/mockModules').createLucideMock());
jest.mock('@expo/vector-icons', () => require('./helpers/mockModules').createVectorIconsMock());
jest.mock('../src/hooks/useIap', () => require('./helpers/mockModules').createIapMock());
jest.mock('../src/utils/deviceId', () => ({ getDeviceId: async () => 'test-device-id' }));
jest.mock('../src/hooks/useRestorePurchases', () => ({ useRestorePurchases: () => {} }));
jest.mock('../src/hooks/usePlanPrices', () => ({
    __esModule: true,
    default: () => ({ prices: {}, refresh: () => {} }),
    usePlanPrices: () => ({ prices: {}, refresh: () => {} }),
}));
jest.mock('expo-application', () => ({
    applicationId: 'com.trophy.games',
    nativeApplicationVersion: '1.0.0',
    applicationName: 'Trophy Games',
}));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }));
jest.mock('expo-sharing', () => ({ isAvailableAsync: async () => false, shareAsync: async () => {} }));
jest.mock('expo-linking', () => ({ openURL: async () => true }));
jest.mock('expo-clipboard', () => ({ setStringAsync: async () => true, getStringAsync: async () => '' }));
jest.mock('../src/api/footystats', () => ({ fetchMatchStats: async () => null }));

// The real useSafeAreaInsets throws without a provider; screens need it.
jest.mock('react-native-safe-area-context', () => {
    const ReactModule = require('react');
    const { View: HostView } = require('react-native');
    return {
        __esModule: true,
        SafeAreaProvider: ({ children }: { children?: unknown }) =>
            ReactModule.createElement(HostView, null, children),
        SafeAreaView: ({ children, ...props }: { children?: unknown; [k: string]: unknown }) =>
            ReactModule.createElement(HostView, props, children),
        useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
    };
});
jest.mock('../src/api/client', () => {
    const actual = jest.requireActual('../src/api/client');
    return require('./helpers/mockModules').createApiMock(actual);
});

import WinsScreen from '../src/app/(tabs)/wins';
import { ThemeProvider } from '../src/context/ThemeContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { UserProvider } from '../src/context/UserContext';
import { DialogProvider } from '../src/context/DialogContext';
import { MembershipProvider } from '../src/context/MembershipContext';
import { FIXTURE_A_UPCOMING_FREE } from './helpers/fixtures';
import { env, resetEnv, todayKey } from './helpers/testEnv';
import { expectTextVisible, expectVisible } from './helpers/visibility';
import i18n from '../src/locales';

const TODAY = todayKey();
type HistoryMatch = HistoryResponse['matches'][number];

function historyMatch(overrides: Partial<HistoryMatch> = {}): HistoryMatch {
    return {
        ...FIXTURE_A_UPCOMING_FREE,
        id: 'analysis-match',
        matchDate: TODAY,
        timestamp: `${TODAY}T19:00:00Z`,
        status: 'FT',
        matchType: 'free',
        homeScore: 2,
        awayScore: 1,
        aiPrediction: {
            prediction: 'Home wins',
            confidence: 62,
            reasoning: ['Form'],
            generatedAt: '2026-11-20T08:00:00Z',
            pick: 'Home or draw',
        },
        ...overrides,
    };
}

async function renderAnalysis() {
    return await render(
        <ThemeProvider>
            <LanguageProvider>
                <UserProvider>
                    <MembershipProvider>
                        <DialogProvider>
                        <WinsScreen />
                    </DialogProvider>
                    </MembershipProvider>
                </UserProvider>
            </LanguageProvider>
        </ThemeProvider>,
    );
}

describe('Analysis finished-match feed', () => {
    beforeEach(() => {
        resetEnv();
        jest.clearAllMocks();
        i18n.locale = 'en';
    });

    it('sends the local timezone offset and shows PENDING, WON and LOST with final scores', async () => {
        env.history = {
            matches: [
                historyMatch({
                    id: 'm-pending',
                    homeTeam: 'Pending FC',
                    awayTeam: 'Pending Rivals',
                    result: 'pending',
                    homeScore: 1,
                    awayScore: 1,
                }),
                historyMatch({
                    id: 'm-win',
                    homeTeam: 'Win FC',
                    awayTeam: 'Win Rivals',
                    result: 'win',
                    homeScore: 2,
                    awayScore: 1,
                }),
                historyMatch({
                    id: 'm-loss',
                    homeTeam: 'Loss FC',
                    awayTeam: 'Loss Rivals',
                    result: 'lose',
                    homeScore: 0,
                    awayScore: 2,
                }),
            ],
            strikeRate: 0,
            strikeRate30d: 0,
        };

        const screen = await renderAnalysis();
        await waitFor(() => expect(env.historyCallCount).toBeGreaterThan(0));

        expect(env.lastHistoryTz).toBe(new Date().getTimezoneOffset());
        expectTextVisible(screen, 'PENDING');
        expectTextVisible(screen, 'WON');
        expectTextVisible(screen, 'LOST');
        expectTextVisible(screen, '1-1');
        expectTextVisible(screen, '2-1');
        expectTextVisible(screen, '0-2');
        for (const team of ['Pending FC', 'Win FC', 'Loss FC']) {
            expectVisible(screen.getByText(team));
        }
    });

    it('exposes All / Free / VIP / Premium chips and recomputes strike rate for the selected chip', async () => {
        env.history = {
            matches: [
                historyMatch({
                    id: 'm-free',
                    homeTeam: 'Free FC',
                    matchType: 'free',
                    result: 'win',
                    homeScore: 1,
                    awayScore: 0,
                }),
                historyMatch({
                    id: 'm-vip',
                    homeTeam: 'VIP FC',
                    matchType: 'vip',
                    result: 'lose',
                    homeScore: 0,
                    awayScore: 2,
                }),
                historyMatch({
                    id: 'm-paid',
                    homeTeam: 'Premium FC',
                    matchType: 'paid',
                    result: 'win',
                    homeScore: 2,
                    awayScore: 0,
                }),
            ],
            strikeRate: 33,
            strikeRate30d: 44,
        };

        const screen = await renderAnalysis();
        await waitFor(() => expectVisible(screen.getByText('67%')));

        for (const id of ['all', 'free', 'vip', 'paid']) {
            expectVisible(screen.getByTestId(`analysis-filter-${id}`));
        }
        expectTextVisible(screen, /^FREE$/);
        expectTextVisible(screen, /^VIP$/);
        expectTextVisible(screen, /^PREMIUM$/);

        const vipChip = screen.getByTestId('analysis-filter-vip');
        await act(async () => { fireEvent.press(vipChip); });
        expectVisible(screen.getByText('0%'));
        expectVisible(screen.getByText('VIP FC'));
        expect(screen.queryByText('Free FC')).toBeNull();
        expect(screen.queryByText('Premium FC')).toBeNull();

        const allChip = screen.getByTestId('analysis-filter-all');
        await act(async () => { fireEvent.press(allChip); });
        expectVisible(screen.getByText('67%'));
        expectVisible(screen.getByText('Free FC'));
        expectVisible(screen.getByText('Premium FC'));
    });

    it('masks locked VIP and Premium picks for non-members but still shows tier badges and results', async () => {
        env.membership = { vip: { status: 'none' }, paid: { status: 'none' } };
        env.history = {
            matches: [
                historyMatch({
                    id: 'm-vip',
                    homeTeam: 'VIP FC',
                    matchType: 'vip',
                    result: 'win',
                    homeScore: 2,
                    awayScore: 1,
                    aiPrediction: {
                        prediction: 'VIP analysis',
                        confidence: 70,
                        reasoning: [],
                        generatedAt: '2026-11-20T08:00:00Z',
                        pick: 'VIP secret pick',
                    },
                }),
                historyMatch({
                    id: 'm-paid',
                    homeTeam: 'Premium FC',
                    matchType: 'paid',
                    result: 'lose',
                    homeScore: 0,
                    awayScore: 1,
                    aiPrediction: {
                        prediction: 'Premium analysis',
                        confidence: 60,
                        reasoning: [],
                        generatedAt: '2026-11-20T08:00:00Z',
                        pick: 'Premium secret pick',
                    },
                }),
            ],
            strikeRate: 0,
            strikeRate30d: 0,
        };

        const screen = await renderAnalysis();
        await waitFor(() => expect(screen.getAllByTestId('tier-lock-icon').length).toBeGreaterThanOrEqual(2));

        expectTextVisible(screen, /^VIP$/);
        expectTextVisible(screen, /^PREMIUM$/);
        expectTextVisible(screen, 'WON');
        expectTextVisible(screen, 'LOST');
        expectTextVisible(screen, 'Prediction locked');
        expectTextVisible(screen, 'Unlock');
        expect(screen.queryByText('VIP secret pick')).toBeNull();
        expect(screen.queryByText('Premium secret pick')).toBeNull();
    });

    it('shows VIP and Premium picks unlocked with results for active members', async () => {
        env.membership = { vip: { status: 'active' }, paid: { status: 'active' } };
        env.history = {
            matches: [
                historyMatch({
                    id: 'm-vip',
                    homeTeam: 'VIP FC',
                    matchType: 'vip',
                    result: 'win',
                    homeScore: 2,
                    awayScore: 0,
                    aiPrediction: {
                        prediction: 'VIP analysis',
                        confidence: 70,
                        reasoning: [],
                        generatedAt: '2026-11-20T08:00:00Z',
                        pick: 'VIP member pick',
                    },
                }),
                historyMatch({
                    id: 'm-paid',
                    homeTeam: 'Premium FC',
                    matchType: 'paid',
                    result: 'lose',
                    homeScore: 1,
                    awayScore: 3,
                    aiPrediction: {
                        prediction: 'Premium analysis',
                        confidence: 60,
                        reasoning: [],
                        generatedAt: '2026-11-20T08:00:00Z',
                        pick: 'Premium member pick',
                    },
                }),
            ],
            strikeRate: 0,
            strikeRate30d: 0,
        };

        const screen = await renderAnalysis();
        await waitFor(() => expectTextVisible(screen, 'VIP member pick'));

        expectTextVisible(screen, 'Premium member pick');
        expectTextVisible(screen, 'WON');
        expectTextVisible(screen, 'LOST');
        expect(screen.queryAllByTestId('tier-lock-icon')).toHaveLength(0);
        expect(screen.queryByText('Prediction locked')).toBeNull();
        expect(screen.queryByText('Unlock')).toBeNull();
    });

    it('shows the lock for server-masked predictions without crashing', async () => {
        env.membership = { vip: { status: 'none' }, paid: { status: 'none' } };
        env.history = {
            matches: [
                historyMatch({
                    id: 'm-vip-masked',
                    homeTeam: 'Masked VIP FC',
                    matchType: 'vip',
                    result: 'pending',
                    aiPrediction: { locked: true },
                }),
                historyMatch({
                    id: 'm-paid-masked',
                    homeTeam: 'Masked Premium FC',
                    matchType: 'paid',
                    result: 'pending',
                    aiPrediction: null,
                }),
            ],
            strikeRate: 0,
            strikeRate30d: 0,
        };

        const screen = await renderAnalysis();
        await waitFor(() => expectTextVisible(screen, 'Prediction locked'));

        expectVisible(screen.getByText('Masked VIP FC'));
        expectVisible(screen.getByText('Masked Premium FC'));
        expect(screen.queryAllByTestId('tier-lock-icon').length).toBeGreaterThanOrEqual(2);
        expect(screen.queryAllByText('Unlock').length).toBeGreaterThanOrEqual(2);
    });

    it('opens match details from a finished row with the final score in the payload', async () => {
        env.history = {
            matches: [historyMatch({
                id: 'm-detail',
                homeTeam: 'Detail FC',
                awayTeam: 'Detail Rivals',
                result: 'win',
                homeScore: 3,
                awayScore: 1,
            })],
            strikeRate: 100,
            strikeRate30d: 100,
        };
        const pushed: unknown[][] = [];
        env.routerPush = (...args: unknown[]) => { pushed.push(args); };

        const screen = await renderAnalysis();
        const row = screen.getByLabelText('Detail FC vs Detail Rivals');
        expectVisible(row);
        await act(async () => { fireEvent.press(row); });

        expect(pushed).toHaveLength(1);
        const target = pushed[0][0] as { pathname?: string; params?: { id?: string; matchData?: string } };
        expect(target.pathname).toBe('/match/[id]');
        expect(target.params?.id).toBe('m-detail');
        const passedMatch = JSON.parse(decodeURIComponent(target.params?.matchData ?? '')) as {
            homeScore?: number;
            awayScore?: number;
            result?: string;
        };
        expect(passedMatch).toMatchObject({ homeScore: 3, awayScore: 1, result: 'win' });
    });
});
