/**
 * Gemini grounded fallback for Goals Predictor.
 *
 * Used only when cached team form is missing/incomplete. Calls Gemini with
 * Google Search grounding to fetch recent venue-specific form and (optionally)
 * produce a match explanation. Results are normalized into TeamRecentMatch[]
 * so the existing deterministic model remains the source of picks.
 */

import { DEFAULT_GEMINI_MODEL, GEMINI_TIMEOUT_MS, REQUESTED_RECENT_MATCHES } from './constants';
import type { GoalAiExplanation, GoalPick, GoalRisk, GoalsModelOutput, TeamRecentMatch } from './types';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export interface GeminiTeamFormRequest {
    teamId: number;
    teamName: string;
    venue: 'home' | 'away';
    league: string;
    leagueId?: number | null;
    opponentName: string;
    referenceDate: string; // ISO or YYYY-MM-DD
    scope: string;
}

export interface GeminiGoalContextInput {
    home: GeminiTeamFormRequest;
    away: GeminiTeamFormRequest;
    /** Which sides need fresh web form. Cached sides are omitted. */
    needHomeForm: boolean;
    needAwayForm: boolean;
    /** Deterministic model output for explanation grounding. */
    model: GoalsModelOutput;
    /** Pre-picked deterministic candidates (explanation must pick from these). */
    correctScorePick: GoalPick;
    overUnderPick: GoalPick;
}

export interface GeminiGoalContextResult {
    ok: boolean;
    homeMatches?: TeamRecentMatch[];
    awayMatches?: TeamRecentMatch[];
    explanation?: GoalAiExplanation;
    error?: string;
    model?: string;
    rawText?: string;
}

interface GeminiMatchRow {
    date?: unknown;
    competition?: unknown;
    league?: unknown;
    opponent?: unknown;
    homeTeam?: unknown;
    awayTeam?: unknown;
    goalsFor?: unknown;
    goalsAgainst?: unknown;
    score?: unknown;
    result?: unknown;
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function asNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }
    return null;
}

function parseDate(value: string): string | null {
    const v = value.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${v}T00:00:00.000Z`;
    const parsed = new Date(v);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString();
}

function normalizeResult(value: unknown, gf: number, ga: number): 'W' | 'D' | 'L' {
    const s = asString(value).toUpperCase();
    if (s === 'W' || s === 'WIN') return 'W';
    if (s === 'D' || s === 'DRAW') return 'D';
    if (s === 'L' || s === 'LOSS' || s === 'LOSE') return 'L';
    if (gf > ga) return 'W';
    if (gf < ga) return 'L';
    return 'D';
}

function parseScore(value: unknown, gf: number, ga: number): string {
    const s = asString(value);
    const m = s.match(/(\d+)\s*[-:]\s*(\d+)/);
    if (m) return `${Number(m[1])}-${Number(m[2])}`;
    return `${gf}-${ga}`;
}

function withinReference(dateIso: string, referenceDate: string): boolean {
    const d = Date.parse(dateIso);
    const ref = Date.parse(referenceDate);
    if (!Number.isFinite(d)) return false;
    if (!Number.isFinite(ref)) return true;
    // allow same day; exclude future fixtures after reference
    return d <= ref + 36 * 60 * 60 * 1000;
}

export function normalizeGeminiMatches(
    rows: unknown,
    input: GeminiTeamFormRequest,
): { matches: TeamRecentMatch[]; complete: boolean } {
    if (!Array.isArray(rows)) return { matches: [], complete: false };
    const out: TeamRecentMatch[] = [];
    const seen = new Set<string>();
    for (const row of rows as GeminiMatchRow[]) {
        if (!row || typeof row !== 'object') continue;
        const gf = asNumber(row.goalsFor);
        const ga = asNumber(row.goalsAgainst);
        if (gf === null || ga === null) continue;
        if (gf < 0 || gf > 20 || ga < 0 || ga > 20) continue;
        const dateIso = parseDate(asString(row.date));
        if (!dateIso) continue;
        if (!withinReference(dateIso, input.referenceDate)) continue;
        const opponent = asString(row.opponent) || (input.venue === 'home' ? asString(row.awayTeam) : asString(row.homeTeam)) || 'Unknown opponent';
        const competition = asString(row.competition) || asString(row.league) || input.league;
        const result = normalizeResult(row.result, gf, ga);
        const score = parseScore(row.score, gf, ga);
        const key = `${dateIso}|${opponent.toLowerCase()}|${score}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
            fixtureId: -(Math.abs(hash(`${input.teamId}|${input.venue}|${key}`)) || out.length + 1),
            date: dateIso,
            leagueId: input.leagueId ?? 0,
            league: competition,
            opponentId: null,
            opponent,
            venue: input.venue,
            goalsFor: Math.trunc(gf),
            goalsAgainst: Math.trunc(ga),
            result,
            score,
            estimated: false,
        });
    }
    out.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const matches = out.slice(-REQUESTED_RECENT_MATCHES);
    return { matches, complete: matches.length >= REQUESTED_RECENT_MATCHES };
}

