/** Tier badge mapping, translations, contrast and lock-icon tests. */

import React from 'react';
import { cleanup, render } from '@testing-library/react-native';

jest.mock('@react-native-async-storage/async-storage', () => require('./helpers/mockModules').createStorageMock());
jest.mock('lucide-react-native', () => require('./helpers/mockModules').createLucideMock());

import { TierBadge, isTierLocked, tierBadgeFor, TIER_BADGES } from '../src/components/TierBadge';
import { ThemeProvider } from '../src/context/ThemeContext';
import { LanguageProvider } from '../src/context/LanguageContext';
import { dark, light, relativeLuminance } from '../src/theme/colors';
import { onColor } from '../src/components/neon/tokens';
import i18n from '../src/locales';
import { expectVisible } from './helpers/visibility';

async function renderBadge(tier: 'free' | 'vip' | 'paid' | undefined, locked = false) {
    return await render(
        <ThemeProvider>
            <LanguageProvider>
                <TierBadge tier={tier} locked={locked} />
            </LanguageProvider>
        </ThemeProvider>,
    );
}

function contrast(fg: string, bg: string): number {
    const a = relativeLuminance(fg);
    const b = relativeLuminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe('shared tier badge mapping', () => {
    beforeEach(() => {
        i18n.locale = 'en';
    });

    afterEach(() => {
        cleanup();
    });

    it('maps every internal tier to one label and icon', () => {
        expect(TIER_BADGES.free).toMatchObject({ labelKey: 'free', iconName: 'none' });
        expect(TIER_BADGES.vip).toMatchObject({ labelKey: 'vip', iconName: 'crown' });
        expect(TIER_BADGES.paid).toMatchObject({ labelKey: 'paid', iconName: 'gem' });
        expect(tierBadgeFor(undefined)).toBe(TIER_BADGES.free);
        expect(tierBadgeFor('unassigned')).toBe(TIER_BADGES.free);
    });

    it('translates FREE / VIP / PREMIUM in en, fr and es', () => {
        const expected = {
            en: ['FREE', 'VIP', 'PREMIUM'],
            fr: ['GRATUIT', 'VIP', 'PREMIUM'],
            es: ['GRATIS', 'VIP', 'PREMIUM'],
        } as const;

        for (const locale of ['en', 'fr', 'es'] as const) {
            i18n.locale = locale;
            const keys = ['free', 'vip', 'paid'] as const;
            const labels = keys.map((key) => i18n.t(`tierBadge.${tierBadgeFor(key).labelKey}`));
            expect(labels).toEqual([...expected[locale]]);
        }
    });

    it('keeps label contrast at or above 4.5:1 in both themes', () => {
        for (const themeColors of [dark, light]) {
            for (const token of ['tierFree', 'tierVip', 'tierPaid'] as const) {
                const fill = themeColors[token];
                expect(contrast(onColor(fill), fill)).toBeGreaterThanOrEqual(4.5);
            }
        }
    });

    it('renders VIP with a crown and PREMIUM with a gem', async () => {
        const vip = await renderBadge('vip');
        expectVisible(vip.getByText('VIP'));
        expect(vip.getByTestId('tier-icon-crown')).not.toBeNull();
        expect(vip.queryByTestId('tier-lock-icon')).toBeNull();

        const paid = await renderBadge('paid');
        expectVisible(paid.getByText('PREMIUM'));
        expect(paid.getByTestId('tier-icon-gem')).not.toBeNull();
    });

    it('adds the lock icon only when the tier is locked for this user', async () => {
        const locked = await renderBadge('vip', true);
        expectVisible(locked.getByTestId('tier-lock-icon'));
        expectVisible(locked.getByText('VIP'));

        const unlocked = await renderBadge('vip', false);
        expect(unlocked.queryByTestId('tier-lock-icon')).toBeNull();
    });

    it('uses one lock rule for free, premium and VIP tiers', () => {
        expect(isTierLocked('free', { paid: false, vip: false })).toBe(false);
        expect(isTierLocked('paid', { paid: false, vip: true })).toBe(true);
        expect(isTierLocked('paid', { paid: true, vip: false })).toBe(false);
        expect(isTierLocked('vip', { paid: true, vip: false })).toBe(true);
        expect(isTierLocked('vip', { paid: false, vip: true })).toBe(false);
    });
});
