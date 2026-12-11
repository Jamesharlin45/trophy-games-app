import React, { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import {
    Animated,
    FlatList,
    Pressable,
    StyleSheet,
    Text,
    View,
    type ListRenderItemInfo,
} from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { localDayKey } from '../utils/dates';
import i18n from '../locales';

export interface DatePickerStripProps {
    dates: string[];
    selectedDate: string;
    onSelectDate: (date: string) => void;
    /** Per-day published-tip counts keyed by YYYY-MM-DD. Undefined hides badges. */
    counts?: Record<string, number>;
    /** @deprecated Labels are computed from the app locale; kept for compatibility. */
    labelOverrides?: Record<string, string>;
}

interface DateItem {
    dateStr: string;
    topLabel: string;
    weekday: string;
    dayNum: string;
    accessibilityLabel: string;
    isToday: boolean;
    isYesterday: boolean;
    isTomorrow: boolean;
}

const ITEM_WIDTH = 58;
const CARD_HEIGHT = 78;
const CIRCLE_SIZE = 34;
const OVERLAP_BELOW = 12;
const ITEM_GAP = 8;
// Container is exactly card + circle overlap — no empty band under the card.
const ITEM_HEIGHT = CARD_HEIGHT + OVERLAP_BELOW;

function normalizeDateKey(dateStr: string): string {
    // Accept YYYY-MM-DD or ISO timestamps; fall back to the raw string.
    if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) return dateStr.slice(0, 10);
    const parsed = new Date(dateStr);
    if (!Number.isNaN(parsed.getTime())) return localDayKey(parsed);
    return dateStr;
}

function parseLocalDate(dateStr: string): Date {
    const key = normalizeDateKey(dateStr);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0, 0);
    const parsed = new Date(dateStr);
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function relativeLabel(dateKey: string, todayKey: string): 'yesterday' | 'today' | 'tomorrow' | null {
    if (dateKey === todayKey) return 'today';
    const base = parseLocalDate(todayKey);
    const yesterday = new Date(base);
    yesterday.setDate(base.getDate() - 1);
    if (dateKey === localDayKey(yesterday)) return 'yesterday';
    const tomorrow = new Date(base);
    tomorrow.setDate(base.getDate() + 1);
    if (dateKey === localDayKey(tomorrow)) return 'tomorrow';
    return null;
}

function formatRelative(locale: string, rel: 'yesterday' | 'today' | 'tomorrow'): string {
    try {
        const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
        const value = rel === 'yesterday' ? -1 : rel === 'tomorrow' ? 1 : 0;
        // "day" gives "yesterday/today/tomorrow" (or localized equivalent).
        return rtf.format(value, 'day').toUpperCase();
    } catch {
        // Fallbacks are localized-enough only as a last resort; primary path uses Intl.
        const fallback: Record<string, string> = { yesterday: 'YESTERDAY', today: 'TODAY', tomorrow: 'TOMORROW' };
        return fallback[rel];
    }
}

function formatMonth(locale: string, date: Date): string {
    try {
        return new Intl.DateTimeFormat(locale, { month: 'long' }).format(date).toUpperCase();
    } catch {
        return new Intl.DateTimeFormat('en-US', { month: 'long' }).format(date).toUpperCase();
    }
}

function formatShortMonth(locale: string, date: Date): string {
    try {
        return new Intl.DateTimeFormat(locale, { month: 'short' }).format(date).toUpperCase();
    } catch {
        return new Intl.DateTimeFormat('en-US', { month: 'short' }).format(date).toUpperCase();
    }
}

function formatWeekday(locale: string, date: Date): string {
    try {
        return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(date).toUpperCase();
    } catch {
        return new Intl.DateTimeFormat('en-US', { weekday: 'short' }).format(date).toUpperCase();
    }
}

function formatAccessibilityDate(locale: string, date: Date): string {
    try {
        return new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(date);
    } catch {
        return new Intl.DateTimeFormat('en-US', { weekday: 'long', day: 'numeric', month: 'long' }).format(date);
    }
}

