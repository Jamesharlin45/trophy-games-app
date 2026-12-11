/**
 * One compact spacing / radius / type scale for the "deep" visual language.
 *
 * Sizes are intentionally small and consistent across every touched screen:
 *   4 / 8 / 12 / 16 spacing, 14px card radius, 14px base text, 12px secondary,
 *   16px section titles and 20–22px for the big numbers.
 *
 * Prefer these tokens over hard-coded numbers in new code; existing screens
 * can migrate incrementally without changing behaviour.
 */

export const spacing = {
    xxs: 2,
    xs: 4,
    sm: 8,
    md: 12,
    lg: 16,
    xl: 24,
} as const;

export const radius = {
    /** Small chips and badges. */
    chip: 8,
    /** Buttons, inputs and compact rows. */
    control: 12,
    /** The standard card radius. */
    card: 14,
    /** Bottom tab bar / large panels. */
    sheet: 22,
    /** Fully rounded pills. */
    pill: 999,
} as const;

export const typeScale = {
    /** Smallest caption (tier pills, counters). */
    micro: 9,
    /** Secondary text, labels, timestamps. */
    secondary: 12,
    /** Base body / team names / list rows. */
    base: 14,
    /** Section titles. */
    section: 16,
    /** Big numbers: time, score, stats. */
    number: 20,
    /** Display numbers on the match header. */
    display: 22,
} as const;

export const controlHeights = {
    /** Minimum touch target. */
    touch: 44,
    /** Compact league chip. */
    chip: 32,
    /** Search input. */
    search: 40,
    /** Standard action row. */
    row: 48,
    /** Settings language row. */
    language: 44,
    /** Settings mode button. */
    mode: 52,
    /** Match row. */
    matchRow: 64,
    /** League section header. */
    leagueHeader: 36,
    /** Bottom tab bar (before the safe-area inset). */
    tabBar: 60,
} as const;
