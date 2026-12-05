/**
 * Pure grading engine for published picks.
 *
 * The engine grades from a score snapshot that carries both regular-time and
 * first-half goals. It never reads configuration, the database or the clock,
 * so every market rule is directly testable.
 *
 * Supported markets:
 *  - 1X2 / match result (home, away, draw, 1 / X / 2, "<team> to win")
 *  - Double Chance (1X / X2 / 12 and the textual forms)
 *  - Draw No Bet (void on a draw)
 *  - Over / Under any line, including integer pushes and quarter lines
 *  - Both Teams To Score (yes / no)
 *  - Correct Score (only with an explicit score; otherwise needs AI fallback)
 *  - HT/FT (half-time result followed by full-time result)
 *  - First Half versions of every market above
 *  - Asian Handicap (integer, half and quarter lines)
 *  - Team total goals over / under
 *  - Win to nil and clean sheet
 *  - Total goals exact / range, odd / even
 *  - Corners and cards (only when the score snapshot carries the statistic)
 *
 * Text is parsed in English, French and Spanish. Structured AI fields
 * (`market`, `selection`, `line`) are preferred when present.
 *
 * Quarter-line mapping (two half-stakes are combined):
 *   won + won   -> won
 *   lost + lost -> lost
 *   won + void  -> won  (half win)
 *   lost + void -> lost (half loss)
 *   won + lost  -> void (the two half-stakes cancel out)
 *
 * Integer lines push when the total equals the line and settle as void.
 */

export type SettlementOutcome = 'won' | 'lost' | 'void';
export type SettlementSource = 'auto' | 'ai' | 'admin';

export interface StatPair {
    home: number;
    away: number;
}

export interface MatchStatistics {
    corners?: StatPair | null;
    cards?: StatPair | null;
    yellowCards?: StatPair | null;
}

export interface MatchScores {
    /** Regular-time (90-minute) goals; extra-time goals must not be used. */
    home: number | null | undefined;
    away: number | null | undefined;
    /** Half-time goals, needed by first-half and HT/FT markets. */
    htHome?: number | null | undefined;
    htAway?: number | null | undefined;
    /** Optional fixture statistics (corners/cards) for those markets. */
    stats?: MatchStatistics | null;
}

export interface PickInput {
    /** Free text from AI (suggestedBet / pick / prediction). */
    text?: string | null;
    /** Structured fields written by newer AI runs. */
    market?: string | null;
    selection?: string | null;
    line?: number | null;
    homeName?: string | null;
    awayName?: string | null;
}

export interface GradeDetail {
    outcome: SettlementOutcome | null;
    /** Short, non-sensitive explanation used for settle_reason. */
    reason: string;
    market: string;
    period: 'full' | 'first-half' | 'htft';
}

type Side = 'home' | 'away' | 'draw';
type Result = 'home' | 'away' | 'draw';
type Period = GradeDetail['period'];