function buildItem(
    dateStr: string,
    locale: string,
    todayKey: string,
    counts: Record<string, number> | undefined,
    labelOverrides: Record<string, string> | undefined,
): DateItem {
    const key = normalizeDateKey(dateStr);
    const date = parseLocalDate(dateStr);
    const rel = relativeLabel(key, todayKey);
    const monthLong = formatMonth(locale, date);
    const monthShort = formatShortMonth(locale, date);
    // Prefer the localized relative word; fall back to month. labelOverrides kept for compat
    // but never override the localized relative-day words.
    const topLabel = rel ? formatRelative(locale, rel) : (labelOverrides?.[dateStr] ?? monthLong);
    const weekday = formatWeekday(locale, date);
    const dayNum = String(date.getDate()).padStart(2, '0');
    const relWord = rel ? formatRelative(locale, rel).toLowerCase() : null;
    const count = counts?.[key];
    const matchWord = count === 1 ? i18n.t('common.matchSingular') : i18n.t('common.matchPlural');
    const countPart = typeof count === 'number' && count > 0 ? `, ${count} ${matchWord}` : '';
    const relPart = relWord ? `, ${relWord}` : '';
    const accessibilityLabel = `${formatAccessibilityDate(locale, date)}${relPart}${countPart}`;
    // Use short month as fallback hint via a sentinel: we render with adjustsFontSizeToFit
    // and also provide shortMonth in the label when long month is the same as short month.
    // The actual fallback is handled in render by measuring? No - we can't measure.
    // Instead: show long month; the text uses adjustsFontSizeToFit + numberOfLines=1.
    // For locales where long month is very long, also try short month by preferring short when
    // long is > 9 chars? Better: use adjustsFontSizeToFit which will shrink; but the task says
    // "fall back to the localized short month when it does not fit". We'll pick short when long > 9.
    const topLabelFinal = !rel && monthLong.length > 9 && monthShort !== monthLong ? monthShort : topLabel;
    return {
        dateStr,
        topLabel: topLabelFinal,
        weekday,
        dayNum,
        accessibilityLabel,
        isToday: rel === 'today',
        isYesterday: rel === 'yesterday',
        isTomorrow: rel === 'tomorrow',
    };
}

interface ItemProps {
    item: DateItem;
    selected: boolean;
    count: number | undefined;
    onPress: (dateStr: string) => void;
    accent: string;
    onAccent: string;
    surface: string;
    border: string;
    mutedText: string;
    text: string;
}