function hash(value: string): number {
    let h = 0;
    for (let i = 0; i < value.length; i++) {
        h = (h * 31 + value.charCodeAt(i)) | 0;
    }
    return h;
}

function extractText(payload: unknown): string {
    if (!payload || typeof payload !== 'object') return '';
    const candidates = (payload as { candidates?: unknown }).candidates;
    if (!Array.isArray(candidates)) return '';
    for (const candidate of candidates) {
        const content = (candidate as { content?: { parts?: unknown[] } })?.content;
        const parts = content?.parts;
        if (!Array.isArray(parts)) continue;
        const texts: string[] = [];
        for (const part of parts) {
            const text = (part as { text?: unknown })?.text;
            if (typeof text === 'string' && text.trim()) texts.push(text);
        }
        if (texts.length > 0) return texts.join('\n');
    }
    return '';
}

function extractJsonObject(text: string): unknown {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Gemini returned an empty response');
    try {
        return JSON.parse(trimmed);
    } catch {
        // fall through
    }
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
        try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ }
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
        return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Gemini returned invalid JSON');
}

function buildPrompt(input: GeminiGoalContextInput): string {
    const homeNeed = input.needHomeForm ? 'REQUIRED' : 'NOT NEEDED (cached)';
    const awayNeed = input.needAwayForm ? 'REQUIRED' : 'NOT NEEDED (cached)';
    return [
        'You are a football data assistant. Use Google Search grounding to find real recent match results.',
        `Return ONLY JSON. No markdown.`,
        `Match context: ${input.home.teamName} (home) vs ${input.away.teamName} (away), league: ${input.home.league}, reference date: ${input.home.referenceDate}.`,
        `Home team form needed: ${homeNeed}. Away team form needed: ${awayNeed}.`,
        `For each needed team, provide the last ${REQUESTED_RECENT_MATCHES} FINISHED matches at the specified venue only (home team = home matches only, away team = away matches only), oldest to newest. Use real scores and real dates. If exact data is sparse, include the best verified matches you find and set notes.`,
        'Also provide a short explanation selecting ONLY from the provided deterministic candidates.',
        'Deterministic model (source of truth for picks):',
        JSON.stringify({
            lambdaHome: input.model.lambdaHome,
            lambdaAway: input.model.lambdaAway,
            topScores: input.model.topScores.map((s) => ({ score: s.score, probability: s.probability })),
            overUnder: input.model.overUnder,
            correctScorePick: input.correctScorePick,
            overUnderPick: input.overUnderPick,
        }),
        'JSON schema:',
        JSON.stringify({
            homeMatches: input.needHomeForm ? [{ date: 'YYYY-MM-DD', competition: 'League', opponent: 'Opponent', goalsFor: 1, goalsAgainst: 0, score: '1-0', result: 'W' }] : [],
            awayMatches: input.needAwayForm ? [{ date: 'YYYY-MM-DD', competition: 'League', opponent: 'Opponent', goalsFor: 0, goalsAgainst: 1, score: '0-1', result: 'L' }] : [],
            explanation: {
                bestCorrectScore: input.correctScorePick.selection,
                bestOverUnder: { line: input.overUnderPick.line, selection: input.overUnderPick.selection },
                reasoning: ['reason 1', 'reason 2', 'reason 3'],
                risk: 'low|medium|high',
            },
            notes: ['optional'],
        }),
        'Rules: bestCorrectScore must be one of topScores.score. bestOverUnder must use one of the provided lines and selection over/under. Give exactly 3 reasoning strings. Make correct score the primary recommendation before over/under in reasoning.',
    ].join('\n');
}

