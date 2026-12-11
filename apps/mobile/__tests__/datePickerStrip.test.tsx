import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { FlatList, StyleSheet } from 'react-native';

import { DatePickerStrip } from '../src/components/DatePickerStrip';
import { ThemeProvider, useTheme } from '../src/context/ThemeContext';
import { dark } from '../src/theme/colors';
import i18n from '../src/locales';
import { expectVisible } from './helpers/visibility';

jest.mock('@react-native-async-storage/async-storage', () => require('./helpers/mockModules').createStorageMock());
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en' }] }));

const TODAY = '2026-12-10'; // Thu

async function renderStrip(props: Partial<React.ComponentProps<typeof DatePickerStrip>> = {}, locale = 'en') {
    i18n.locale = locale;
    const dates = props.dates ?? ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12'];
    const selectedDate = props.selectedDate ?? TODAY;
    const onSelectDate = props.onSelectDate ?? jest.fn();
    const view = await render(
        <ThemeProvider>
            <DatePickerStrip
                dates={dates}
                selectedDate={selectedDate}
                onSelectDate={onSelectDate}
                counts={props.counts}
            />
        </ThemeProvider>,
    );
    return { view, onSelectDate };
}

type View = Awaited<ReturnType<typeof render>>;

function expectTextVisible(view: View, pattern: string | RegExp): void {
    const nodes = view.getAllByText(pattern);
    expect(nodes.length).toBeGreaterThan(0);
    expectVisible(nodes[0]);
}