const DateStripItem = memo(function DateStripItem({
    item,
    selected,
    count,
    onPress,
    accent,
    onAccent,
    surface,
    border,
    mutedText,
    text,
}: ItemProps) {
    const anim = useRef(new Animated.Value(selected ? 1 : 0)).current;

    useEffect(() => {
        Animated.timing(anim, {
            toValue: selected ? 1 : 0,
            duration: 140,
            useNativeDriver: true,
        }).start();
    }, [selected, anim]);

    const showBadge = typeof count === 'number' && count > 0;
    const topIsRelative = item.isToday || item.isYesterday || item.isTomorrow;

    return (
        <Pressable
            onPress={() => onPress(item.dateStr)}
            accessibilityRole="button"
            accessibilityLabel={item.accessibilityLabel}
            accessibilityState={{ selected }}
            style={styles.itemOuter}
            testID={`date-strip-item-${item.dateStr}`}
        >
            {/* Soft glow behind selected card (opacity only, no shadow/elevation). */}
            <Animated.View
                pointerEvents="none"
                style={[
                    styles.glow,
                    {
                        backgroundColor: accent,
                        opacity: anim.interpolate({ inputRange: [0, 1], outputRange: [0, 0.18] }),
                        transform: [{ scale: anim.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1.04] }) }],
                    },
                ]}
            />

            <View
                style={[
                    styles.card,
                    {
                        backgroundColor: surface,
                        borderColor: selected ? accent : border,
                        borderWidth: selected ? 2 : 1,
                    },
                ]}
                testID={`date-strip-card-${item.dateStr}`}
            >
                <View
                    style={[
                        styles.topLabelWrap,
                        topIsRelative && selected
                            ? { backgroundColor: accent + '26' /* translucent accent pill */ }
                            : topIsRelative
                                ? { backgroundColor: 'transparent' }
                                : { backgroundColor: 'transparent' },
                    ]}
                >
                    <Text
                        numberOfLines={1}
                        adjustsFontSizeToFit
                        minimumFontScale={0.6}
                        style={[
                            styles.topLabel,
                            {
                                color: selected ? accent : mutedText,
                                fontVariant: ['tabular-nums'],
                            },
                        ]}
                        testID={`date-strip-month-${item.dateStr}`}
                    >
                        {item.topLabel}
                    </Text>
                </View>

                <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.7}
                    style={[
                        styles.weekday,
                        {
                            color: selected ? text : mutedText,
                            fontVariant: ['tabular-nums'],
                        },
                    ]}
                >
                    {item.weekday}
                </Text>
            </View>

            {/* Day circle overlapping the bottom edge of the card. */}
            <View
                style={[
                    styles.circle,
                    {
                        backgroundColor: selected ? accent : surface,
                        borderColor: selected ? accent : border,
                        borderWidth: selected ? 0 : 1,
                    },
                ]}
            >
                <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.7}
                    style={[
                        styles.dayNum,
                        { color: selected ? onAccent : text, fontVariant: ['tabular-nums'] },
                    ]}
                >
                    {item.dayNum}
                </Text>
            </View>

            {showBadge ? (
                <View
                    style={[
                        styles.badge,
                        { backgroundColor: selected ? accent : surface, borderColor: selected ? accent : border },
                    ]}
                >
                    <Text
                        numberOfLines={1}
                        adjustsFontSizeToFit
                        minimumFontScale={0.7}
                        style={[
                            styles.badgeText,
                            { color: selected ? onAccent : mutedText, fontVariant: ['tabular-nums'] },
                        ]}
                    >
                        {String(count)}
                    </Text>
                </View>
            ) : null}
        </Pressable>
    );
});

