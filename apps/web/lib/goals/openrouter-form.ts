/**
 * OpenRouter grounded fallback for Goals Predictor.
 *
 * Mirrors gemini-form.ts but uses OpenRouter chat completions. Intended for
 * missing/incomplete cached team form. Returns normalized TeamRecentMatch[]
 * plus an explanation; deterministic model remains the source of picks.
 */

import { DEFAULT_OPENROUTER_MODEL, OPENROUTER_TIMEOUT_MS, REQUESTED_RECENT_MATCHES } from './constants';
import type { GoalAiExplanation, GoalPick, GoalRisk, GoalsModelOutput, TeamRecentMatch } from './types';
import type { GeminiGoalContextInput, GeminiGoalContextResult, GeminiTeamFormRequest } from './gemini-form';

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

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
    return d <= ref + 36 * 60 * 60 * 1000;
}

function hash(value: string): number {
    let h = 0;
    for (let i = 0; i < value.length; i++) h = (h * 31 + value.charCodeAt(i)) | 0;
    return h;
}

export function normalizeOpenRouterMatches(
    rows: unknown,
    input: GeminiTeamFormRequest,
): { matches: TeamRecentMatch[]; complete: boolean } {
    if (!Array.isArray(rows)) return { matches: [], complete: false };
    const out: TeamRecentMatch[] = [];
    const seen = new Set<string>();
    for (const row of rows as Array<Record<string, unknown>>) {
        if (!row || typeof row !== 'object') continue;
        const gf = asNumber(row.goalsFor);
        const ga = asNumber(row.goalsAgainst);
        if (gf === null || ga === null) continue;
        if (gf < 0 || gf > 20 || ga < 0 || ga > 20) continue;
        const dateIso = parseDate(asString(row.date));
        if (!dateIso || !withinReference(dateIso, input.referenceDate)) continue;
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

function extractJsonObject(text: string): unknown {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('OpenRouter returned an empty response');
    try { return JSON.parse(trimmed); } catch { /* fallthrough */ }
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) {
        try { return JSON.parse(fenced[1].trim()); } catch { /* fallthrough */ }
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
    throw new Error('OpenRouter returned invalid JSON');
}

function buildPrompt(input: GeminiGoalContextInput): string {
    const homeNeed = input.needHomeForm ? 'REQUIRED' : 'NOT NEEDED (cached)';
    const awayNeed = input.needAwayForm ? 'REQUIRED' : 'NOT NEEDED (cached)';
    return [
        'You are a football data assistant. Use web search to find real recent match results.',
        'Return ONLY JSON. No markdown.',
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

function normalizeExplanation(value: unknown, input: GeminiGoalContextInput, modelName: string): GoalAiExplanation {
    const base: GoalAiExplanation = { used: true, fallback: false, reasoning: [], risk: 'medium', model: modelName };
    if (!value || typeof value !== 'object') {
        return {
            ...base, used: false, fallback: true,
            error: 'OpenRouter explanation missing; deterministic picks used.',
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
    const reasoning = Array.isArray(obj.reasoning) ? obj.reasoning.map((r) => asString(r)).filter(Boolean).slice(0, 4) : [];
    while (reasoning.length < 3) {
        reasoning.push(reasoning.length === 0
            ? `Primary pick: correct score ${bestCorrectScore} based on recent venue form.`
            : reasoning.length === 1
                ? `Secondary market: ${bestOverUnder ? `${bestOverUnder.selection} ${bestOverUnder.line}` : input.overUnderPick.pick}.`
                : 'Recent form was supplemented with OpenRouter web search and cached for 24 hours.');
    }
    const riskRaw = asString(obj.risk).toLowerCase();
    const risk: GoalRisk = riskRaw === 'low' || riskRaw === 'high' || riskRaw === 'medium' ? riskRaw : 'medium';
    return { used: true, fallback: false, bestCorrectScore, ...(bestOverUnder ? { bestOverUnder } : {}), reasoning, risk, model: modelName };
}

function resolveModel(model: string): string {
    const trimmed = model.trim() || DEFAULT_OPENROUTER_MODEL;
    // Enable OpenRouter web search when caller uses a plain model name.
    if (trimmed.includes(':online') || trimmed.includes('/')) {
        // If it already has :online keep it; if it's a free model without :online, append.
        if (trimmed.endsWith(':online')) return trimmed;
        if (trimmed.endsWith(':free')) return `${trimmed}:online`;
        return trimmed;
    }
    return trimmed;
}

export async function fetchOpenRouterGoalContext(
    input: GeminiGoalContextInput,
    deps: { apiKey?: string; model?: string; fetchFn?: typeof fetch } = {},
): Promise<GeminiGoalContextResult> {
    const apiKey = (deps.apiKey ?? process.env.OPENROUTER_API_KEY ?? '').trim();
    const configuredModel = (deps.model ?? process.env.OPENROUTER_MODEL ?? DEFAULT_OPENROUTER_MODEL).trim() || DEFAULT_OPENROUTER_MODEL;
    const model = resolveModel(configuredModel);
    if (!apiKey) return { ok: false, error: 'Missing OPENROUTER_API_KEY for web-search fallback.' };
    if (!input.needHomeForm && !input.needAwayForm) return { ok: true, model, homeMatches: undefined, awayMatches: undefined };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OPENROUTER_TIMEOUT_MS);
    try {
        const body: Record<string, unknown> = {
            model,
            messages: [
                { role: 'system', content: 'You are a football data assistant. Use web search when available. Return strict JSON only.' },
                { role: 'user', content: buildPrompt(input) },
            ],
            temperature: 0.2,
            response_format: { type: 'json_object' },
        };
        // Support web plugin for models/providers that use it.
        body.plugins = [{ id: 'web' }];

        const res = await (deps.fetchFn ?? fetch)(OPENROUTER_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`,
                'HTTP-Referer': 'https://trophy-games.local/goals-predictor',
                'X-Title': 'Trophy Games Goals Predictor',
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const raw = await res.text();
        if (!res.ok) {
            return { ok: false, error: `OpenRouter request failed (${res.status})`, model, rawText: raw.slice(0, 500) };
        }
        let payload: unknown;
        try { payload = JSON.parse(raw); } catch { return { ok: false, error: 'OpenRouter returned non-JSON response', model }; }
        const message = (payload as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
        const text = typeof message === 'string' ? message : Array.isArray(message) ? (message as Array<{ text?: string }>).map((p) => p?.text ?? '').join('\n') : '';
        const parsed = extractJsonObject(text) as Record<string, unknown>;

        const homeMatches = input.needHomeForm ? normalizeOpenRouterMatches(parsed.homeMatches, input.home).matches : undefined;
        const awayMatches = input.needAwayForm ? normalizeOpenRouterMatches(parsed.awayMatches, input.away).matches : undefined;
        const explanation = normalizeExplanation(parsed.explanation, input, model);
        return { ok: true, homeMatches, awayMatches, explanation, model };
    } catch (error) {
        const message = error instanceof Error ? error.message : 'OpenRouter fallback failed';
        return { ok: false, error: message.includes('aborted') ? `OpenRouter request timed out after ${OPENROUTER_TIMEOUT_MS}ms` : message, model };
    } finally {
        clearTimeout(timeout);
    }
}