export async function fetchGeminiGoalContext(
    input: GeminiGoalContextInput,
    deps: { apiKey?: string; model?: string; fetchFn?: typeof fetch; now?: () => number } = {},
): Promise<GeminiGoalContextResult> {
    const apiKey = (deps.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    const model = (deps.model ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL).trim() || DEFAULT_GEMINI_MODEL;
    if (!apiKey) return { ok: false, error: 'Missing GEMINI_API_KEY for web-search fallback.' };
    if (!input.needHomeForm && !input.needAwayForm) {
        return { ok: true, model, homeMatches: undefined, awayMatches: undefined };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
    try {
        const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const body = {
            contents: [{ role: 'user', parts: [{ text: buildPrompt(input) }] }],
            tools: [{ googleSearch: {} }],
            generationConfig: {
                temperature: 0.2,
                responseMimeType: 'application/json',
            },
        };
        const res = await (deps.fetchFn ?? fetch)(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const raw = await res.text();
        if (!res.ok) {
            return { ok: false, error: `Gemini request failed (${res.status})`, model, rawText: raw.slice(0, 500) };
        }
        let payload: unknown;
        try { payload = JSON.parse(raw); } catch { return { ok: false, error: 'Gemini returned non-JSON response', model }; }
        const text = extractText(payload);
        const parsed = extractJsonObject(text) as Record<string, unknown>;

        const homeMatches = input.needHomeForm
            ? normalizeGeminiMatches(parsed.homeMatches, input.home).matches
            : undefined;
        const awayMatches = input.needAwayForm
            ? normalizeGeminiMatches(parsed.awayMatches, input.away).matches
            : undefined;

        const explanation = normalizeExplanation(parsed.explanation, input);
        return { ok: true, homeMatches, awayMatches, explanation, model };
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Gemini fallback failed';
        return { ok: false, error: message.includes('aborted') ? `Gemini request timed out after ${GEMINI_TIMEOUT_MS}ms` : message, model };
    } finally {
        clearTimeout(timeout);
    }
}

function normalizeExplanation(value: unknown, input: GeminiGoalContextInput): GoalAiExplanation {
    const base: GoalAiExplanation = {
        used: true,
        fallback: false,
        reasoning: [],
        risk: 'medium',
        model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    };
    if (!value || typeof value !== 'object') {
        return {
            ...base,
            used: false,
            fallback: true,
            error: 'Gemini explanation missing; deterministic picks used.',
            bestCorrectScore: input.correctScorePick.selection,
            bestOverUnder: input.overUnderPick.line !== null && (input.overUnderPick.selection === 'over' || input.overUnderPick.selection === 'under')
                ? { line: input.overUnderPick.line, selection: input.overUnderPick.selection }
                : undefined,
        };
    }
    const obj = value as Record<string, unknown>;
    const allowedScores = new Set(input.model.topScores.map((s) => s.score));
    const score = asString(obj.bestCorrectScore);
    const bestCorrectScore = allowedScores.has(score) ? score : input.correctScorePick.selection;

    const ou = obj.bestOverUnder && typeof obj.bestOverUnder === 'object' ? obj.bestOverUnder as Record<string, unknown> : null;
    const line = ou ? asNumber(ou.line) : null;
    const sel = ou ? asString(ou.selection).toLowerCase() : '';
    const allowedLines = new Set(input.model.overUnder.map((e) => e.line));
    const bestOverUnder: { line: number; selection: 'over' | 'under' } | undefined =
        line !== null && allowedLines.has(line) && (sel === 'over' || sel === 'under')
            ? { line, selection: sel }
            : (input.overUnderPick.line !== null && (input.overUnderPick.selection === 'over' || input.overUnderPick.selection === 'under')
                ? { line: input.overUnderPick.line, selection: input.overUnderPick.selection }
                : undefined);

    const reasoning = Array.isArray(obj.reasoning)
        ? obj.reasoning.map((r) => asString(r)).filter(Boolean).slice(0, 4)
        : [];
    while (reasoning.length < 3) {
        reasoning.push(reasoning.length === 0
            ? `Correct score ${bestCorrectScore} is the primary model pick based on recent venue form.`
            : reasoning.length === 1
                ? `Over/Under ${bestOverUnder ? `${bestOverUnder.selection} ${bestOverUnder.line}` : input.overUnderPick.pick} is the secondary market from the same model.`
                : 'Recent form was supplemented with Gemini web-search grounding and cached for 24 hours.');
    }

    const riskRaw = asString(obj.risk).toLowerCase();
    const risk: GoalRisk = riskRaw === 'low' || riskRaw === 'high' || riskRaw === 'medium' ? riskRaw : 'medium';

    return {
        used: true,
        fallback: false,
        bestCorrectScore,
        ...(bestOverUnder ? { bestOverUnder } : {}),
        reasoning,
        risk,
        model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    };
}
