/**
 * Structured pick markets shared by the Run Analysis prompts, the response
 * validators, the ranker and the approve merge.
 *
 * Markets must be settleable from regular-time score and (when needed)
 * half-time score. Second half = full time minus half time.
 * Corners and cards are excluded because the stored score snapshot does not
 * carry those statistics.
 */

export const PICK_MARKETS = [
    '1x2',
    'double_chance',
    'draw_no_bet',
    'total_goals',
    'btts',
    'first_half_goals',
    'first_half_result',
    'team_total',
    'win_to_nil',
    'asian_handicap',
    'correct_score',
    'draw',
    'win_either_half',
    'win_both_halves',
    'highest_scoring_half',
    'ht_ft',
    'exact_total_goals',
    'odd_even_goals',
    'result_and_btts',
    'both_halves_goals',
] as const;

export type PickMarket = (typeof PICK_MARKETS)[number];
export type PickRisk = 'low' | 'medium' | 'high';

export const MARKET_SELECTIONS: Record<PickMarket, readonly string[]> = {
    '1x2': ['home', 'away', 'draw'],
    double_chance: ['1X', 'X2', '12'],
    draw_no_bet: ['home', 'away'],
    total_goals: ['over', 'under'],
    btts: ['yes', 'no'],
    first_half_goals: ['over', 'under'],
    first_half_result: ['home', 'away', 'draw'],
    team_total: ['home_over', 'home_under', 'away_over', 'away_under'],
    win_to_nil: ['home', 'away'],
    asian_handicap: ['home', 'away'],
    correct_score: ['score'],
    draw: ['yes'],
    win_either_half: ['home', 'away'],
    win_both_halves: ['home', 'away'],
    highest_scoring_half: ['first', 'second', 'equal'],
    ht_ft: ['home_home', 'home_draw', 'home_away', 'draw_home', 'draw_draw', 'draw_away', 'away_home', 'away_draw', 'away_away'],
    exact_total_goals: ['exact'],
    odd_even_goals: ['odd', 'even'],
    result_and_btts: ['home_yes', 'home_no', 'away_yes', 'away_no', 'draw_yes', 'draw_no'],
    both_halves_goals: ['home', 'away'],
};

const LINE_MARKETS: ReadonlySet<PickMarket> = new Set<PickMarket>([
    'total_goals',
    'first_half_goals',
    'team_total',
    'asian_handicap',
    'exact_total_goals',
]);

const GOAL_LINE_MARKETS: ReadonlySet<PickMarket> = new Set<PickMarket>([
    'total_goals',
    'first_half_goals',
    'team_total',
]);

export interface ValidatedPick {
    market: PickMarket;
    selection: string;
    line: number | null;
    pick: string;
    confidence: number;
    risk: PickRisk;
    reasoning: string[];
    sources: string[];
}

export type PickValidation =
    | { ok: true; pick: ValidatedPick }
    | { ok: false; errors: string[] };

