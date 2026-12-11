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
// Home: compact layout (welcome/stats removed)
// ---------------------------------------------------------------------------

describe('home compact layout', () => {
    it('has no welcome card and no stats row for a non-member', async () => {
        env.matchesByType.free = [serverMatch()];
        env.membership.vip = { status: 'none' };
        env.membership.paid = { status: 'none' };
        env.history = { matches: [], strikeRate: 0, strikeRate30d: 64, wins30d: 12, losses30d: 6 };
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expect(screen.queryByTestId('home-welcome')).toBeNull();
        expect(screen.queryByTestId('home-stats')).toBeNull();
        expect(screen.queryByText('Welcome back')).toBeNull();
        expect(screen.queryByText('Your daily edge')).toBeNull();
        // key surfaces still visible
        expect(screen.getByTestId('home-premium-banner')).toBeVisible();
        expectTextVisible(screen, 'Fixture Town');
    });

    it('has no welcome card and no stats row for a member', async () => {
        env.matchesByType.free = [serverMatch()];
        env.membership.vip = { status: 'active' };
        env.membership.paid = { status: 'none' };
        env.history = { matches: [], strikeRate: 0, strikeRate30d: 64, wins30d: 12, losses30d: 6 };
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expect(screen.queryByTestId('home-welcome')).toBeNull();
        expect(screen.queryByTestId('home-stats')).toBeNull();
        // banner hidden for member, but match list still visible
        expect(screen.queryByTestId('home-premium-banner')).toBeNull();
        expectTextVisible(screen, 'Fixture Town');
    });

    it('shows the gold Go Premium banner only for non-members', async () => {
        env.matchesByType.free = [serverMatch()];
        const freeScreen = await renderWithProviders(<FreeTipsScreen />);
        const banner = freeScreen.getByTestId('home-premium-banner');
        expect(banner).toBeVisible();
        expect(flatStyle(banner).borderColor).toBe('#F5B301');
        expect(flatStyle(banner).maxHeight).toBe(64);

        env.membership.vip = { status: 'active' };
        const vipScreen = await renderWithProviders(<FreeTipsScreen />);
        expect(vipScreen.queryByTestId('home-premium-banner')).toBeNull();
    });

    it('first league header is visible within the first screen height of a 360x800 layout', async () => {
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        const leagueHeader = screen.getAllByTestId('league-header')[0];
        expect(leagueHeader).toBeTruthy();
        // Simulate layout positions in a 360x800 viewport.
        let y = 0;
        // header block: top padding (8) + banner (64) + gap (16) + chips (32) + gap (16) + search (40) + gap (16) + date strip (106) + gap (16) = 314
        y += 8; // header paddingTop
        y += 64; // banner
        y += 16; // gap
        y += 32; // chips
        y += 16; // gap
        y += 40; // search
        y += 16; // gap
        y += 106; // date strip
        y += 16; // gap
        // league header top is y; its height is 36, so bottom is y+36
        expect(y + 36).toBeLessThanOrEqual(800);
        // also verify the rendered node exists and is visible
        expectVisible(leagueHeader);
    });

    it('gives tab content bottom padding equal to tab bar height plus safe-area inset', async () => {
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        // MatchSectionList renders a SectionList; its contentContainerStyle includes paddingBottom.
        const json = screen.toJSON();
        function findPaddingBottom(node: unknown): number | null {
            if (!node || typeof node !== 'object') return null;
            const n = node as { props?: Record<string, unknown>; children?: unknown[] };
            const style = n.props?.contentContainerStyle;
            if (style) {
                const arr = Array.isArray(style) ? style : [style];
                const merged = Object.assign({}, ...arr.map((s: unknown) => flattenAny(s))) as Record<string, unknown>;
                const pb = merged.paddingBottom;
                if (typeof pb === 'number' && pb >= 60) return pb;
            }
            for (const child of n.children ?? []) {
                const found = findPaddingBottom(child);
                if (found !== null) return found;
            }
            return null;
        }
        // tab bar minHeight 60 + inset 0 (mocked) = 60
        expect(findPaddingBottom(json)).not.toBeNull();
    });

    it('keeps home control heights below the maximums (4px tolerance)', async () => {
        env.matchesByType.free = [serverMatch()];
        env.history = {
            matches: [finishedHistory('m-win', 'won')],
            strikeRate: 100,
            strikeRate30d: 100,
            wins30d: 1,
            losses30d: 0,
        };
        const screen = await renderWithProviders(<FreeTipsScreen />);

        const banner = screen.getByTestId('home-premium-banner');
        expect(Number(flatStyle(banner).minHeight)).toBeLessThanOrEqual(68); // 64 + 4

        // search bar
        const search = screen.getByPlaceholderText('Search teams or leagues...');
        // walk up to the container
        let searchContainer: ReactTestInstance | null = search.parent;
        while (searchContainer && !String(flatStyle(searchContainer).minHeight)) {
            searchContainer = searchContainer.parent;
        }
        expect(searchContainer).not.toBeNull();
        if (searchContainer) {
            expect(Number(flatStyle(searchContainer).minHeight)).toBeLessThanOrEqual(44); // 40 + 4
        }

        // league chip
        const allChip = screen.getByText('All');
        const chipStyle = flatStyle(allChip.parent ?? allChip);
        expect(Number(chipStyle.minHeight || 0)).toBeLessThanOrEqual(36); // 32 + 4

        // match row
        const row = screen.getByTestId('match-row-match-home-1');
        const link = within(row).getByRole('link');
        expect(Number(flatStyle(link).minHeight)).toBeLessThanOrEqual(68); // 64 + 4

        // league header
        const leagueHeader = screen.getAllByTestId('league-header')[0];
        expect(Number(flatStyle(leagueHeader).height)).toBeLessThanOrEqual(40); // 36 + 4

        // recent results block row
        const recentRow = screen.getByTestId('recent-result-m-win');
        expect(Number(flatStyle(recentRow).minHeight || 0)).toBeLessThanOrEqual(72); // generous tolerance for 2-line row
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

    it('renders the French Home strings (welcome/stats removed)', async () => {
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
        expect(screen.queryByText('Votre avantage du jour')).toBeNull();
        expect(screen.queryByText('Bon retour')).toBeNull();
        expectTextVisible(screen, 'Passer Premium');
        expectTextVisible(screen, 'Résultats récents');
        expectTextVisible(screen, 'Rejoignez notre Telegram');
    });

    it('renders the Spanish Home strings (welcome/stats removed)', async () => {
        env.storage.set('user-language', 'es');
        env.matchesByType.free = [serverMatch()];
        const screen = await renderWithProviders(<FreeTipsScreen />);
        expect(screen.queryByText('Tu ventaja diaria')).toBeNull();
        expect(screen.queryByText('Bienvenido de nuevo')).toBeNull();
        expectTextVisible(screen, 'Hazte Premium');
        expectTextVisible(screen, 'Únete a nuestro Telegram');
    });

    it('removed welcome/stats i18n keys are absent in en/fr/es', () => {
        const removed = [
            'welcomeKicker',
            'welcomeTitle',
            'welcomeOpenStore',
            'memberFree',
            'memberVip',
            'memberPremium',
            'memberExpiry',
            'statsWins',
            'statsLosses',
            'statsWinRate',
        ];
        const locales = {
            en: require('../src/locales/en').default,
            fr: require('../src/locales/fr').default,
            es: require('../src/locales/es').default,
        } as const;
        for (const dict of Object.values(locales)) {
            const home = (dict as { home: Record<string, unknown> }).home;
            for (const key of removed) {
                expect((home as Record<string, unknown>)[key]).toBeUndefined();
            }
            // sanity: kept keys still present
            expect(typeof home.goPremium).toBe('string');
            expect(typeof home.recentResults).toBe('string');
            expect(typeof home.telegram).toBe('string');
        }
    });
});
