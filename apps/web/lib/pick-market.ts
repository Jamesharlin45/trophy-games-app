/**
 * Structured pick markets shared by the Run Analysis prompts, the response
 * validators, the ranker and the approve merge.
 *
 * The list is deliberately limited to markets the grading engine can settle
 * from a final score (plus half-time scores for the first-half markets).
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
};

const LINE_MARKETS: ReadonlySet<PickMarket> = new Set<PickMarket>([
    'total_goals',
    'first_half_goals',
    'team_total',
    'asian_handicap',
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
        .replace(/[\s-]+/g, '_')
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
    const token = value.trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/_+/g, '_');
    const compact = token.replace(/_/g, '');
    if (market === 'double_chance') {
        if (compact === '1x') return '1X';
        if (compact === 'x2') return 'X2';
        if (compact === '12') return '12';
        return null;
    }
    if (market === 'team_total') {
        const combinations: Record<string, string> = {
            homeover: 'home_over',
            overhome: 'home_over',
            homeunder: 'home_under',
            underhome: 'home_under',
            awayover: 'away_over',
            overaway: 'away_over',
            awayunder: 'away_under',
            underaway: 'away_under',
        };
        return combinations[compact] ?? null;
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

    const selectionText = typeof raw.selection === 'string' ? raw.selection : '';
    const selection = market ? normalizeSelection(market, selectionText) : null;
    if (!selection) {
        errors.push(
            market
                ? `selection for ${market} must be one of: ${MARKET_SELECTIONS[market].join(', ')}`
                : 'selection is required',
        );
    }

    const line = lineField(raw.line);
    if (market) {
        if (LINE_MARKETS.has(market)) {
            if (line === null) errors.push(`${market} requires a numeric line`);
        } else if (line !== null && Math.abs(line) > 1e-9) {
            errors.push(`${market} does not use a line`);
        }
    }
    if (line !== null && market) {
        if (!quarterLine(line)) {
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
 * soft diversity rule: no more than half of a tier may share one
 * market+selection key when an alternative within 5 confidence points exists.
 */
export function selectDiverse<T>(
    candidates: readonly T[],
    budget: number,
    keyOf: (item: T) => string,
    confidenceOf: (item: T) => number,
): T[] {
    const remaining = [...candidates];
    const chosen: T[] = [];
    const counts = new Map<string, number>();
    const maxSame = Math.max(1, Math.floor(budget / 2));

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