export type StructuredPickOutcome =
    | { status: 'valid'; pick: ValidatedPick }
    | { status: 'no_pick'; reason: string }
    | { status: 'invalid'; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeMarket(value: string): PickMarket | null {
    const key = value
        .trim()
        .toLowerCase()
        .replace(/[\s/.-]+/g, '_')
        .replace(/_+/g, '_');
    const aliases: Record<string, PickMarket> = {
        '1x2': '1x2',
        match_result: '1x2',
        moneyline: '1x2',
        double_chance: 'double_chance',
        doublechance: 'double_chance',
        draw_no_bet: 'draw_no_bet',
        dnb: 'draw_no_bet',
        total_goals: 'total_goals',
        goals: 'total_goals',
        over_under: 'total_goals',
        btts: 'btts',
        both_teams_to_score: 'btts',
        first_half_goals: 'first_half_goals',
        '1st_half_goals': 'first_half_goals',
        first_half_total_goals: 'first_half_goals',
        first_half_result: 'first_half_result',
        '1st_half_result': 'first_half_result',
        ht_result: 'first_half_result',
        team_total: 'team_total',
        team_totals: 'team_total',
        win_to_nil: 'win_to_nil',
        asian_handicap: 'asian_handicap',
        ah: 'asian_handicap',
        handicap: 'asian_handicap',
        correct_score: 'correct_score',
        exact_score: 'correct_score',
        cs: 'correct_score',
        draw: 'draw',
        match_draw: 'draw',
        win_either_half: 'win_either_half',
        to_win_either_half: 'win_either_half',
        win_both_halves: 'win_both_halves',
        to_win_both_halves: 'win_both_halves',
        highest_scoring_half: 'highest_scoring_half',
        highest_scoring_half_2nd_half: 'highest_scoring_half',
        ht_ft: 'ht_ft',
        htft: 'ht_ft',
        half_time_full_time: 'ht_ft',
        exact_total_goals: 'exact_total_goals',
        total_goals_exact: 'exact_total_goals',
        exact_goals: 'exact_total_goals',
        odd_even_goals: 'odd_even_goals',
        odd_even: 'odd_even_goals',
        goals_odd_even: 'odd_even_goals',
        result_and_btts: 'result_and_btts',
        result_btts: 'result_and_btts',
        result_total_goals: 'result_and_btts',
        both_halves_goals: 'both_halves_goals',
        team_to_score_in_both_halves: 'both_halves_goals',
        score_in_both_halves: 'both_halves_goals',
    };
    return aliases[key] ?? null;
}

function sideAlias(value: string): string | null {
    const key = value.trim().toLowerCase();
    if (key === 'home' || key === '1' || key === 'h') return 'home';
    if (key === 'away' || key === '2' || key === 'a') return 'away';
    if (key === 'draw' || key === 'x' || key === 'd' || key === 'tie') return 'draw';
    if (key === 'over' || key === 'o') return 'over';
    if (key === 'under' || key === 'u') return 'under';
    if (key === 'yes' || key === 'gg') return 'yes';
    if (key === 'no' || key === 'ng') return 'no';
    return null;
}

function normalizeSelection(market: PickMarket, value: string): string | null {
    const token = value.trim().toLowerCase().replace(/[\s/-]+/g, '_').replace(/_+/g, '_');
    const compact = token.replace(/_/g, '');
    if (market === 'double_chance') {
        if (compact === '1x' || compact === 'homedraw' || compact === '1draw') return '1X';
        if (compact === 'x2' || compact === 'awaydraw' || compact === '2draw' || compact === 'drawaway') return 'X2';
        if (compact === '12' || compact === 'homeaway') return '12';
        return null;
    }
    if (market === 'team_total') {
        const combinations: Record<string, string> = {
            homeover: 'home_over', overhome: 'home_over', '1over': 'home_over',
            homeunder: 'home_under', underhome: 'home_under', '1under': 'home_under',
            awayover: 'away_over', overaway: 'away_over', '2over': 'away_over',
            awayunder: 'away_under', underaway: 'away_under', '2under': 'away_under',
        };
        return combinations[compact] ?? null;
    }
    if (market === 'correct_score') {
        const m = value.trim().match(/^(\d+)\s*[-:]\s*(\d+)$/);
        if (m) return `${m[1]}-${m[2]}`;
        return null;
    }
    if (market === 'draw') {
        if (compact === 'yes' || compact === 'draw' || compact === 'x') return 'yes';
        return null;
    }
    if (market === 'highest_scoring_half') {
        if (compact === '1' || compact === '1st' || compact === 'first' || compact === 'firsthalf' || compact === '1sthalf') return 'first';
        if (compact === '2' || compact === '2nd' || compact === 'second' || compact === 'secondhalf' || compact === '2ndhalf') return 'second';
        if (compact === 'equal' || compact === 'tie' || compact === 'draw' || compact === 'x') return 'equal';
        return null;
    }
    if (market === 'ht_ft') {
        const map: Record<string, string> = {
            '1_1': 'home_home', home_home: 'home_home', hh: 'home_home',
            '1_x': 'home_draw', home_draw: 'home_draw', hd: 'home_draw',
            '1_2': 'home_away', home_away: 'home_away', ha: 'home_away',
            'x_1': 'draw_home', draw_home: 'draw_home', dh: 'draw_home',
            'x_x': 'draw_draw', draw_draw: 'draw_draw', dd: 'draw_draw',
            'x_2': 'draw_away', draw_away: 'draw_away', da: 'draw_away',
            '2_1': 'away_home', away_home: 'away_home', ah: 'away_home',
            '2_x': 'away_draw', away_draw: 'away_draw', ad: 'away_draw',
            '2_2': 'away_away', away_away: 'away_away', aa: 'away_away',
        };
        return map[token] ?? map[compact] ?? null;
    }
    if (market === 'exact_total_goals') {
        const n = Number(value.trim());
        if (Number.isInteger(n) && n >= 0 && n <= 20) return String(n);
        if (compact === 'exact') return 'exact';
        return null;
    }
    if (market === 'odd_even_goals') {
        if (compact === 'odd' || compact === 'o') return 'odd';
        if (compact === 'even' || compact === 'e') return 'even';
        return null;
    }
    if (market === 'result_and_btts') {
        const map: Record<string, string> = {
            home_yes: 'home_yes', '1_yes': 'home_yes', home_gg: 'home_yes', '1_gg': 'home_yes',
            home_no: 'home_no', '1_no': 'home_no', home_ng: 'home_no', '1_ng': 'home_no',
            away_yes: 'away_yes', '2_yes': 'away_yes', away_gg: 'away_yes', '2_gg': 'away_yes',
            away_no: 'away_no', '2_no': 'away_no', away_ng: 'away_no', '2_ng': 'away_no',
            draw_yes: 'draw_yes', x_yes: 'draw_yes', draw_gg: 'draw_yes',
            draw_no: 'draw_no', x_no: 'draw_no', draw_ng: 'draw_no',
        };
        return map[token] ?? null;
    }
    if (market === 'both_halves_goals' || market === 'win_either_half' || market === 'win_both_halves') {
        const side = sideAlias(value);
        if (side === 'home' || side === 'away') return side;
        return null;
    }
    const side = sideAlias(value);
    if (!side) return null;
    return MARKET_SELECTIONS[market].includes(side) ? side : null;
}

function lineField(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
        const parsed = Number(value.trim().replace(',', '.'));
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function quarterLine(value: number): boolean {
    return Math.abs(value * 4 - Math.round(value * 4)) < 1e-9;
}

function normalizeSources(value: unknown): string[] | null {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) return null;
    return value
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
        .map((entry) => entry.trim())
        .filter((entry) => entry.startsWith('http://') || entry.startsWith('https://'))
        .slice(0, 3);
}

function validateReasoning(value: unknown): string[] | null {
    if (!Array.isArray(value)) return null;
    const reasoning = value
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
        .map((entry) => entry.trim());
    if (reasoning.length < 3 || reasoning.length > 5) return null;
    return reasoning;
}

export function validateStructuredPick(raw: Record<string, unknown>): PickValidation {
    const errors: string[] = [];

    const marketText = typeof raw.market === 'string' ? raw.market : '';
    const market = normalizeMarket(marketText);
    if (!market) errors.push(`market must be one of: ${PICK_MARKETS.join(', ')}`);

    const selectionText = typeof raw.selection === 'string' ? raw.selection : (typeof raw.selection === 'number' ? String(raw.selection) : '');
    let selection = market ? normalizeSelection(market, selectionText) : null;
    // exact_total_goals may be provided as line only
    let line = lineField(raw.line);
    if (market === 'exact_total_goals' && selection === null && line !== null && Number.isInteger(line) && line >= 0) {
        selection = String(line);
    }
    if (market === 'correct_score' && selection === null) {
        // accept "home-away" given as line? no. try raw.selection as "2-1"
        const rawSel = typeof raw.selection === 'string' ? raw.selection.trim() : '';
        const m = rawSel.match(/^(\d+)\s*[-:]\s*(\d+)$/);
        if (m) selection = `${m[1]}-${m[2]}`;
    }
    if (!selection) {
        const hint = market === 'correct_score' ? 'a score like 2-1'
            : market === 'exact_total_goals' ? 'an integer goal total (e.g. 2)'
            : market ? MARKET_SELECTIONS[market].join(', ') : 'required';
        errors.push(market ? `selection for ${market} must be ${hint}` : 'selection is required');
    }

    if (market) {
        if (market === 'exact_total_goals') {
            // line is optional if selection carries the number; normalize line
            const n = selection !== null ? Number(selection) : null;
            if (line === null && n !== null && Number.isFinite(n)) line = n;
            if (line === null || !Number.isInteger(line) || line < 0) errors.push('exact_total_goals requires an integer line >= 0');
        } else if (LINE_MARKETS.has(market)) {
            if (line === null) errors.push(`${market} requires a numeric line`);
        } else if (line !== null && Math.abs(line) > 1e-9) {
            errors.push(`${market} does not use a line`);
        }
    }
    if (line !== null && market) {
        if (market === 'exact_total_goals') {
            if (!Number.isInteger(line) || line < 0) errors.push('exact_total_goals line must be an integer >= 0');
        } else if (!quarterLine(line)) {
            errors.push('line must be a multiple of 0.25');
        } else if (GOAL_LINE_MARKETS.has(market) && line <= 0) {
            errors.push(`${market} line must be greater than 0`);
        } else if (market === 'asian_handicap' && Math.abs(line) > 5) {
            errors.push('asian handicap line must be between -5 and 5');
        }
    }

    const pick = typeof raw.pick === 'string' ? raw.pick.trim() : '';
    if (pick === '') errors.push('pick is required');

    const confidenceRaw = raw.confidence;
    const confidence =
        typeof confidenceRaw === 'number' && Number.isFinite(confidenceRaw)
            ? Math.min(100, Math.max(0, Math.round(confidenceRaw)))
            : null;
    if (confidence === null) errors.push('confidence must be a number between 0 and 100');

    const risk = raw.risk;
    if (risk !== 'low' && risk !== 'medium' && risk !== 'high') {
        errors.push('risk must be "low", "medium" or "high"');
    }

    const reasoning = validateReasoning(raw.reasoning);
    if (!reasoning) errors.push('reasoning must contain 3 to 5 short strings');

    const sources = normalizeSources(raw.sources);
    if (!sources) errors.push('sources must be an array of URLs');

    if (
        errors.length > 0 ||
        !market ||
        !selection ||
        confidence === null ||
        !reasoning ||
        !sources ||
        (risk !== 'low' && risk !== 'medium' && risk !== 'high')
    ) {
        return { ok: false, errors };
    }

    return {
        ok: true,
        pick: {
            market,
            selection,
            line: LINE_MARKETS.has(market) ? line : null,
            pick,
            confidence,
            risk,
            reasoning,
            sources,
        },
    };
}

/** Parse one model object. An explicit "No pick" is reported separately so
 * callers do not retry a deliberate abstention. */
export function parseStructuredPick(raw: unknown): StructuredPickOutcome {
    if (!isRecord(raw)) return { status: 'invalid', errors: ['response is not a JSON object'] };

    const pickText = typeof raw.pick === 'string' ? raw.pick.trim() : '';
    const marketText = typeof raw.market === 'string' ? raw.market.trim() : '';
    if (/^no\s*pick$/i.test(pickText) || /^(?:none|no_pick|no bet)$/i.test(marketText)) {
        const reasoning = Array.isArray(raw.reasoning)
            ? raw.reasoning.filter((entry): entry is string => typeof entry === 'string')
            : [];
        return {
            status: 'no_pick',
            reason: reasoning.join('; ') || 'analyst found no market with enough support',
        };
    }

    const validation = validateStructuredPick(raw);
    return validation.ok
        ? { status: 'valid', pick: validation.pick }
        : { status: 'invalid', errors: validation.errors };
}

/** Stable key for the diversity rule: market plus selection type. */
export function pickKeyOf(market: string | null | undefined, selection: string | null | undefined): string {
    const m = typeof market === 'string' ? market.trim().toLowerCase() : '';
    const s = typeof selection === 'string' ? selection.trim().toLowerCase() : '';
    return m !== '' && s !== '' ? `${m}:${s}` : 'legacy';
}

/** Market-only key (used for the "max 40% of one tier on same market" rule). */
export function pickMarketKeyOf(market: string | null | undefined): string {
    const m = typeof market === 'string' ? market.trim().toLowerCase() : '';
    return m !== '' ? m : 'legacy';
}

/** Human label for the chosen market. */
export function formatPickLabel(
    market: PickMarket,
    selection: string,
    line: number | null,
): string {
    const cap = (value: string): string => value.charAt(0).toUpperCase() + value.slice(1);
    const side = selection.replace(/_/g, ' ');
    switch (market) {
        case '1x2':
            return selection === 'draw' ? 'Draw' : `${cap(selection)} Win`;
        case 'double_chance':
            return `Double Chance ${selection}`;
        case 'draw_no_bet':
            return `${cap(selection)} Draw No Bet`;
        case 'total_goals':
            return `${cap(selection)} ${line ?? ''} Goals`.replace(/\s+/g, ' ').trim();
        case 'btts':
            return `BTTS ${cap(selection)}`;
        case 'correct_score':
            return `Correct Score ${selection}`;
        case 'draw':
            return 'Draw';
        case 'win_either_half':
            return `${cap(selection)} to Win Either Half`;
        case 'win_both_halves':
            return `${cap(selection)} to Win Both Halves`;
        case 'highest_scoring_half':
            return selection === 'equal' ? 'Highest Scoring Half: Equal' : `Highest Scoring Half: ${cap(selection)}`;
        case 'ht_ft': {
            const [ht, ft] = selection.split('_');
            const name = (v: string): string => v === 'draw' ? 'Draw' : cap(v);
            return `HT/FT ${name(ht ?? '')}/${name(ft ?? '')}`;
        }
        case 'exact_total_goals':
            return `Exact Total Goals ${selection}`;
        case 'odd_even_goals':
            return `Total Goals ${cap(selection)}`;
        case 'result_and_btts': {
            const [res, btts] = selection.split('_');
            const resName = res === 'draw' ? 'Draw' : `${cap(res ?? '')} Win`;
            return `${resName} & BTTS ${btts === 'yes' ? 'Yes' : 'No'}`;
        }
        case 'both_halves_goals':
            return `${cap(selection)} to Score in Both Halves`;
        case 'first_half_goals':
            return `First Half ${cap(selection)} ${line ?? ''} Goals`.replace(/\s+/g, ' ').trim();
        case 'first_half_result':
            return selection === 'draw' ? 'First Half Draw' : `First Half ${cap(selection)} Win`;
        case 'team_total': {
            const [team, direction] = selection.split('_');
            return `${cap(team)} Team Total ${cap(direction)} ${line ?? ''}`.replace(/\s+/g, ' ').trim();
        }
        case 'win_to_nil':
            return `${cap(selection)} Win to Nil`;
        case 'asian_handicap':
            return `${cap(selection)} Asian Handicap ${line !== null && line > 0 ? '+' : ''}${line ?? ''}`.trim();
        default:
            return `${market} ${side}`.trim();
    }
}

/** One-line market menu used by both analyst prompts. */
export function marketMenuText(): string {
    return PICK_MARKETS.map(
        (market) => `${market} (${MARKET_SELECTIONS[market].join(', ')})`,
    ).join('; ');
}

/**
 * Pick up to `budget` items from a confidence-sorted list while respecting a
 * soft diversity rule: at most `maxShare` (default 40%) of a tier may share
 * one key when an alternative within 5 confidence points exists.
 */
export function selectDiverse<T>(
    candidates: readonly T[],
    budget: number,
    keyOf: (item: T) => string,
    confidenceOf: (item: T) => number,
    maxShare = 0.4,
): T[] {
    const remaining = [...candidates];
    const chosen: T[] = [];
    const counts = new Map<string, number>();
    const maxSame = Math.max(1, Math.floor(budget * maxShare));

    while (chosen.length < budget && remaining.length > 0) {
        const candidate = remaining[0];
        const candidateKey = keyOf(candidate);
        const candidateCount = counts.get(candidateKey) ?? 0;

        if (candidateCount < maxSame) {
            chosen.push(remaining.shift() ?? candidate);
            counts.set(candidateKey, candidateCount + 1);
            continue;
        }

        const confidenceFloor = confidenceOf(candidate) - 5;
        const alternativeIndex = remaining.findIndex((item, index) => {
            if (index === 0) return false;
            const key = keyOf(item);
            return (
                key !== candidateKey &&
                confidenceOf(item) >= confidenceFloor &&
                (counts.get(key) ?? 0) < maxSame
            );
        });

        if (alternativeIndex >= 0) {
            const [alternative] = remaining.splice(alternativeIndex, 1);
            chosen.push(alternative);
            counts.set(keyOf(alternative), (counts.get(keyOf(alternative)) ?? 0) + 1);
            continue;
        }

        chosen.push(remaining.shift() ?? candidate);
        counts.set(candidateKey, candidateCount + 1);
    }

    return chosen;
}