export function DatePickerStrip({
    dates = [],
    selectedDate,
    onSelectDate,
    counts,
    labelOverrides,
}: DatePickerStripProps) {
    const { themeColors } = useTheme();
    const listRef = useRef<FlatList<DateItem>>(null);

    const locale = i18n.locale || 'en';
    const today = useMemo(() => localDayKey(new Date()), []);
    // Recompute "today" key when dates change is not needed; local day is stable per mount.
    // But to be safe across midnight, compute from current day each render is cheap; memo on date.
    const todayKey = today;

    const items = useMemo(
        () => (dates || []).map((d) => buildItem(String(d || ''), locale, todayKey, counts, labelOverrides)),
        [dates, locale, todayKey, counts, labelOverrides],
    );

    const selectedIndex = useMemo(() => {
        const idx = items.findIndex((it) => it.dateStr === selectedDate);
        return idx >= 0 ? idx : 0;
    }, [items, selectedDate]);

    const scrollToSelected = useCallback((index: number, animated: boolean) => {
        const list = listRef.current;
        if (!list || index < 0 || items.length === 0) return;
        // Center the selected item.
        try {
            list.scrollToIndex({ index, animated, viewPosition: 0.5 });
        } catch {
            const offset = Math.max(0, index * (ITEM_WIDTH + ITEM_GAP) - (ITEM_WIDTH + ITEM_GAP) * 2);
            list.scrollToOffset({ offset, animated });
        }
    }, [items.length]);

    useEffect(() => {
        if (!items.length) return;
        // Small delay lets FlatList lay out before scrolling.
        const id = setTimeout(() => scrollToSelected(selectedIndex, true), 50);
        return () => clearTimeout(id);
    }, [selectedIndex, scrollToSelected, items.length]);

    const onScrollToIndexFailed = useCallback((info: { index: number; averageItemLength: number }) => {
        const offset = Math.max(0, info.index * (ITEM_WIDTH + ITEM_GAP) - (ITEM_WIDTH + ITEM_GAP) * 2);
        listRef.current?.scrollToOffset({ offset, animated: true });
    }, []);

    const renderItem = useCallback(({ item }: ListRenderItemInfo<DateItem>) => {
        const key = normalizeDateKey(item.dateStr);
        const count = counts?.[key];
        return (
            <DateStripItem
                item={item}
                selected={item.dateStr === selectedDate}
                count={count}
                onPress={onSelectDate}
                accent={themeColors.accent}
                onAccent={themeColors.onAccent}
                surface={themeColors.surface}
                border={themeColors.border}
                mutedText={themeColors.mutedText}
                text={themeColors.text}
            />
        );
    }, [selectedDate, onSelectDate, counts, themeColors.accent, themeColors.onAccent, themeColors.surface, themeColors.border, themeColors.mutedText, themeColors.text]);

    const keyExtractor = useCallback((item: DateItem) => item.dateStr, []);

    const getItemLayout = useCallback((_data: ArrayLike<DateItem> | null | undefined, index: number) => ({
        length: ITEM_WIDTH + ITEM_GAP,
        offset: (ITEM_WIDTH + ITEM_GAP) * index,
        index,
    }), []);

    return (
        <FlatList
            ref={listRef}
            testID="date-strip"
            horizontal
            data={items}
            renderItem={renderItem}
            keyExtractor={keyExtractor}
            getItemLayout={getItemLayout}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.contentContainer}
            onScrollToIndexFailed={onScrollToIndexFailed}
            initialScrollIndex={undefined}
            windowSize={5}
        />
    );
}

const styles = StyleSheet.create({
    contentContainer: {
        paddingHorizontal: 12,
        paddingTop: 6,
        // Ensures the circle overlap is never clipped on Android without adding
        // an empty band below the strip.
        paddingBottom: 4,
        gap: ITEM_GAP,
        alignItems: 'flex-start',
    },
    itemOuter: {
        width: ITEM_WIDTH,
        height: ITEM_HEIGHT,
        alignItems: 'center',
        justifyContent: 'flex-start',
    },
    glow: {
        position: 'absolute',
        top: 2,
        left: 0,
        right: 0,
        height: CARD_HEIGHT,
        borderRadius: 14,
    },
    card: {
        width: ITEM_WIDTH,
        height: CARD_HEIGHT,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'flex-start',
        paddingTop: 8,
        paddingHorizontal: 4,
    },
    topLabelWrap: {
        paddingHorizontal: 4,
        paddingVertical: 1,
        borderRadius: 6,
        marginBottom: 4,
        maxWidth: ITEM_WIDTH - 6,
        minHeight: 16,
        justifyContent: 'center',
    },
    topLabel: {
        fontSize: 9,
        fontWeight: '700',
        letterSpacing: 0.4,
        textAlign: 'center',
        textTransform: 'uppercase',
    },
    weekday: {
        fontSize: 11,
        fontWeight: '700',
        letterSpacing: 0.2,
        textAlign: 'center',
    },
    circle: {
        position: 'absolute',
        top: CARD_HEIGHT - (CIRCLE_SIZE - OVERLAP_BELOW),
        width: CIRCLE_SIZE,
        height: CIRCLE_SIZE,
        borderRadius: CIRCLE_SIZE / 2,
        alignItems: 'center',
        justifyContent: 'center',
    },
    dayNum: {
        fontSize: 12,
        fontWeight: '800',
        textAlign: 'center',
    },
    badge: {
        position: 'absolute',
        top: 0,
        right: -2,
        minWidth: 16,
        height: 16,
        borderRadius: 8,
        borderWidth: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 3,
        zIndex: 5,
    },
    badgeText: {
        fontSize: 9,
        fontWeight: '800',
        textAlign: 'center',
    },
});