function normalize(value: string): string {
    return value
        .toLowerCase()
        .replace(/[−–—]/g, '-')
        .replace(/['’]/g, '')
        .replace(/[^a-z0-9./+-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function compact(value: string): string {
    return value.replace(/\s+/g, '');
}

function validGoals(value: number | null | undefined): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function resultOf(home: number, away: number): Result {
    return home > away ? 'home' : away > home ? 'away' : 'draw';
}

function sideResult(side: Side, result: Result): SettlementOutcome {
    return side === result ? 'won' : 'lost';
}

/** Resolve a side from English, French and Spanish vocabulary + team names. */
function sideOf(value: string, homeName: string, awayName: string): Side | null {
    const text = normalize(value);
    if (/\b(?:home|domicile|local|casa|hote)\b/.test(text)) return 'home';
    if (/\b(?:away|exterieur|extérieur|visitante|visiteur)\b/.test(text)) return 'away';
    if (/\b(?:draw|nul|empate|tie)\b/.test(text)) return 'draw';
    const home = normalize(homeName);
    const away = normalize(awayName);
    if (home && text.includes(home)) return 'home';
    if (away && text.includes(away)) return 'away';
    return null;
}

function codeToSide(code: string): Side | null {
    const c = compact(normalize(code));
    if (c === '1' || c === 'h' || c === 'home' || c === 'domicile' || c === 'local') return 'home';
    if (c === '2' || c === 'a' || c === 'away' || c === 'exterieur' || c === 'visitante') return 'away';
    if (c === 'x' || c === 'd' || c === 'draw' || c === 'nul' || c === 'empate') return 'draw';
    return null;
}

/** Parse a decimal that may use a comma (French/Spanish). */
function parseLine(value: string): number | null {
    const text = value.trim().replace(',', '.');
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : null;
}

/** Combine the two half-stakes of a quarter line. See the file header. */
function combineHalves(first: SettlementOutcome | null, second: SettlementOutcome | null): SettlementOutcome | null {
    if (first === null || second === null) return null;
    if (first === second) return first;
    if ((first === 'won' && second === 'void') || (first === 'void' && second === 'won')) return 'won';
    if ((first === 'lost' && second === 'void') || (first === 'void' && second === 'lost')) return 'lost';
    return 'void';
}

/** Split a .25 / .75 line into its two half-lines; null for other lines. */
function quarterSplit(line: number): [number, number] | null {
    const scaled = line * 4;
    const mod = ((scaled % 4) + 4) % 4;
    if (Math.abs(mod - 1) < 1e-9) return [line - 0.25, line + 0.25];
    if (Math.abs(mod - 3) < 1e-9) return [line - 0.25, line + 0.25];
    return null;
}

function overUnder(line: number, total: number, wantOver: boolean): SettlementOutcome {
    if (Math.abs(total - line) < 1e-9) return 'void';
    return (wantOver ? total > line : total < line) ? 'won' : 'lost';
}

function applyLineOutcome(line: number, total: number, wantOver: boolean): SettlementOutcome {
    const halves = quarterSplit(line);
    if (!halves) return overUnder(line, total, wantOver);
    return combineHalves(overUnder(halves[0], total, wantOver), overUnder(halves[1], total, wantOver))
        ?? 'void';
}

function handicapOutcome(line: number, side: 'home' | 'away', home: number, away: number): SettlementOutcome {
    const adjusted = side === 'home' ? home + line - away : away + line - home;
    const rounded = Math.round(adjusted * 1000) / 1000;
    return rounded > 0 ? 'won' : rounded < 0 ? 'lost' : 'void';
}

function applyHandicap(line: number, side: 'home' | 'away', home: number, away: number): SettlementOutcome {
    const halves = quarterSplit(line);
    if (!halves) return handicapOutcome(line, side, home, away);
    return combineHalves(
        handicapOutcome(halves[0], side, home, away),
        handicapOutcome(halves[1], side, home, away),
    ) ?? 'void';
}

/** Translate structured AI fields into the canonical text the parser reads.
 * Structured fields win over the free text when both are present. */
export function pickText(pick: PickInput): string {
    const text = pick.text?.trim() ?? '';
    const market = pick.market?.trim() ?? '';
    const selection = pick.selection?.trim() ?? '';
    const line = typeof pick.line === 'number' && Number.isFinite(pick.line) ? pick.line : null;
    if (!market && !selection && line === null) return text;

    // Markets and selections are stored snake_case by the structured AI
    // output; normalise separators so the same parser handles text and
    // structured picks ("first_half_goals", "home_over", ...).
    const m = market.toLowerCase().replace(/[_-]+/g, ' ');
    const s = selection.trim().replace(/_/g, ' ');
    const lineText = line !== null ? `${Math.abs(line)}` : '';
    const firstHalf = /\b(?:first|1st)[ -]?half|mi[- ]?temps|primer tiempo|primera parte/.test(m)
        ? 'First Half '
        : '';

    let out = '';
    if (/correct\s*score|exact\s*score|resultado\s*exacto/.test(m)) {
        out = `Correct score ${s}`;
    } else if (/^ht\s*\/?\s*ft$|half\s*time\s*\/?\s*full\s*time|mi[- ]?temps\s*\/?\s*fin/.test(m)) {
        out = `HT/FT ${s}`;
    } else if (/result.*btts|btts.*result/.test(m)) {
        out = `Result and BTTS ${s}`;
    } else if (/both\s*teams|btts/.test(m)) {
        out = `Both teams to score ${s}`;
    } else if (/double\s*chance/.test(m)) {
        out = `Double chance ${s}`;
    } else if (/draw\s*no\s*bet|\bdnb\b|sans\s*nul|empate\s*no/.test(m)) {
        out = `${s} draw no bet`;
    } else if (/asian\s*handicap|\bah\b|h[aá]ndicap/.test(m)) {
        out = `Asian handicap ${s}${line !== null ? ` ${line}` : ''}`;
    } else if (/team\s*total/.test(m)) {
        out = `${firstHalf}Team total ${s}${lineText ? ` ${lineText}` : ''}`;
    } else if (/win\s*to\s*nil|gagne\s*sans|gana\s*sin/.test(m)) {
        out = `Win to nil ${s}`;
    } else if (/win\s*both\s*halves/.test(m)) {
        out = `Win both halves ${s}`;
    } else if (/win\s*either\s*half/.test(m)) {
        out = `Win either half ${s}`;
    } else if (/both\s*halves\s*goals|score\s*in\s*both\s*halves/.test(m)) {
        out = `Both halves goals ${s}`;
    } else if (/highest\s*scoring\s*half/.test(m)) {
        out = `Highest scoring half ${s}`;
    } else if (/exact\s*total\s*goals|total\s*goals\s*exact/.test(m)) {
        out = `Exact total goals ${line !== null ? lineText : s}`;
    } else if (/odd\s*even/.test(m)) {
        out = `Odd even goals ${s}`;
    } else if (/clean\s*sheet|porte\s*inviol|porteria\s*a\s*cero/.test(m)) {
        out = `Clean sheet ${s}`;
    } else if (/corners?/.test(m)) {
        out = `${firstHalf}Corners ${/under|moins|menos/.test(s.toLowerCase()) ? 'Under' : 'Over'} ${lineText}`;
    } else if (/cards?/.test(m)) {
        out = `${firstHalf}Cards ${/under|moins|menos/.test(s.toLowerCase()) ? 'Under' : 'Over'} ${lineText}`;
    } else if (/over\s*\/?\s*under|total\s*goals|first\s*half\s*goals|\bo\/u\b/.test(m)) {
        out = `${firstHalf}${/under|moins|menos/.test(s.toLowerCase()) ? 'Under' : 'Over'} ${lineText}`;
    } else if (/^draw$/.test(m)) {
        out = 'Draw';
    } else if (/1x2|match\s*result|^result$|winner|moneyline/.test(m)) {
        out = `${firstHalf}${s || text}`;
    } else {
        out = [market, selection, lineText].filter(Boolean).join(' ');
    }
    out = out.trim();
    return out !== '' ? out : text;
}

interface ParsedPick {
    text: string;
    period: Period;
}

const HALF_MARKER = /^(?:(?:1st|first)[ -]?half|half[ -]?time|halftime|ht|1h|premi[eè]re? mi[- ]?temps|mi[- ]?temps|primer tiempo|primera parte)\b\s*/;

function parsePick(raw: string): ParsedPick {
    let text = normalize(raw);
    let period: Period = 'full';

    // HT/FT must be detected before first-half markers are stripped.
    if (/ht\s*\/?\s*ft|half\s*time\s*\/?\s*full\s*time|mi[- ]?temps\s*\/?\s*fin|descanso\s*\/?\s*final/.test(text)) {
        period = 'htft';
        text = text
            .replace(/half\s*time\s*\/?\s*full\s*time/, 'ht ft')
            .replace(/ht\s*\/\s*ft/, 'ht ft')
            .replace(/\bhtft\b/, 'ht ft');
    } else if (HALF_MARKER.test(text)) {
        period = 'first-half';
        text = text.replace(HALF_MARKER, '');
    } else if (/\b(?:1st|first)[ -]?half\b|\bhalf[ -]?time\b|\bhalftime\b|\bmi[- ]?temps\b|\bprimer tiempo\b|\bprimera parte\b/.test(text)) {
        period = 'first-half';
        text = text
            .replace(/\b(?:1st|first)[ -]?half\b|\bhalf[ -]?time\b|\bhalftime\b|\bmi[- ]?temps\b|\bprimer tiempo\b|\bprimera parte\b/g, ' ')
            .trim();
    }
    text = text
        .replace(/^(?:full[ -]?time|ft|match)\s+(?:result\s+|winner\s+)?/i, '')
        .replace(/\b(?:full[ -]?time|ft)\s+result\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return { text, period };
}

const OVER_WORDS = /^(?:over|ov|o|plus\s+de|mas\s+de|m[aá]s\s+de|over\s+goals?)$/;
const UNDER_WORDS = /^(?:under|un|u|moins\s+de|menos\s+de|under\s+goals?)$/;

interface DirectionLine {
    wantOver: boolean;
    line: number;
}

/** Find "over/under <line>" anywhere in the normalised text. */
function directionLine(text: string): DirectionLine | null {
    const match = /\b(over|under|ov|un|o|u|plus\s+de|moins\s+de|mas\s+de|m[aá]s\s+de|menos\s+de)\s*([+-]?\d+(?:[.,]\d+)?)\b/.exec(text);
    if (!match) return null;
    const line = parseLine(match[2]);
    if (line === null) return null;
    const word = match[1].replace(/\s+/g, ' ');
    return { wantOver: OVER_WORDS.test(word) && !UNDER_WORDS.test(word), line };
}

function parseCorrectScore(text: string): { home: number; away: number } | null {
    const match = /^(?:correct\s*score|exact\s*score|score\s*exact|resultado\s*exacto|score)\s*[:\-]?\s*(\d+)\s*[-:/.]\s*(\d+)$/.exec(text);
    if (!match) return null;
    const home = Number(match[1]);
    const away = Number(match[2]);
    return Number.isFinite(home) && Number.isFinite(away) ? { home, away } : null;
}

function parseTeamTotal(text: string, homeName: string, awayName: string): {
    side: 'home' | 'away';
    wantOver: boolean;
    line: number;
} | null {
    if (!/\bteam\s*total\b|\bteam\s*goals?\b/.test(text)) return null;
    const dir = directionLine(text);
    if (!dir) return null;
    const withoutLine = text.replace(/\b(over|under|ov|un|o|u|plus\s+de|moins\s+de|mas\s+de|m[aá]s\s+de|menos\s+de)\s*[+-]?\d+(?:[.,]\d+)?\b/, ' ');
    const side = sideOf(withoutLine, homeName, awayName);
    if (side !== 'home' && side !== 'away') return null;
    return { side, wantOver: dir.wantOver, line: dir.line };
}

function gradeCore(
    text: string,
    period: Period,
    scores: MatchScores,
    homeName: string,
    awayName: string,
): Omit<GradeDetail, 'market'> {
    const ungradable = (reason: string): Omit<GradeDetail, 'market'> => ({ outcome: null, reason, period });
    const scored = (reason: string, outcome: SettlementOutcome): Omit<GradeDetail, 'market'> => ({ outcome, reason, period });

    // HT/FT uses both half-time and full-time scores.
    if (period === 'htft') {
        if (!validGoals(scores.home) || !validGoals(scores.away)
            || !validGoals(scores.htHome) || !validGoals(scores.htAway)) {
            return ungradable('HT/FT needs both half-time and full-time scores');
        }
        const htftText = text.replace(/^ht\s*ft\b/, '').trim();
        const normalized = htftText.replace(/_/g, ' ');
        const parts = normalized.split(/[/|]+|\s+-\s+|\s+/)
            .map((part) => codeToSide(part) ?? sideOf(part, homeName, awayName))
            .filter((side): side is Side => side !== null);
        if (parts.length !== 2) return ungradable('HT/FT selection not recognised');
        const htResult = resultOf(scores.htHome, scores.htAway);
        const ftResult = resultOf(scores.home, scores.away);
        const correct = parts[0] === htResult && parts[1] === ftResult;
        return scored(`HT/FT ${parts[0]}/${parts[1]} vs ${htResult}/${ftResult}`, correct ? 'won' : 'lost');
    }

    const home = period === 'first-half' ? scores.htHome : scores.home;
    const away = period === 'first-half' ? scores.htAway : scores.away;
    if (!validGoals(home) || !validGoals(away)) {
        return ungradable(period === 'first-half' ? 'first-half score unavailable' : 'final score unavailable');
    }
    const result = resultOf(home, away);
    const total = home + away;
    const ct = compact(text);

    // --- Result and BTTS (needs FT result + both-teams-scored). ---
    if (/result\s*(?:and|&|\+)\s*(?:btts|both\s*teams|gg)/.test(text) || /(?:btts|both\s*teams)\s*(?:and|&|\+)\s*result/.test(text)) {
        const wantBtts = /\byes\b|\bgg\b/.test(text) && !/\bno\b|\bng\b/.test(text);
        const side = sideOf(text.replace(/result\s*(?:and|&|\+)\s*(?:btts|both\s*teams(?:\s*to\s*score)?|gg)|(?:btts|both\s*teams(?:\s*to\s*score)?)\s*(?:and|&|\+)\s*result|\b(?:yes|no|gg|ng|btts|both\s*teams\s*to\s*score)\b/g, ' '), homeName, awayName)
            ?? codeToSide(text.replace(/[^12xX\s]/g, ' ').trim());
        if (!side) return ungradable('result and BTTS side not recognised');
        const both = home > 0 && away > 0;
        const resultOk = side === result;
        const bttsOk = both === wantBtts;
        return scored(`result ${side} & BTTS ${wantBtts ? 'yes' : 'no'} at ${home}-${away}`, resultOk && bttsOk ? 'won' : 'lost');
    }

    // --- Win either half / win both halves / both halves goals / highest scoring half (need HT). ---
    if (/win\s*(?:either|any)\s*half|to\s*win\s*either\s*half/.test(text)) {
        if (!validGoals(scores.htHome) || !validGoals(scores.htAway)) return ungradable('half-time score unavailable');
        const side = sideOf(text.replace(/win\s*(?:either|any)\s*half|to\s*win\s*either\s*half/g, ' '), homeName, awayName);
        if (side !== 'home' && side !== 'away') return ungradable('win either half side not recognised');
        const shHome = home - scores.htHome;
        const shAway = away - scores.htAway;
        const wonFirst = side === 'home' ? scores.htHome > scores.htAway : scores.htAway > scores.htHome;
        const wonSecond = side === 'home' ? shHome > shAway : shAway > shHome;
        return scored(`${side} won either half (1H ${scores.htHome}-${scores.htAway}, 2H ${shHome}-${shAway})`, (wonFirst || wonSecond) ? 'won' : 'lost');
    }
    if (/win\s*both\s*halves|to\s*win\s*both\s*halves/.test(text)) {
        if (!validGoals(scores.htHome) || !validGoals(scores.htAway)) return ungradable('half-time score unavailable');
        const side = sideOf(text.replace(/win\s*both\s*halves|to\s*win\s*both\s*halves/g, ' '), homeName, awayName);
        if (side !== 'home' && side !== 'away') return ungradable('win both halves side not recognised');
        const shHome = home - scores.htHome;
        const shAway = away - scores.htAway;
        const wonFirst = side === 'home' ? scores.htHome > scores.htAway : scores.htAway > scores.htHome;
        const wonSecond = side === 'home' ? shHome > shAway : shAway > shHome;
        return scored(`${side} won both halves (1H ${scores.htHome}-${scores.htAway}, 2H ${shHome}-${shAway})`, (wonFirst && wonSecond) ? 'won' : 'lost');
    }
    if (/both\s*halves\s*goals|score\s*in\s*both\s*halves|to\s*score\s*in\s*both\s*halves/.test(text)) {
        if (!validGoals(scores.htHome) || !validGoals(scores.htAway)) return ungradable('half-time score unavailable');
        const side = sideOf(text.replace(/both\s*halves\s*goals|(?:to\s*)?score\s*in\s*both\s*halves/g, ' '), homeName, awayName);
        if (side !== 'home' && side !== 'away') return ungradable('both halves goals side not recognised');
        const first = side === 'home' ? scores.htHome : scores.htAway;
        const second = side === 'home' ? (home - scores.htHome) : (away - scores.htAway);
        return scored(`${side} scored in both halves (1H ${first}, 2H ${second})`, (first >= 1 && second >= 1) ? 'won' : 'lost');
    }
    if (/highest\s*scoring\s*half/.test(text)) {
        if (!validGoals(scores.htHome) || !validGoals(scores.htAway)) return ungradable('half-time score unavailable');
        const firstTotal = scores.htHome + scores.htAway;
        const secondTotal = (home - scores.htHome) + (away - scores.htAway);
        const actual = firstTotal > secondTotal ? 'first' : secondTotal > firstTotal ? 'second' : 'equal';
        const wanted = /\bequal\b|\btie\b|\bdraw\b/.test(text) ? 'equal' : /\bsecond\b|\b2nd\b|\b2\b/.test(text) ? 'second' : 'first';
        return scored(`highest scoring half ${wanted} (1H ${firstTotal}, 2H ${secondTotal})`, wanted === actual ? 'won' : 'lost');
    }

    // --- Exact total goals. ---
    const exactTotal = text.match(/^(?:exact\s*total\s*goals|total\s*goals\s*exact|exact\s*goals)\s*[:\-]?\s*(\d+)$/);
    if (exactTotal) {
        const n = Number(exactTotal[1]);
        return scored(`exact total goals ${n} vs ${total}`, n === total ? 'won' : 'lost');
    }

    // --- Odd / Even goals (explicit). ---
    if (/^(?:odd\s*even\s*goals|total\s*goals\s*odd\s*even)\s+(odd|even)$/.test(text) || /^(?:odd|even)\s+goals?$/.test(text)) {
        const m = text.match(/\b(odd|even)\b\s*$/);
        const wantOdd = m ? m[1] === 'odd' : /\bodd\b/.test(text);
        const odd = total % 2 === 1;
        return scored(`${wantOdd ? 'odd' : 'even'} goals, total ${total}`, wantOdd === odd ? 'won' : 'lost');
    }

    // --- Statistics: corners and cards (only with stored stats). ---
    if (/\bcorners?\b|\bcards?\b|cartons|tarjetas/.test(text)) {
        const corners = /\bcorners?\b/.test(text);
        const pair = corners
            ? scores.stats?.corners ?? null
            : scores.stats?.cards ?? scores.stats?.yellowCards ?? null;
        if (!pair) return ungradable(`${corners ? 'corner' : 'card'} statistics unavailable`);
        const dir = directionLine(text);
        if (!dir) return ungradable(`${corners ? 'corners' : 'cards'} line not recognised`);
        const statTotal = pair.home + pair.away;
        return scored(
            `${corners ? 'corners' : 'cards'} ${dir.wantOver ? 'over' : 'under'} ${dir.line}: ${statTotal}`,
            applyLineOutcome(dir.line, statTotal, dir.wantOver),
        );
    }

    // --- Team total goals. ---
    const teamTotal = parseTeamTotal(text, homeName, awayName);
    if (teamTotal) {
        const goals = teamTotal.side === 'home' ? home : away;
        return scored(
            `${teamTotal.side} team total ${teamTotal.wantOver ? 'over' : 'under'} ${teamTotal.line}: ${goals}`,
            applyLineOutcome(teamTotal.line, goals, teamTotal.wantOver),
        );
    }

    // --- Correct score (explicit score only). ---
    if (/^(?:correct\s*score|exact\s*score|score\s*exact|resultado\s*exacto|score)\b/.test(text)) {
        const cs = parseCorrectScore(text);
        if (!cs) return ungradable('correct score needs an explicit score');
        const correct = cs.home === home && cs.away === away;
        return scored(`correct score ${cs.home}-${cs.away} vs ${home}-${away}`, correct ? 'won' : 'lost');
    }

    // --- Draw no bet: void on a draw. ---
    const dnbMatch = ct.match(/^(?:dnb|drawnobet)(1|2|home|away)?$/)
        ?? ct.match(/^(.+?)(?:drawnobet|dnb)$/);
    let dnbSide: Side | null = null;
    if (dnbMatch) {
        const sideText = dnbMatch[1] ?? '';
        dnbSide = sideText ? codeToSide(sideText) ?? sideOf(sideText, homeName, awayName) : 'home';
    } else if (/draw\s*no\s*bet|rembourse\s*si\s*match\s*nul|empate\s*no\s*valido/.test(text)) {
        dnbSide = sideOf(
            text.replace(/draw\s*no\s*bet|rembourse\s*si\s*match\s*nul|empate\s*no\s*valido/g, ' '),
            homeName,
            awayName,
        ) ?? 'home';
    }
    if (dnbSide !== null && dnbSide !== 'draw') {
        if (result === 'draw') return scored('draw no bet void on a draw', 'void');
        return scored(`draw no bet ${dnbSide} vs ${result}`, sideResult(dnbSide, result));
    }

    // --- Double chance (before plain 1X2 codes). ---
    let dc = ct.match(/^(?:doublechance)?(1x|x1|x2|2x|12)$/);
    if (!dc) {
        const words = text.replace(/\bdouble\s*chance\b/g, ' ').replace(/\s+/g, ' ').trim();
        if (/home or draw|draw or home|domicile ou nul|nul ou domicile|local o empate|empate o local/.test(words)) dc = ['1x'];
        else if (/away or draw|draw or away|exterieur ou nul|nul ou exterieur|visitante o empate|empate o visitante/.test(words)) dc = ['x2'];
        else if (/home or away|away or home|domicile ou exterieur|exterieur ou domicile|local o visitante|visitante o local/.test(words)) dc = ['12'];
    }
    if (dc) {
        const code = dc[1] ?? dc[0];
        const allowed: Result[] = code === '1x' || code === 'x1'
            ? ['home', 'draw']
            : code === 'x2' || code === '2x'
                ? ['away', 'draw']
                : ['home', 'away'];
        return scored(`double chance ${code} vs ${result}`, allowed.includes(result) ? 'won' : 'lost');
    }

    // --- Both teams to score. ---
    if (/both\s*teams\s*(?:to\s*)?score|btts|les\s*deux\s*equipes\s*marquent|ambos\s*equipos\s*marcan/.test(text)
        || ct.startsWith('btts') || ct === 'gg' || ct === 'ng') {
        const wantNo = /\bno\b|ne\s*marquent\s*pas|no\s*marcan/.test(text) || ct === 'ng' || ct.endsWith('no');
        const both = home > 0 && away > 0;
        return scored(`BTTS ${wantNo ? 'no' : 'yes'} at ${home}-${away}`, both === !wantNo ? 'won' : 'lost');
    }

    // --- Win to nil. ---
    if (/win\s*to\s*nil|gagne\s*sans\s*encaisser|gana\s*sin\s*encajar/.test(text)) {
        const side = sideOf(
            text.replace(/win\s*to\s*nil|gagne\s*sans\s*encaisser|gana\s*sin\s*encajar/g, ' '),
            homeName,
            awayName,
        ) ?? 'home';
        const goalsFor = side === 'home' ? home : away;
        const goalsAgainst = side === 'home' ? away : home;
        return scored(
            `${side} win to nil at ${home}-${away}`,
            goalsFor > goalsAgainst && goalsAgainst === 0 ? 'won' : 'lost',
        );
    }

    // --- Clean sheet. ---
    if (/clean\s*sheet|porte\s*inviolee?|porteria\s*a\s*cero/.test(text)) {
        const side = sideOf(
            text.replace(/clean\s*sheet|porte\s*inviolee?|porteria\s*a\s*cero/g, ' '),
            homeName,
            awayName,
        ) ?? 'home';
        const conceded = side === 'home' ? away : home;
        return scored(`${side} clean sheet, conceded ${conceded}`, conceded === 0 ? 'won' : 'lost');
    }

    // --- Asian handicap (integer, half and quarter lines). ---
    const ahText = text.replace(/^(?:asian\s*handicap|ah|handicap|h[aá]ndicap\s*asi[aá]tico)\b/, ' ').trim();
    if (/asian\s*handicap|\bah\b|handicap|h[aá]ndicap/.test(text)) {
        const numberMatch = ahText.match(/([+-]?\d+(?:[.,]\d+)?)/);
        const line = numberMatch ? parseLine(numberMatch[1]) : 0;
        if (line === null) return ungradable('invalid handicap line');
        const rest = numberMatch ? ahText.replace(numberMatch[0], ' ').trim() : ahText;
        const side = sideOf(rest, homeName, awayName);
        if (side !== 'home' && side !== 'away') return ungradable('handicap side not recognised');
        return scored(
            `handicap ${side} ${line > 0 ? '+' : ''}${line} at ${home}-${away}`,
            applyHandicap(line, side, home, away),
        );
    }

    // --- Over / Under (with quarter-line splitting). ---
    const dir = directionLine(text);
    if (dir && /over|under|plus\s+de|moins\s+de|mas\s+de|m[aá]s\s+de|menos\s+de|\b[ou]\d/.test(text)) {
        return scored(
            `${dir.wantOver ? 'over' : 'under'} ${dir.line}: ${total} goals`,
            applyLineOutcome(dir.line, total, dir.wantOver),
        );
    }

    // --- Total goals exact / range / odd / even. ---
    const totalExact = text.match(/^(?:total\s+goals|goals)\s*(?:exactly|=)?\s*(\d+)$/);
    if (totalExact) {
        return scored(`total goals ${totalExact[1]} vs ${total}`, Number(totalExact[1]) === total ? 'won' : 'lost');
    }
    const totalRange = text.match(/^(?:total\s+goals|goals)\s*(\d+)\s*(?:or|-)\s*(\d+)$/);
    if (totalRange) {
        const low = Number(totalRange[1]);
        const high = Number(totalRange[2]);
        return scored(`total goals ${low}-${high} vs ${total}`, total >= low && total <= high ? 'won' : 'lost');
    }
    const parity = text.match(/^(?:total\s+goals\s*)?(odd|even|impair|pair|impar|par)(?:\s+goals)?$/);
    if (parity) {
        const odd = total % 2 === 1;
        const wantOdd = parity[1] === 'odd' || parity[1] === 'impair' || parity[1] === 'impar';
        return scored(`${wantOdd ? 'odd' : 'even'} goals, total ${total}`, wantOdd === odd ? 'won' : 'lost');
    }

    // --- 1X2: codes, phrases and team names. ---
    const bare = text
        .replace(/\b(?:to\s+win|wins?|winner|bet|victoire|gana|gagne)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const code = ct === '1x2' ? null : codeToSide(bare);
    if (code) return scored(`${code} vs ${result}`, sideResult(code, result));
    const teamSide = sideOf(bare, homeName, awayName);
    if (teamSide) return scored(`${teamSide} vs ${result}`, sideResult(teamSide, result));

    return ungradable('market not recognised from the score');
}

/**
 * Grade a pick. Returns null only when the engine cannot decide from the
 * available scores; callers should then ask the AI fallback or an admin.
 */
export function gradePickDetailed(pick: PickInput, scores: MatchScores): GradeDetail {
    const raw = pickText(pick);
    const parsed = parsePick(raw);
    const detail = gradeCore(parsed.text, parsed.period, scores, pick.homeName ?? '', pick.awayName ?? '');
    return { ...detail, market: raw || '(no market)' };
}

/** Convenience wrapper used by the settlement pipeline and tests. */
export function gradeMarket(
    market: string,
    scores: MatchScores,
    homeName = '',
    awayName = '',
): SettlementOutcome | null {
    return gradePickDetailed({ text: market, homeName, awayName }, scores).outcome;
}
