/**
 * Repro + regression: membership locking must be decided by one provider.
 *
 * The bug: tabs read membership via getDeviceId() (secure-store UUID) while
 * the match details page read it via useMembershipAccess() which built a
 * different device id (applicationId + version). Same member therefore saw
 * "ACCESS ACTIVE" on tabs but "Prediction locked" on details. The Unlock
 * button also did nothing useful.
 */

import React, { act } from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import type { MatchData } from '@trophy-games/shared';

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

import MatchDetailScreen from '../src/app/match/[id]';
import VIPTipsScreen from '../src/app/(tabs)/vip';
import MembershipStoreScreen from '../src/app/(tabs)/market';
import { api } from '../src/api/client';
import { ThemeProvider } from '../src/context/ThemeContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { UserProvider } from '../src/context/UserContext';
import { DialogProvider } from '../src/context/DialogContext';
import { MembershipProvider } from '../src/context/MembershipContext';
import { env, resetEnv, todayKey } from './helpers/testEnv';
import { expectTextVisible } from './helpers/visibility';
import i18n from '../src/locales';
import { FIXTURE_A_UPCOMING_FREE, FIXTURE_D_UPCOMING_VIP_LOCKED } from './helpers/fixtures';

const TODAY = todayKey();

function vipMatch(): MatchData {
    return {
        ...FIXTURE_D_UPCOMING_VIP_LOCKED,
        id: 'vip-match-1',
        matchType: 'vip',
        matchDate: TODAY,
        timestamp: `${TODAY}T19:00:00Z`,
        status: 'Scheduled',
        aiPrediction: {
            prediction: 'Over 2.5 goals',
            pick: 'Over 2.5 goals',
            confidence: 80,
            reasoning: ['Open game'],
            suggestedBet: 'Over 2.5',
            generatedAt: new Date().toISOString(),
        },
    };
}

function paidMatch(): MatchData {
    return {
        ...FIXTURE_D_UPCOMING_VIP_LOCKED,
        id: 'paid-match-1',
        matchType: 'paid',
        matchDate: TODAY,
        timestamp: `${TODAY}T19:00:00Z`,
        status: 'Scheduled',
        aiPrediction: {
            prediction: 'Home win',
            pick: 'Home win',
            confidence: 75,
            reasoning: ['Strong home side'],
            suggestedBet: '1',
            generatedAt: new Date().toISOString(),
        },
    };
}

function freeMatch(): MatchData {
    return {
        ...FIXTURE_A_UPCOMING_FREE,
        id: 'free-match-1',
        matchDate: TODAY,
        timestamp: `${TODAY}T19:00:00Z`,
        status: 'Scheduled',
    };
}

async function renderWithProviders(ui: React.ReactElement) {
    const result = await render(
        <ThemeProvider>
            <LanguageProvider>
                <UserProvider>
                    <MembershipProvider>
                        <DialogProvider>{ui}</DialogProvider>
                    </MembershipProvider>
                </UserProvider>
            </LanguageProvider>
        </ThemeProvider>,
    );
    // Let provider/deviceId/membership fetch settle.
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return result;
}

async function renderMatchDetail(match: MatchData, matchDataParam: string | undefined = encodeURIComponent(JSON.stringify(match))) {
    env.route = { id: match.id, matchData: matchDataParam };
    env.byId = match;
    return renderWithProviders(<MatchDetailScreen />);
}

