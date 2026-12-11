/**
 * Design-system regression tests for the compact "deep" visual language.
 *
 * These assert the SIZE contract (so the design cannot silently grow again)
 * and the behaviour rules (stats only with data, banner only for non-members,
 * masked recent results, gold for VIP/Premium, readable light mode) using the
 * same render harness as the tab-screen suites.
 */

import React, { act } from 'react';
import { StyleSheet } from 'react-native';
import { fireEvent, render, within } from '@testing-library/react-native';
import type { ReactTestInstance } from 'react-test-renderer';
import type { MatchData } from '@trophy-games/shared';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';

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
jest.mock('../src/api/client', () => {
    const actual = jest.requireActual('../src/api/client');
    return require('./helpers/mockModules').createApiMock(actual);
});
// The real useSafeAreaInsets throws without a provider; the tab bar needs it.
jest.mock('react-native-safe-area-context', () => {
    const ReactModule = require('react');
    const { View: HostView } = require('react-native');
    const ViewHost = HostView;
    return {
        __esModule: true,
        SafeAreaProvider: ({ children }: { children?: unknown }) =>
            ReactModule.createElement(ViewHost, null, children),
        SafeAreaView: ({ children, ...props }: { children?: unknown; [k: string]: unknown }) =>
            ReactModule.createElement(ViewHost, props, children),
        useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
    };
});

import FreeTipsScreen from '../src/app/(tabs)/index';
import MatchDetailScreen from '../src/app/match/[id]';
import SettingsScreen from '../src/app/settings';
import { BottomTabBar } from '../src/components/neon/BottomTabBar';
import { MembershipPill } from '../src/components/neon/MembershipPill';
import { ThemeProvider } from '../src/context/ThemeContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { UserProvider } from '../src/context/UserContext';
import { DialogProvider } from '../src/context/DialogContext';
import { MembershipProvider } from '../src/context/MembershipContext';
import { env, resetEnv, todayKey } from './helpers/testEnv';
import { expectTextVisible, expectVisible } from './helpers/visibility';
import i18n from '../src/locales';
import type { HistoryResponse } from '../src/api/client';
import { FIXTURE_A_UPCOMING_FREE } from './helpers/fixtures';
import {
    accentTokens,
    dark,
    light,
    relativeLuminance,
    type AccentType,
} from '../src/theme/colors';

const TODAY = todayKey();