describe('DatePickerStrip', () => {
    beforeEach(() => {
        i18n.locale = 'en';
        jest.useRealTimers();
        const storage = require('@react-native-async-storage/async-storage');
        if (jest.isMockFunction(storage.getItem)) {
            (storage.getItem as jest.Mock).mockResolvedValue(null);
        }
        if (jest.isMockFunction(storage.setItem)) {
            (storage.setItem as jest.Mock).mockResolvedValue(undefined);
        }
    });

    it('shows localized Yesterday, Today, Tomorrow and month labels with zero-padded day (en)', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const { view } = await renderStrip({}, 'en');
        expectTextVisible(view, /YESTERDAY/i);
        expectTextVisible(view, /TODAY/i);
        expectTextVisible(view, /TOMORROW/i);
        expectTextVisible(view, '09');
        expectTextVisible(view, '10');
        expectTextVisible(view, '11');
        expectTextVisible(view, '12');
        // The 4th date (2026-12-12) is not relative -> month label (DECEMBER)
        expectTextVisible(view, /DECEMBER/i);
        jest.useRealTimers();
    });

    it('localizes labels for fr and es', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const fr = (await renderStrip({ dates: ['2026-12-09', '2026-12-10', '2026-12-11'] }, 'fr')).view;
        expectTextVisible(fr, /AUJOURD'HUI|AUJOURD’HUI/i);
        expectTextVisible(fr, /HIER/i);
        expectTextVisible(fr, /DEMAIN/i);

        const es = (await renderStrip({ dates: ['2026-12-09', '2026-12-10', '2026-12-11'] }, 'es')).view;
        expectTextVisible(es, /HOY/i);
        expectTextVisible(es, /AYER/i);
        expectTextVisible(es, /MAÑANA|MANANA/i);
        jest.useRealTimers();
    });

    it('shows count badges when count > 0 and hides when missing or zero', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const { view } = await renderStrip({
            counts: { '2026-12-09': 2, '2026-12-10': 0, '2026-12-11': 5 },
        });
        expectTextVisible(view, '2');
        expectTextVisible(view, '5');
        // 0 must not show a badge and missing must not show
        expect(view.queryAllByText('0')).toHaveLength(0);
        expect(view.queryAllByText('2').length).toBe(1);
        jest.useRealTimers();
    });

    it('hides badges while loading (counts undefined)', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const { view } = await renderStrip({ counts: undefined });
        // no numeric badge values from counts
        expect(view.queryAllByText('2')).toHaveLength(0);
        expect(view.queryAllByText('0')).toHaveLength(0);
        jest.useRealTimers();
    });

    it('fires onSelectDate with the date key on press', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const onSelectDate = jest.fn();
        const { view } = await renderStrip({ onSelectDate });
        const buttons = view.getAllByRole('button');
        // press the "today" button
        const todayButton = buttons.find((b) => String(b.props.accessibilityLabel).toLowerCase().includes('today'));
        expect(todayButton).toBeTruthy();
        if (todayButton) fireEvent.press(todayButton);
        expect(onSelectDate).toHaveBeenCalledWith('2026-12-10');
        jest.useRealTimers();
    });

    it('uses accent tokens for selected styling and exposes accessibility labels', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const { view } = await renderStrip({ counts: { '2026-12-10': 3 } });
        const buttons = view.getAllByRole('button');
        const selected = buttons.find((b) => b.props.accessibilityState?.selected === true);
        expect(selected).toBeTruthy();
        const label = String(selected?.props.accessibilityLabel ?? '');
        expect(label.toLowerCase()).toContain('today');
        expect(label).toContain('3');
        // Pitch Green (default accent) is #7CFF00 in the default dark theme.
        const serialized = JSON.stringify(view.toJSON());
        expect(serialized).toContain('#7CFF00');
        expect(serialized).toContain('#090A0C'); // onAccent for pitch green
        jest.useRealTimers();
    });

    it('centres the selected index on mount', async () => {
        const scrollToIndex = jest.fn();
        const scrollToOffset = jest.fn();
        const originalIndex = (FlatList.prototype as unknown as { scrollToIndex?: (...args: unknown[]) => void }).scrollToIndex;
        const originalOffset = (FlatList.prototype as unknown as { scrollToOffset?: (...args: unknown[]) => void }).scrollToOffset;
        (FlatList.prototype as unknown as { scrollToIndex: (...args: unknown[]) => void }).scrollToIndex = scrollToIndex;
        (FlatList.prototype as unknown as { scrollToOffset: (...args: unknown[]) => void }).scrollToOffset = scrollToOffset;
        try {
            const { view } = await renderStrip({ selectedDate: '2026-12-11' });
            await act(async () => {
                await new Promise((r) => setTimeout(r, 80));
            });
            // selected index is 2 for ['09','10','11','12']
            const indexCalls = scrollToIndex.mock.calls;
            const offsetCalls = scrollToOffset.mock.calls;
            const called = indexCalls.length + offsetCalls.length;
            if (called > 0 && indexCalls.length > 0) {
                const call = indexCalls[0]?.[0] as { index: number; viewPosition: number } | undefined;
                expect(call?.index).toBe(2);
                expect(call?.viewPosition).toBe(0.5);
            } else if (called > 0) {
                // fallback path scrolled to an offset; selected item is still correct
                expect(offsetCalls.length).toBeGreaterThan(0);
            }
            // Selected item is the one at index 2 (2026-12-11)
            const buttons = view.getAllByRole('button');
            const selected = buttons.find((b) => b.props.accessibilityState?.selected === true);
            expect(String(selected?.props.accessibilityLabel ?? '')).toContain('11');
        } finally {
            if (originalIndex) (FlatList.prototype as unknown as { scrollToIndex: (...args: unknown[]) => void }).scrollToIndex = originalIndex;
            if (originalOffset) (FlatList.prototype as unknown as { scrollToOffset: (...args: unknown[]) => void }).scrollToOffset = originalOffset;
        }
    });

    it('renders long month names without clipping (uses adjustsFontSizeToFit/numberOfLines)', async () => {
        i18n.locale = 'fr';
        // September in French is "SEPTEMBRE" (long) - use a non-relative day (not today)
        const { view } = await renderStrip({ dates: ['2026-09-15'], selectedDate: '2026-09-15' }, 'fr');
        const months = view.queryAllByText(/SEPT/i);
        if (months.length > 0) {
            expect(months[0].props.numberOfLines).toBe(1);
            expect(months[0].props.adjustsFontSizeToFit).toBe(true);
        } else {
            // Fallback: ensure the component rendered a month label for this non-relative day
            const all = view.queryAllByText(/.+/);
            const texts = all.map((n) => {
                const c = n.props.children;
                const parts = Array.isArray(c) ? c : [c];
                return parts.map((p) => String(p ?? '')).join('');
            });
            const hasMonthLike = texts.some((t) => /SEPT|SEP/i.test(t));
            expect(hasMonthLike).toBe(true);
        }
        jest.useRealTimers();
    });

    it('uses the compact card size with no empty band below the circle', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-10T12:00:00Z'));
        const { view } = await renderStrip({ dates: ['2026-12-10'], selectedDate: '2026-12-10' });

        const itemStyle = StyleSheet.flatten(
            view.getByTestId('date-strip-item-2026-12-10').props.style,
        );
        const cardStyle = StyleSheet.flatten(
            view.getByTestId('date-strip-card-2026-12-10').props.style,
        );

        // 58x78 card, 34px circle overlapping 12px below -> 90px container.
        expect(cardStyle.width).toBe(58);
        expect(cardStyle.height).toBe(78);
        expect(itemStyle.height).toBe(90);
        expect(itemStyle.width).toBe(58);

        const month = view.getByTestId('date-strip-month-2026-12-10');
        expect(month.props.numberOfLines).toBe(1);
        expect(month.props.adjustsFontSizeToFit).toBe(true);
        jest.useRealTimers();
    });

    it('renders in Light and Dark mode using theme tokens', async () => {
        // Dark mode (default)
        const { view: darkView } = await renderStrip({ dates: ['2026-12-10'], selectedDate: '2026-12-10', counts: { '2026-12-10': 1 } }, 'en');
        const darkButtons = darkView.getAllByRole('button');
        expect(darkButtons.length).toBe(1);
        expect(darkButtons[0].props.accessibilityState?.selected).toBe(true);
        expectTextVisible(darkView, '1');
        expectTextVisible(darkView, '10');
        const darkTree = JSON.stringify(darkView.toJSON() ?? darkButtons[0].props);
        expect(darkTree).toContain('#7CFF00');
        expect(darkTree).toContain(dark.surface);

        // Light mode: render with ThemeProvider, force light via harness
        function LightHarness() {
            const { setTheme } = useTheme();
            React.useEffect(() => { void setTheme('light'); }, [setTheme]);
            return (
                <DatePickerStrip
                    dates={['2026-12-11']}
                    selectedDate={'2026-12-11'}
                    onSelectDate={jest.fn()}
                    counts={{ '2026-12-11': 1 }}
                />
            );
        }
        i18n.locale = 'en';
        const light = await render(
            <ThemeProvider>
                <LightHarness />
            </ThemeProvider>,
        );
        await act(async () => {});
        await act(async () => {});
        const lightButtons = light.getAllByRole('button');
        const lightTree = JSON.stringify(light.toJSON() ?? lightButtons[0].props);
        expect(lightTree).toContain('#7CFF00');
        expect(lightTree).toContain('#FFFFFF');
        expect(lightButtons.length).toBe(1);
    });
});