describe('membership locking uses one provider (video repro)', () => {
    beforeEach(() => {
        resetEnv();
        jest.clearAllMocks();
        i18n.locale = 'en';
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('member VIP sees VIP match unlocked in details (not "Prediction locked")', async () => {
        env.membership.vip = { status: 'active' };
        env.membership.paid = { status: 'none' };
        const screen = await renderMatchDetail(vipMatch());
        expect(screen.queryByText('Prediction locked')).toBeNull();
        expect(screen.queryByText('Unlock with VIP')).toBeNull();
        expectTextVisible(screen, 'Over 2.5 goals');
    });

    it('member Paid sees Paid/Premium match unlocked in details', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'active' };
        const screen = await renderMatchDetail(paidMatch());
        expect(screen.queryByText('Prediction locked')).toBeNull();
        expect(screen.queryByText('Unlock with Premium')).toBeNull();
        expectTextVisible(screen, 'Home win');
    });

    it('member with both VIP and Paid sees both tiers unlocked', async () => {
        env.membership.vip = { status: 'active' };
        env.membership.paid = { status: 'active' };
        const vip = await renderMatchDetail(vipMatch());
        expect(vip.queryByText('Prediction locked')).toBeNull();

        const paid = await renderMatchDetail(paidMatch());
        expect(paid.queryByText('Prediction locked')).toBeNull();
    });

    it('non-member sees lock on VIP and Paid matches', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        const vip = await renderMatchDetail(vipMatch());
        expectTextVisible(vip, 'Prediction locked');
        expectTextVisible(vip, 'Unlock with VIP');

        const paid = await renderMatchDetail(paidMatch());
        expectTextVisible(paid, 'Prediction locked');
        expectTextVisible(paid, 'Unlock with Premium');
    });

    it('loading membership shows skeleton, never the lock', async () => {
        env.membershipMode = 'never';
        env.matchesMode = 'resolve';
        const screen = await renderMatchDetail(vipMatch());
        expect(screen.queryByText('Prediction locked')).toBeNull();
        expect(screen.queryByText('Unlock with VIP')).toBeNull();
    });

    it('error membership status (no cache) does not falsely grant access', async () => {
        env.membershipMode = 'reject';
        const screen = await renderMatchDetail(vipMatch());
        expectTextVisible(screen, 'Prediction locked');
    });

    it('treats tier name variants as paid (Premium/PAID)', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'active' };
        const weird = { ...paidMatch(), matchType: 'Premium' as unknown as MatchData['matchType'] };
        const screen = await renderMatchDetail(weird);
        expect(screen.queryByText('Prediction locked')).toBeNull();
    });

    it('free match is never locked', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        const screen = await renderMatchDetail(freeMatch());
        expect(screen.queryByText('Prediction locked')).toBeNull();
    });

    it('tabs and details agree: same provider, same member -> both unlocked', async () => {
        env.membership.vip = { status: 'active' };
        env.membership.paid = { status: 'none' };
        env.matchesByType.vip = [vipMatch()];

        const tab = await renderWithProviders(<VIPTipsScreen />);
        expectTextVisible(tab, 'VIP ACCESS ACTIVE');
        expectTextVisible(tab, 'Fixture Town');

        const detail = await renderMatchDetail(vipMatch());
        expect(detail.queryByText('Prediction locked')).toBeNull();
        expectTextVisible(detail, 'Over 2.5 goals');
    });

    it('masked params followed by by-id refetch still shows full pick for member', async () => {
        env.membership.vip = { status: 'active' };
        const masked = { ...vipMatch(), aiPrediction: undefined };
        // pass masked data in route, but by-id returns full record
        env.route = { id: masked.id, matchData: encodeURIComponent(JSON.stringify(masked)) };
        env.byId = vipMatch();
        const screen = await renderWithProviders(<MatchDetailScreen />);
        expect(screen.queryByText('Prediction locked')).toBeNull();
        expectTextVisible(screen, 'Over 2.5 goals');
    });

    it('Unlock button navigates to Store at the matching plan', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        const pushed: unknown[][] = [];
        env.routerPush = (...args: unknown[]) => { pushed.push(args); };
        const screen = await renderMatchDetail(vipMatch());
        const btn = screen.getByText('Unlock with VIP');
        await act(async () => { fireEvent.press(btn); });
        expect(pushed.length).toBeGreaterThan(0);
        expect(pushed[0][0]).toMatchObject({ pathname: '/(tabs)/market', params: { plan: 'com.khanblair.trophygames.vip.monthly' } });
    });

    it('Store leaves "Checking..." and shows plans when membership loads (none)', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        const screen = await renderWithProviders(<MembershipStoreScreen />);
        expect(screen.queryByText('Checking...')).toBeNull();
        expectTextVisible(screen, 'VIP WEEKLY');
        expectTextVisible(screen, 'PAID MONTHLY');
    });

    it('Store shows ACTIVE badge on the plan the member has', async () => {
        env.membership.vip = { status: 'active' };
        env.membership.paid = { status: 'none' };
        const screen = await renderWithProviders(<MembershipStoreScreen />);
        expectTextVisible(screen, 'Access Active');
    });

    it('approved but not claimed token is not treated as active (server returns none/approved)', async () => {
        // server getMembershipStatus returns {status:'approved'} when token exists but not claimed/active for access
        env.membership.vip = { status: 'approved' };
        env.membership.paid = { status: 'none' };
        const screen = await renderMatchDetail(vipMatch());
        expectTextVisible(screen, 'Prediction locked');
    });

    it('revoked/expired token (server returns none) is not active', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        const screen = await renderMatchDetail(vipMatch());
        expectTextVisible(screen, 'Prediction locked');
    });

    it('cached active answer is used when server fails (offline), marked as cached source', async () => {
        // Pre-seed cache as active vip
        env.storage.set('@trophy_games_membership_cache_v1', JSON.stringify({
            vipActive: true,
            paidActive: false,
            vipStatus: 'active',
            paidStatus: 'none',
            expiresAt: null,
            fetchedAt: Date.now(),
        }));
        env.membershipMode = 'reject'; // server fails
        const screen = await renderMatchDetail(vipMatch());
        // Should use cached active answer (not locked)
        expect(screen.queryByText('Prediction locked')).toBeNull();
        expectTextVisible(screen, 'Over 2.5 goals');
    });

    it('renders the lock for server-masked VIP and Paid payloads without crashing', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };

        const maskedVip: MatchData = {
            ...vipMatch(),
            aiPrediction: { locked: true } as unknown as MatchData['aiPrediction'],
        };
        const vip = await renderMatchDetail(maskedVip);
        expectTextVisible(vip, 'Prediction locked');
        expectTextVisible(vip, 'Unlock with VIP');

        const maskedPaid: MatchData = {
            ...paidMatch(),
            aiPrediction: null as unknown as MatchData['aiPrediction'],
        };
        const paid = await renderMatchDetail(maskedPaid);
        expectTextVisible(paid, 'Prediction locked');
        expectTextVisible(paid, 'Unlock with Premium');
    });

    it('refetches the visible VIP list after verify-token succeeds', async () => {
        env.membership.vip = { status: 'approved' };
        env.membership.paid = { status: 'none' };
        env.matchesByType.vip = [vipMatch()];

        jest.spyOn(api.tokens, 'verifyToken').mockImplementation(async () => {
            // The server activates the token; the next membership refresh sees it.
            env.membership.vip = { status: 'active' };
            return { valid: true, type: 'vip' };
        });

        const screen = await renderWithProviders(
            <>
                <VIPTipsScreen />
                <MembershipStoreScreen />
            </>,
        );

        const input = screen.getByPlaceholderText(i18n.t('market.tokenPlaceholder'));
        await act(async () => { fireEvent.changeText(input, 'VIP-TEST-TOKEN'); });
        const activate = screen.getByText(i18n.t('market.activateBtn'));
        await act(async () => { fireEvent.press(activate); });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

        await waitFor(() => expectTextVisible(screen, 'Fixture Town'));
        expect(screen.queryByText('Prediction locked')).toBeNull();
    });
});