function contrast(fg: string, bg: string): number {
    const a = relativeLuminance(fg);
    const b = relativeLuminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function flattenAny(style: unknown): Record<string, unknown> {
    return (StyleSheet.flatten(style as never) ?? {}) as Record<string, unknown>;
}

function flatStyle(node: ReactTestInstance): Record<string, unknown> {
    return flattenAny(node.props.style);
}

function serverMatch(overrides: Partial<MatchData> = {}): MatchData {
    return {
        ...FIXTURE_A_UPCOMING_FREE,
        id: 'match-home-1',
        matchDate: TODAY,
        timestamp: `${TODAY}T19:00:00Z`,
        status: 'Scheduled',
        ...overrides,
    };
}

type HistoryMatch = HistoryResponse['matches'][number];

function finishedHistory(
    id: string,
    result: 'won' | 'lost',
    overrides: Partial<MatchData> = {},
): HistoryMatch {
    return {
        ...serverMatch({ id }),
        status: 'FT',
        result,
        homeScore: result === 'won' ? 2 : 0,
        awayScore: result === 'won' ? 1 : 3,
        ...overrides,
    };
}

function Providers({ children }: { children: React.ReactNode }) {
    return (
        <ThemeProvider>
            <LanguageProvider>
                <UserProvider>
                    <MembershipProvider>
                        <DialogProvider>{children}</DialogProvider>
                    </MembershipProvider>
                </UserProvider>
            </LanguageProvider>
        </ThemeProvider>
    );
}

async function renderWithProviders(node: React.ReactElement) {
    const result = await render(<Providers>{node}</Providers>);
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    return result;
}

function kickoffTime(): string {
    return new Date(`${TODAY}T19:00:00Z`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

beforeEach(() => {
    resetEnv();
    jest.clearAllMocks();
    i18n.locale = 'en';
});

// ---------------------------------------------------------------------------
// Tokens: deep palette, gold independence, readable light mode, every accent
// ---------------------------------------------------------------------------

describe('deep design tokens', () => {
    it('uses the deep dark palette and independent gold tokens', () => {
        expect(dark.background).toBe('#04070A');
        expect(dark.surface).toBe('#0B1117');
        expect(dark.surfaceAlt).toBe('#0E161D');
        expect(dark.gold).toBe('#F5B301');
        expect(dark.goldSoft).toBe('#FFD978');
        expect(dark.success).toBe('#4ADE80');
        expect(dark.danger).toBe('#F87171');
    });

    it('gold never follows the accent picker (fixed brand token in both modes)', () => {
        expect(Object.keys(accentTokens).sort()).toEqual(['gold', 'oceanBlue', 'pitchGreen', 'royalPurple']);
        expect(dark.gold).toBe('#F5B301');
        expect(light.gold).toBe('#B45309');
        for (const key of Object.keys(accentTokens) as AccentType[]) {
            expect(dark.gold).not.toBe(accentTokens[key].accent);
        }
    });

    it('light mode body/secondary text and gold ink stay at 4.5:1 on the light background', () => {
        expect(contrast(light.text, light.background)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(light.textSecondary, light.background)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(light.gold, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);
        expect(contrast(light.onSurface, light.background)).toBeGreaterThanOrEqual(4.5);
    });

    it('every accent has an onAccent ink with at least 4.5:1 contrast', () => {
        for (const key of Object.keys(accentTokens) as AccentType[]) {
            const { accent, onAccent } = accentTokens[key];
            expect(contrast(onAccent, accent)).toBeGreaterThanOrEqual(4.5);
        }
    });
});

// ---------------------------------------------------------------------------
// Header membership pill states
// ---------------------------------------------------------------------------

describe('header membership pill', () => {
    it('shows Free for non-members', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        const screen = await renderWithProviders(<MembershipPill />);
        const pill = screen.getByTestId('membership-pill');
        expectVisible(within(pill).getByText('Free'));
    });

    it('shows VIP in gold for VIP members', async () => {
        env.membership.vip = { status: 'active' };
        env.membership.paid = { status: 'none' };
        const screen = await renderWithProviders(<MembershipPill />);
        const pill = screen.getByTestId('membership-pill');
        expectVisible(within(pill).getByText('VIP'));
        expect(flatStyle(pill).borderColor).toBe('#F5B301');
    });

    it('shows Premium in gold for Premium members', async () => {
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'active' };
        const screen = await renderWithProviders(<MembershipPill />);
        const pill = screen.getByTestId('membership-pill');
        expectVisible(within(pill).getByText('PREMIUM'));
        expect(flatStyle(pill).borderColor).toBe('#F5B301');
    });
});

// ---------------------------------------------------------------------------
// Home: welcome card, stats row, premium banner, recent results
// ---------------------------------------------------------------------------

describe('home compact layout', () => {
    it('renders the welcome card with the membership state', async () => {
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        const welcome = screen.getByTestId('home-welcome');
        expectTextVisible(screen, 'Welcome back');
        expectTextVisible(screen, 'Your daily edge');
        expectTextVisible(screen, 'Free member');
        expect(within(welcome).getByLabelText('Open membership plans')).toBeVisible();
    });

    it('hides the stats row when the history has no 30-day numbers', async () => {
        env.matchesByType.free = [serverMatch()];
        env.history = { matches: [], strikeRate: 0, strikeRate30d: 0, wins30d: 0, losses30d: 0 };
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expect(screen.queryByTestId('home-stats')).toBeNull();
    });

    it('shows the stats row only with real 30-day numbers', async () => {
        env.matchesByType.free = [serverMatch()];
        env.history = { matches: [], strikeRate: 0, strikeRate30d: 64, wins30d: 12, losses30d: 6 };
        const screen = await renderWithProviders(<FreeTipsScreen />);
        const stats = screen.getByTestId('home-stats');
        expectVisible(within(stats).getByText('12'));
        expectVisible(within(stats).getByText('6'));
        expectVisible(within(stats).getByText('64%'));
    });

    it('shows the gold Go Premium banner only for non-members', async () => {
        env.matchesByType.free = [serverMatch()];
        const freeScreen = await renderWithProviders(<FreeTipsScreen />);
        const banner = freeScreen.getByTestId('home-premium-banner');
        expect(banner).toBeVisible();
        expect(flatStyle(banner).borderColor).toBe('#F5B301');

        env.membership.vip = { status: 'active' };
        const vipScreen = await renderWithProviders(<FreeTipsScreen />);
        expect(vipScreen.queryByTestId('home-premium-banner')).toBeNull();
    });

    it('shows the 3 latest finished tips with masking and See all to Analysis', async () => {
        env.matchesByType.free = [serverMatch()];
        env.history = {
            matches: [
                finishedHistory('m-win', 'won'),
                finishedHistory('m-loss', 'lost'),
                finishedHistory('m-vip', 'won', { matchType: 'vip' }),
                finishedHistory('m-pending', 'lost', { result: 'pending' }),
            ],
            strikeRate: 66,
            strikeRate30d: 66,
            wins30d: 4,
            losses30d: 2,
        };
        const pushed: unknown[][] = [];
        env.routerPush = (...args: unknown[]) => { pushed.push(args); };

        const screen = await renderWithProviders(<FreeTipsScreen />);
        expectTextVisible(screen, 'Recent results');
        expect(screen.getByTestId('recent-result-m-win')).toBeVisible();
        expect(screen.getByTestId('recent-result-m-loss')).toBeVisible();
        expect(screen.getByTestId('recent-result-m-vip')).toBeVisible();
        expect(screen.queryByTestId('recent-result-m-pending')).toBeNull();
        // Locked VIP tip is masked for a free member.
        expectTextVisible(screen, 'Prediction locked');
        expectTextVisible(screen, 'WON');
        expectTextVisible(screen, 'LOST');

        await act(async () => { fireEvent.press(screen.getByTestId('recent-results-see-all')); });
        expect(pushed).toHaveLength(1);
        expect(pushed[0][0]).toBe('/wins');
    });
});

// ---------------------------------------------------------------------------
// Date strip: 70% scale and no empty band
// ---------------------------------------------------------------------------

describe('compact date strip', () => {
    it('keeps the 58x78 card with a 34px overlapping circle and no empty band', async () => {
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        const strip = screen.getByTestId('date-strip');
        const content = flattenAny(strip.props.contentContainerStyle);
        // No empty band: content paddingBottom stays tiny (<= 4).
        expect(content.paddingBottom).toBeLessThanOrEqual(4);

        const item = screen.getByTestId(`date-strip-item-${TODAY}`);
        const itemStyle = flatStyle(item);
        expect(itemStyle.height).toBe(78 + 12);
        expect(itemStyle.width).toBe(58);

        const card = screen.getByTestId(`date-strip-card-${TODAY}`);
        const cardStyle = flatStyle(card);
        expect(cardStyle.height).toBe(78);
        expect(cardStyle.width).toBe(58);
        expect(cardStyle.borderRadius).toBe(14);
    });

    it('the month label fits: single line, shrink-to-fit, short fallback', async () => {
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        const base = new Date();
        base.setDate(base.getDate() + 2);
        const key = base.toISOString().split('T')[0];
        const label = screen.getByTestId(`date-strip-month-${key}`);
        expect(label.props.numberOfLines).toBe(1);
        expect(label.props.adjustsFontSizeToFit).toBe(true);
        expect(String(label.props.children).length).toBeLessThanOrEqual(9);
    });
});

// ---------------------------------------------------------------------------
// Match list rows: 64px, no repeated league name
// ---------------------------------------------------------------------------

describe('compact match rows', () => {
    it('rows are 64px tall and never repeat the league name', async () => {
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        const row = screen.getByTestId('match-row-match-home-1');
        expect(within(row).queryByText('Premier League')).toBeNull();
        const link = within(row).getByRole('link');
        const style = flatStyle(link);
        expect(style.minHeight).toBe(64);
        expect(Number(style.minHeight)).toBeLessThanOrEqual(66);
        expectTextVisible(screen, 'Fixture Town');
        expectTextVisible(screen, kickoffTime());
    });
});

// ---------------------------------------------------------------------------
// Bottom tab bar: structure, active state, rounded glow container
// ---------------------------------------------------------------------------

describe('bottom tab bar', () => {
    const tabProps = (index: number): BottomTabBarProps => {
        const routes = [
            { key: 'index', name: 'index' },
            { key: 'paid', name: 'paid' },
            { key: 'vip', name: 'vip' },
            { key: 'wins', name: 'wins' },
            { key: 'market', name: 'market' },
        ];
        const descriptors: Record<string, { options: { title: string } }> = {
            index: { options: { title: 'Home' } },
            paid: { options: { title: 'Premium' } },
            vip: { options: { title: 'VIP' } },
            wins: { options: { title: 'Analysis' } },
            market: { options: { title: 'Store' } },
        };
        return {
            state: { routes, index },
            descriptors,
            navigation: { emit: jest.fn(() => ({ defaultPrevented: false })), navigate: jest.fn() },
        } as unknown as BottomTabBarProps;
    };

    it('renders five tabs in order with a 60px rounded glowing container', async () => {
        const screen = await renderWithProviders(
            <BottomTabBar {...tabProps(0)} />,
        );
        for (const route of ['index', 'paid', 'vip', 'wins', 'market']) {
            expect(screen.getByTestId(`bottom-tab-${route}`)).toBeVisible();
        }
        expectTextVisible(screen, 'Home');
        expectTextVisible(screen, 'Premium');
        expectTextVisible(screen, 'VIP');
        expectTextVisible(screen, 'Analysis');
        expectTextVisible(screen, 'Store');

        const bar = screen.getByTestId('bottom-tab-bar');
        const style = flatStyle(bar);
        expect(style.minHeight).toBe(60);
        expect(style.borderTopLeftRadius).toBe(22);
        expect(style.borderTopRightRadius).toBe(22);
    });

    it('marks the active tab with the accent and leaves the rest muted', async () => {
        const screen = await renderWithProviders(
            <BottomTabBar {...tabProps(0)} />,
        );
        const active = screen.getByTestId('bottom-tab-index');
        const inactive = screen.getByTestId('bottom-tab-paid');
        const activeLabel = within(active).getByText('Home');
        const inactiveLabel = within(inactive).getByText('Premium');
        expect(flatStyle(activeLabel).color).toBe(accentTokens.pitchGreen.accent);
        expect(flatStyle(inactiveLabel).color).toBe(dark.textSecondary);
        expect(active.props.accessibilityState.selected).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Match details: compact header, tabs, pick, reasons, sources
// ---------------------------------------------------------------------------

describe('compact match details', () => {
    it('header is compact with 22px time, 13.5px reasons, 18px pick and small sources', async () => {
        env.route = { id: 'd1' };
        env.byId = {
            ...FIXTURE_A_UPCOMING_FREE,
            id: 'd1',
            timestamp: `${TODAY}T19:00:00Z`,
            status: 'Scheduled',
            matchType: 'free',
        };
        const screen = await renderWithProviders(<MatchDetailScreen />);

        const header = screen.getByTestId('match-details-header');
        const headerStyle = flatStyle(header);
        expect(Number(headerStyle.paddingTop)).toBeLessThanOrEqual(12);
        expect(Number(headerStyle.paddingHorizontal)).toBeLessThanOrEqual(12);

        const back = screen.getByLabelText('Go back');
        expect(flatStyle(back).width).toBe(36);
        expect(flatStyle(back).height).toBe(36);

        const time = screen.getByText(kickoffTime());
        expect(flatStyle(time).fontSize).toBe(22);

        // pickTextFrom returns the first of pick / suggestedBet / prediction.
        const pick = screen.getAllByText('1').find((node) => flatStyle(node).fontSize === 18);
        expect(pick).toBeDefined();

        const reason = screen.getByText('Home team in good form');
        expect(flatStyle(reason).fontSize).toBe(13.5);

        const source = screen.getByText('example.com');
        const chip = source.parent;
        expect(chip).not.toBeNull();
        if (chip) {
            const chipStyle = flatStyle(chip);
            expect(Number(chipStyle.height)).toBeLessThanOrEqual(30);
        }
    });
});

// ---------------------------------------------------------------------------
// Settings: compact control sizes
// ---------------------------------------------------------------------------

describe('compact settings', () => {
    it('keeps mode buttons at 52, language rows at 44 and actions at 48', async () => {
        const screen = await renderWithProviders(<SettingsScreen />);
        const mode = screen.getByTestId('settings-mode-dark');
        expect(flatStyle(mode).minHeight).toBe(52);
        const language = screen.getByTestId('settings-language-en');
        expect(flatStyle(language).minHeight).toBe(44);
        const telegram = screen.getByTestId('settings-telegram');
        expect(flatStyle(telegram).minHeight).toBe(48);
        const signout = screen.getByTestId('settings-signout');
        expect(flatStyle(signout).minHeight).toBe(48);
    });
});

// ---------------------------------------------------------------------------
// Light/Dark x every accent, and en/fr/es strings
// ---------------------------------------------------------------------------

describe('theme modes, accents and locales', () => {
    const MODES: Array<{ mode: string; accent: string }> = [
        { mode: 'dark', accent: 'pitchGreen' },
        { mode: 'dark', accent: 'gold' },
        { mode: 'dark', accent: 'oceanBlue' },
        { mode: 'dark', accent: 'royalPurple' },
        { mode: 'light', accent: 'pitchGreen' },
        { mode: 'light', accent: 'gold' },
        { mode: 'light', accent: 'oceanBlue' },
        { mode: 'light', accent: 'royalPurple' },
    ];

    it.each(MODES)('renders Home in %s mode with the %s accent', async ({ mode, accent }) => {
        env.storage.set('user-theme', mode);
        env.storage.set('user-accent', accent);
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expectTextVisible(screen, 'Fixture Town');
        expect(screen.getByTestId('match-row-match-home-1')).toBeVisible();
    });

    it('renders the French Home strings', async () => {
        env.storage.set('user-language', 'fr');
        env.matchesByType.free = [serverMatch()];
        env.history = {
            matches: [finishedHistory('m-win', 'won')],
            strikeRate: 100,
            strikeRate30d: 100,
            wins30d: 1,
            losses30d: 0,
        };
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expectTextVisible(screen, 'Votre avantage du jour');
        expectTextVisible(screen, 'Passer Premium');
        expectTextVisible(screen, 'Résultats récents');
    });

    it('renders the Spanish Home strings', async () => {
        env.storage.set('user-language', 'es');
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expectTextVisible(screen, 'Tu ventaja diaria');
        expectTextVisible(screen, 'Hazte Premium');
    });
});
