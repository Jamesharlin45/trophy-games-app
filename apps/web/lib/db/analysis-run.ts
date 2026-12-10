// Reworked "Run Analysis": analyse stored Supabase matches for the selected
// date (daily) or week (weekly) with DeepSeek web search.
//
// - Football data is read only through the API-Football hub: the analyst gets
//   one evidence-only external-prediction line and cached bookmaker odds.
//   Neither ever becomes our pick by itself (odds fallback is explicit).
// - Tier split constants are at the top of this file.
// - Input: only matches with tier 'unassigned', no result and a Scheduled
//   status; matches that have already started are never picked.
// - The run endpoint processes at most CHUNK_SIZE matches per request and
//   saves each proposal as it completes; the admin page calls it repeatedly
//   and shows progress ("Analysing X/Y").
// - While the run is in progress every proposal is stored in
//   analysis_results.proposals — never in matches.ai_prediction.
// - Only the Approve step (api/analysis/approve) writes ai_prediction, tier
//   and reasoning to matches, and only on untagged, unresulted matches.
// - Tiers are assigned deterministically by rankPicksInCode: confidence desc,
//   ties lower risk then higher odds; Free = top FREE_COUNT, VIP = next
//   VIP_COUNT, Paid = next PAID_COUNT; picks below MIN_TIP_CONFIDENCE get no
//   tier. No separate ranking call is made.

import type { SupabaseClient } from '@supabase/supabase-js';
import { nowIso } from '@/lib/db/dates';
import { TRENDING_LEAGUES, TRENDING_LEAGUE_IDS } from '@trophy-games/shared';
import {
    getAnalysisResultById,
    mapAnalysisResult,
    type AnalysisResult,
    type AnalysisResultRow,
    type PickSource,
    type Recommendation,
    type StoredCandidatePick,
    type StoredProposal,
} from './analysis';
import type { MatchRow } from './types';
import {
    formatPickLabel,
    marketMenuText,
    parseStructuredPick,
    pickKeyOf,
    pickMarketKeyOf,
    selectDiverse,
    type PickMarket,
    type ValidatedPick,
} from '../pick-market';
import {
    bestOddsFallbackPick,
    budgetAllowsRequest,
    extract1x2Odds,
    getFixtureBookmakers,
    getFixtureOddsFetchedAt,
    getPreferredBookmakerId,
    resolveOddsForPick,
    type FallbackOddsPick,
    type OddsBookmaker,
} from '../api-football-odds';
import {
    externalEvidenceLine,
    externalPredictionSummary,
    fetchFixturePrediction,
    type ApiFixturePrediction,
} from '../api-football-predictions';
import { storeMatchEnrichment, type StoredEnrichmentOdds } from './match-enrichment';

// --- Tier quota constants (top of this file) ---
// Every completed run publishes EXACTLY these counts whenever enough matches
// exist. Thresholds below are preferences that add a fit bonus, not gates.
function envQuota(name: string, fallback: number): number {
    const raw = process.env[name]?.trim();
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

export const FREE_QUOTA = envQuota('ANALYSIS_QUOTA_FREE', 3);
export const VIP_QUOTA = envQuota('ANALYSIS_QUOTA_VIP', 3);
export const PAID_QUOTA = envQuota('ANALYSIS_QUOTA_PAID', 4);
export const TOTAL_QUOTA = FREE_QUOTA + VIP_QUOTA + PAID_QUOTA;

// Backwards-compatible names used by older call sites/tests.
export const FREE_COUNT = FREE_QUOTA;
export const VIP_COUNT = VIP_QUOTA;
export const PAID_COUNT = PAID_QUOTA;
export const MIN_TIP_CONFIDENCE = 55;

/** Target counts for the three tiers, in display order. */
export interface TierQuotas {
    free: number;
    vip: number;
    paid: number;
}

export function exactTierQuotas(): TierQuotas {
    return { free: FREE_QUOTA, vip: VIP_QUOTA, paid: PAID_QUOTA };
}

// Tier policy (stronger-picks): used to accept/reject a candidate for a tier.
export const FREE_TIER_POLICY = {
  minProbability: 75,
  minOdds: 1.30,
  maxOdds: 1.90,
  allowedMarkets: ['double_chance', 'draw_no_bet', 'total_goals', 'btts', 'team_total'] as const,
  // total_goals 1.5 line only (safest) for free tier
  totalGoalsLines: [1.5],
} as const;
export const VIP_TIER_POLICY = {
  minProbability: 62,
  minOdds: 1.70,
  maxOdds: 2.80,
  disallowedMarkets: ['correct_score', 'ht_ft'] as const,
} as const;
export const PAID_TIER_POLICY = {
  minEdge: 8, // probability - (100/odds) >= 8 points
  minOdds: 2.50,
  // paid allows all markets including correct_score, ht_ft, win_either_half, win_both_halves, exact_total_goals, highest_scoring_half
} as const;
export const DIVERSITY_MAX_SHARE = 0.4;
export const MAX_CANDIDATES_PER_MATCH = 5;

// Max matches analysed per run — the page's default "Matches to analyse".
export const MAX_MATCHES = Math.max(TOTAL_QUOTA, 10);
// Hard cap for the user-supplied "Matches to analyse" page value.
export const MAX_MATCHES_LIMIT = Math.max(TOTAL_QUOTA, 30);

const CHUNK_SIZE = 3; // max matches analysed per run-endpoint request — one parallel wave under the 60s limit
const PARALLEL_WORKERS = 3; // 3 workers => each request is a wave of CHUNK_SIZE
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';
const DEEPSEEK_API_URL = 'https://api.deepseek.com/v1/chat/completions';

function getDeepSeekModel(): string {
    const configured = process.env.DEEPSEEK_MODEL?.trim();
    return configured && configured.length > 0 ? configured : DEFAULT_DEEPSEEK_MODEL;
}
const ANALYST_MAX_TOKENS = 3000;
const VERIFIER_MAX_TOKENS = 1500;
const CALL_TIMEOUT_MS = 45000;
const MAX_SOURCES_PER_PICK = 3;

export type Tier = 'free' | 'vip' | 'paid';
export interface TierSplit {
    free: string[];
    vip: string[];
    paid: string[];
}

/** Per-tier target vs actual counts for one completed run. */
export interface TierQuotaCount {
    target: number;
    actual: number;
    forced: number;
}

export interface TierQuotaReport {
    free: TierQuotaCount;
    vip: TierQuotaCount;
    paid: TierQuotaCount;
    total: TierQuotaCount;
    /** Tiers that could not reach their quota, with the concrete reason. */
    shortfalls: Array<{ tier: TierName; target: number; actual: number; reason: string }>;
    /** Matches analysed / matches available in the extended pool. */
    analysed: number;
    poolSize: number;
}

export interface CompleteRunPayload {
    ranked: TierSplit;
    analysed: number;
    quota: TierQuotaReport;
}

export interface CandidateBet {
    market: PickMarket;
    selection: string;
    line: number | null;
    probability: number; // 0-100
    reasoning: string[];
    pick: string;
}

/** One candidate that can be assigned to a tier. */
export interface CandidatePick {
    matchId: string;
    pick: string;
    confidence: number;
    risk: 'low' | 'medium' | 'high';
    suggestedBet: string;
    reasoning: string[];
    sources: string[];
    homeTeam: string;
    awayTeam: string;
    league: string;
    timestamp: string;
    oddsScore: number;
    /** Structured market fields; null on legacy stored proposals. */
    market: PickMarket | null;
    selection: string | null;
    line: number | null;
    /** Market plus the one-line reason the ranker kept this pick. */
    pickReason: string;
    /** New stronger-pick fields (additive). */
    probability?: number;
    edge?: number | null;
    valueScore?: number | null;
    pickOdds?: number | null;
    oddsBookmakers?: number | null;
    oddsFetchedAt?: string | null;
    /** API-Football's own prediction, kept as one evidence-only line. */
    externalPrediction?: string;
    /** 'ai' for analyst/verifier output, 'odds-fallback' for the odds pick. */
    source?: PickSource;
    /** Fit score for the tier profile this candidate represents. */
    fitScore?: number;
}

export interface PerMatchResult extends CandidatePick {
    forced?: boolean;
    forcedReason?: string;
    assignedTier?: TierName;
    /** Best candidate produced for each tier profile. */
    tierProfiles?: Partial<Record<TierName, CandidatePick>>;
    /** Other candidates for the match (second-best and beyond). */
    alternatives?: CandidatePick[];
}

export interface NoPickEntry {
    matchId: string;
    reason: string;
}

export interface RunChunkResult {
    state: 'running' | 'complete';
    total: number;
    analysed: number;
    errors: string[];
    /** Matches where both analyst attempts produced invalid output. */
    noPicks: NoPickEntry[];
    /** Candidates excluded because they had already started. */
    excludedStarted: number;
    /** Candidates skipped because they already had stored proposals (no rerun). */
    skipped: number;
    /** DeepSeek API calls made during this request. */
    deepseekCalls: number;
    complete?: CompleteRunPayload;
}

class DeepSeekApiError extends Error {
    constructor(
        public readonly status: number,
        message: string,
    ) {
        super(message);
        this.name = 'DeepSeekApiError';
    }
}

// --- DeepSeek chat completions (Chat Completions API, deepseek-flash) ---

interface DeepSeekMessage {
    content?: string | null;
    annotations?: Array<{ url_citation?: { url?: string } }>;
    server_tool_calls?: Array<{ calls?: Array<{ type?: string; sources?: Array<{ url?: string }> }> }>;
}

interface DeepSeekHttpResponse {
    choices?: Array<{ message?: DeepSeekMessage }>;
}

interface DeepSeekCallResult {
    content: string;
    sources: string[];
}

const SYSTEM_PROMPT_ANALYST = `You are an elite football betting analyst with 15+ years of experience.

Evaluate several markets for the match before choosing one pick:
- 1X2, double chance, draw no bet, goal totals at 1.5, 2.5 and 3.5, both teams to score, first-half goals, first-half result, team totals, win to nil and Asian handicap.
- Use form, head to head, injuries, suspensions, lineups, standings, scoring and conceding rates and the available odds (including detailedOdds when present).
- Choose the single market with the best supported probability and risk, not the favourite by default.
- Avoid 1X2 unless the evidence for a clear winner is strong. Prefer markets with enough odds value.
- Lower the confidence when information is missing. Do not invent data.

Allowed markets and selections (ONLY these are gradeable):
${marketMenuText()}

Return ONLY valid JSON with exactly these fields:
{
  "market": "total_goals",
  "selection": "over",
  "line": 2.5,
  "pick": "Over 2.5 Goals",
  "confidence": 78,
  "risk": "medium",
  "reasoning": ["...", "...", "..."],
  "sources": ["https://example.com/1"]
}
- line is a number for goal totals, team totals and Asian handicap, otherwise null.
- pick is a short human label such as "Over 2.5 Goals" or "Double Chance 1X".
- reasoning must contain 3 to 5 short analytical points.
- sources is an array of up to 3 URLs from the web search citations.
- If no market has enough support, return {"pick": "No pick", "confidence": 0, "risk": "high", "reasoning": ["..."], "sources": []} instead of guessing.`;

const SYSTEM_PROMPT_VERIFIER = `You are a senior betting verification analyst. Re-check the analyst's chosen market against the evidence.

You may keep the pick, adjust its confidence/risk, or replace it with a safer market when the evidence does not support the original choice. Only use a market and selection the grading engine can settle.

Allowed markets and selections (ONLY these):
${marketMenuText()}

Return ONLY valid JSON with the same structure as the analyst output:
{
  "market": "double_chance",
  "selection": "X2",
  "line": null,
  "pick": "Double Chance X2",
  "confidence": 72,
  "risk": "low",
  "reasoning": ["...", "...", "..."],
  "sources": ["https://example.com/1"]
}
- Lower confidence when evidence is weak and say so in the reasoning.
- reasoning must contain 3 to 5 short points.
- If nothing is safe, return {"pick": "No pick", "confidence": 0, "risk": "high", "reasoning": ["..."], "sources": []}.`;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function deepSeekErrorStatus(status: number): number {
    if (status === 401 || status === 402 || status === 408 || status === 429) return status;
    if (status >= 500) return status >= 504 ? 504 : 500;
    return 500;
}

function isRetryableStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500;
}

function isHttpUrl(url: string): boolean {
    return url.startsWith('http://') || url.startsWith('https://');
}

function collectSources(message: DeepSeekMessage): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (url: string | undefined): void => {
        const trimmed = url?.trim();
        if (trimmed && isHttpUrl(trimmed) && !seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    };
    for (const step of message.server_tool_calls ?? []) {
        for (const call of step.calls ?? []) {
            if (call.type !== 'deepseek_web_search') continue;
            for (const src of call.sources ?? []) push(src.url);
        }
    }
    for (const ann of message.annotations ?? []) push(ann.url_citation?.url);
    return out.slice(0, MAX_SOURCES_PER_PICK);
}

async function doCallDeepSeek(
    system: string,
    user: string,
    apiKey: string,
    opts: { search: boolean; maxTokens?: number },
): Promise<DeepSeekCallResult> {
    const body: Record<string, unknown> = {
        model: getDeepSeekModel(),
        messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
        ],
        thinking: { type: 'disabled' },
        max_tokens: opts.maxTokens ?? 4096,
        temperature: 0.3,
    };
    if (opts.search) {
        // Per the DeepSeek web tools docs (Chat Completions): declare the tool only.
        body.tools = [{ type: 'deepseek_web_search' }];
    }

    let res: Response;
    try {
        res = await fetch(DEEPSEEK_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
        });
    } catch {
        throw new DeepSeekApiError(504, 'DeepSeek request timed out');
    }

    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new DeepSeekApiError(
            deepSeekErrorStatus(res.status),
            `DeepSeek API error (${res.status}): ${text.slice(0, 200)}`,
        );
    }

    const data = (await res.json().catch(() => null)) as DeepSeekHttpResponse | null;
    const message = data?.choices?.[0]?.message;
    if (!message) {
        throw new DeepSeekApiError(500, 'DeepSeek returned an invalid response');
    }
    const content = message.content ?? '';
    return { content, sources: collectSources(message) };
}

async function callDeepSeek(
    system: string,
    user: string,
    apiKey: string,
    opts: { search: boolean; maxTokens?: number },
): Promise<DeepSeekCallResult> {
    let lastError: DeepSeekApiError | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            return await doCallDeepSeek(system, user, apiKey, opts);
        } catch (err) {
            if (!(err instanceof DeepSeekApiError) || !isRetryableStatus(err.status) || attempt === 2) throw err;
            lastError = err;
            await sleep(250 * (attempt + 1));
        }
    }
    throw lastError ?? new DeepSeekApiError(500, 'DeepSeek request failed');
}

// --- Robust JSON extraction from model output ---

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strip markdown code fences and take the first parseable JSON object. */
function extractJsonObject(text: string): Record<string, unknown> | null {
    const start = text.indexOf('{');
    if (start === -1) return null;
    for (let i = text.length - 1; i >= start; i--) {
        if (text[i] !== '}') continue;
        try {
            const parsed: unknown = JSON.parse(text.slice(start, i + 1));
            if (isRecord(parsed)) return parsed;
        } catch {
            // keep scanning backwards for a valid object
        }
    }
    return null;
}

function oddsScoreOf(row: MatchRow): number {
    const odds = row.odds;
    if (!odds) return 0;
    const values = [odds.home, odds.away, odds.draw]
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return values.length > 0 ? Math.max(...values) : 0;
}

// --- Prompts ---

function buildAnalystUserPrompt(row: MatchRow, oddsContext?: string, externalData?: string): string {
    const context = [
        `id: ${row.id}`,
        `league: ${row.league}`,
        `homeTeam: ${row.home_team}`,
        `awayTeam: ${row.away_team}`,
        `timestamp: ${row.kickoff}`,
        `status: ${row.status}`,
        `score: ${row.score}`,
        row.odds ? `odds1x2: ${JSON.stringify(row.odds)}` : null,
        oddsContext ? `bookmakerOdds: ${oddsContext}` : null,
        externalData ? externalData : null,
        row.details ? `details: ${JSON.stringify(row.details)}` : null,
    ].filter((v): v is string => v !== null);
    return `Analyze this football match. Evaluate several markets before choosing.\n${context.join('\n')}\n\nAllowed markets and selections (ONLY these): ${marketMenuText()}\n\nReturn ONLY valid JSON with this shape:\n{\n  "candidates": [\n    { "market": "total_goals", "selection": "over", "line": 2.5, "probability": 72, "reasoning": ["...","...","..."] }\n  ],\n  "best": { "market": "total_goals", "selection": "over", "line": 2.5, "probability": 72, "pick": "Over 2.5 Goals", "confidence": 72, "risk": "medium", "reasoning": ["...","...","..."], "sources": [] }\n}\nRules: up to 5 candidates. probability is 0-100. Prefer value (edge) when odds are given. If no market has enough support, return {"pick":"No pick","confidence":0,"risk":"high","reasoning":["..."],"sources":[]}.`;
}

function pickToJson(p: PerMatchResult): Record<string, unknown> {
    return {
        market: p.market,
        selection: p.selection,
        line: p.line,
        pick: p.pick,
        pickReason: p.pickReason,
        confidence: p.confidence,
        risk: p.risk,
        suggestedBet: p.suggestedBet,
        reasoning: p.reasoning,
        sources: p.sources,
    };
}

function buildVerifierUserPrompt(row: MatchRow, analystPick: PerMatchResult, externalData?: string): string {
    return `Verify the analyst's pick for the match.\nMatch: ${row.home_team} vs ${row.away_team} (id: ${row.id}, league: ${row.league}, timestamp: ${row.kickoff})${externalData ? `\n${externalData}` : ''}\nAnalyst output (JSON, including its market and sources): ${JSON.stringify(pickToJson(analystPick))}\n\nAllowed markets and selections (ONLY these): ${marketMenuText()}\n\nKeep, adjust or replace the market with a safer gradeable one. Return ONLY the JSON object with the same shape as the analyst output.`;
}

// --- Parsing model output ---

/** One model answer, after structured validation. An explicit "No pick" is
 * kept separate from invalid JSON so a deliberate abstention is not retried. */
type ParsedPickOutcome =
    | { status: 'valid'; pick: PerMatchResult }
    | { status: 'no_pick'; reason: string }
    | { status: 'invalid'; errors: string[] };

function rowAnchor(row: MatchRow): PerMatchResult {
    return {
        matchId: row.id,
        pick: '',
        confidence: 0,
        risk: 'medium',
        suggestedBet: '',
        reasoning: [],
        sources: [],
        homeTeam: row.home_team,
        awayTeam: row.away_team,
        league: row.league,
        timestamp: row.kickoff,
        oddsScore: oddsScoreOf(row),
        market: null,
        selection: null,
        line: null,
        pickReason: '',
    };
}

function pickFromValidated(validated: ValidatedPick, anchor: PerMatchResult): PerMatchResult {
    const label = formatPickLabel(validated.market, validated.selection, validated.line);
    return {
        ...anchor,
        pick: validated.pick || label,
        confidence: validated.confidence,
        risk: validated.risk,
        suggestedBet: label,
        reasoning: validated.reasoning,
        sources: validated.sources.length > 0 ? validated.sources : anchor.sources,
        market: validated.market,
        selection: validated.selection,
        line: validated.line,
        pickReason: `${label} — ${validated.reasoning[0] ?? 'supported by the analysed evidence'}`,
    };
}

export function parseAnalystPick(content: string | null | undefined, row: MatchRow): ParsedPickOutcome {
    if (typeof content !== 'string' || content.trim() === '') {
        return { status: 'invalid', errors: ['empty response'] };
    }
    const obj = extractJsonObject(content);
    if (!obj) return { status: 'invalid', errors: ['response did not contain a JSON object'] };

    // New format: { candidates: [...], best: {...} }
    const bestRaw = isRecord(obj.best) ? obj.best : obj;
    // accept probability as confidence
    if (isRecord(bestRaw) && typeof bestRaw.probability === 'number' && typeof bestRaw.confidence !== 'number') {
        (bestRaw as Record<string, unknown>).confidence = bestRaw.probability;
    }
    const parsed = parseStructuredPick(bestRaw);
    if (parsed.status !== 'valid') {
        // fallback: maybe old format at top-level
        if (bestRaw !== obj) {
            const fallback = parseStructuredPick(obj);
            if (fallback.status !== 'valid') return fallback;
            const pick = pickFromValidated(fallback.pick, rowAnchor(row));
            const prob = typeof obj.probability === 'number' ? obj.probability : pick.confidence;
            return { status: 'valid', pick: { ...pick, probability: prob } };
        }
        return parsed;
    }
    const pick = pickFromValidated(parsed.pick, rowAnchor(row));
    const prob = typeof (bestRaw as Record<string, unknown>).probability === 'number'
        ? (bestRaw as Record<string, unknown>).probability as number
        : pick.confidence;
    return { status: 'valid', pick: { ...pick, probability: Math.max(0, Math.min(100, prob)) } };
}

export function parseVerifierPick(
    content: string | null | undefined,
    analystPick: PerMatchResult,
): ParsedPickOutcome {
    if (typeof content !== 'string' || content.trim() === '') {
        return { status: 'invalid', errors: ['empty response'] };
    }
    const obj = extractJsonObject(content);
    if (!obj) return { status: 'invalid', errors: ['response did not contain a JSON object'] };
    const bestRaw = isRecord(obj.best) ? obj.best : obj;
    if (isRecord(bestRaw) && typeof bestRaw.probability === 'number' && typeof bestRaw.confidence !== 'number') {
        (bestRaw as Record<string, unknown>).confidence = bestRaw.probability;
    }
    const parsed = parseStructuredPick(bestRaw);
    if (parsed.status !== 'valid') {
        if (bestRaw !== obj) {
            const fallback = parseStructuredPick(obj);
            if (fallback.status !== 'valid') return fallback;
            const pick = pickFromValidated(fallback.pick, analystPick);
            const prob = typeof obj.probability === 'number' ? obj.probability : pick.confidence;
            return { status: 'valid', pick: { ...pick, probability: prob } };
        }
        return parsed;
    }
    const pick = pickFromValidated(parsed.pick, analystPick);
    const prob = typeof (bestRaw as Record<string, unknown>).probability === 'number'
        ? (bestRaw as Record<string, unknown>).probability as number
        : pick.confidence;
    return { status: 'valid', pick: { ...pick, probability: Math.max(0, Math.min(100, prob)) } };
}

/** Analyst output: the chosen best pick plus every valid candidate from the
 * new { candidates, best } response shape. */
export interface ParsedAnalystOutput {
    best: ParsedPickOutcome;
    candidates: PerMatchResult[];
}

function candidateKey(pick: Pick<PerMatchResult, 'market' | 'selection' | 'line'>): string {
    return `${pick.market ?? ''}:${pick.selection ?? ''}:${pick.line ?? ''}`;
}

/** Parse the analyst response into a best pick and a de-duplicated candidate
 * list. Invalid candidates are skipped; an explicit "No pick" is preserved. */
export function parseAnalystCandidates(
    content: string | null | undefined,
    row: MatchRow,
): ParsedAnalystOutput {
    const best = parseAnalystPick(content, row);
    const candidates: PerMatchResult[] = [];
    const seen = new Set<string>();
    const add = (pick: PerMatchResult): void => {
        const key = candidateKey(pick);
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ ...pick, source: pick.source ?? 'ai' });
    };
    if (best.status === 'valid') add(best.pick);

    if (typeof content === 'string' && content.trim() !== '') {
        const obj = extractJsonObject(content);
        if (obj && Array.isArray(obj.candidates)) {
            for (const raw of obj.candidates) {
                if (!isRecord(raw)) continue;
                const normalized: Record<string, unknown> = { ...raw };
                if (typeof normalized.probability === 'number' && typeof normalized.confidence !== 'number') {
                    normalized.confidence = normalized.probability;
                }
                const parsed = parseStructuredPick(normalized);
                if (parsed.status !== 'valid') continue;
                const pick = pickFromValidated(parsed.pick, rowAnchor(row));
                const probability = typeof normalized.probability === 'number'
                    ? normalized.probability
                    : pick.confidence;
                add({
                    ...pick,
                    probability: Math.max(0, Math.min(100, probability)),
                    source: 'ai',
                });
            }
        }
    }
    return { best, candidates };
}

// --- Match analysis with web search (per match: analyst + verifier) ---

export function computeEdge(probability: number, odds: number | null | undefined): number | null {
    if (odds === null || odds === undefined || !Number.isFinite(odds) || odds <= 1) return null;
    return Math.round((probability - (100 / odds)) * 100) / 100;
}

export function computeValueScore(probability: number, odds: number | null | undefined): number | null {
    if (odds === null || odds === undefined || !Number.isFinite(odds) || odds <= 1) return null;
    // EV per 1 unit stake: probability/100 * odds - 1
    return Math.round(((probability / 100) * odds - 1) * 10000) / 10000;
}

function toStoredCandidate(pick: CandidatePick): StoredCandidatePick {
    return {
        pick: pick.pick,
        confidence: pick.confidence,
        risk: pick.risk,
        suggestedBet: pick.suggestedBet,
        reasoning: pick.reasoning,
        sources: pick.sources.slice(0, MAX_SOURCES_PER_PICK),
        ...(pick.market ? { market: pick.market } : {}),
        ...(pick.selection ? { selection: pick.selection } : {}),
        line: pick.line,
        pickReason: pick.pickReason,
        ...(pick.probability !== undefined ? { probability: pick.probability } : {}),
        ...(pick.edge !== undefined ? { edge: pick.edge } : {}),
        ...(pick.valueScore !== undefined ? { valueScore: pick.valueScore } : {}),
        ...(pick.pickOdds !== undefined ? { pickOdds: pick.pickOdds } : {}),
        ...(pick.oddsBookmakers !== undefined ? { oddsBookmakers: pick.oddsBookmakers } : {}),
        ...(pick.oddsFetchedAt !== undefined ? { oddsFetchedAt: pick.oddsFetchedAt } : {}),
        ...(pick.externalPrediction !== undefined ? { externalPrediction: pick.externalPrediction } : {}),
        ...(pick.source !== undefined ? { source: pick.source } : {}),
        ...(pick.fitScore !== undefined ? { fitScore: pick.fitScore } : {}),
    };
}

export function candidateFromStored(candidate: StoredCandidatePick, anchor: CandidatePick): CandidatePick {
    return {
        ...anchor,
        pick: candidate.pick,
        confidence: candidate.confidence,
        risk: candidate.risk,
        suggestedBet: candidate.suggestedBet,
        reasoning: candidate.reasoning,
        sources: candidate.sources,
        market: candidate.market ?? null,
        selection: candidate.selection ?? null,
        line: candidate.line ?? null,
        pickReason: candidate.pickReason ?? candidate.suggestedBet,
        probability: candidate.probability,
        edge: candidate.edge ?? null,
        valueScore: candidate.valueScore ?? null,
        pickOdds: candidate.pickOdds ?? null,
        oddsBookmakers: candidate.oddsBookmakers ?? null,
        oddsFetchedAt: candidate.oddsFetchedAt ?? null,
        externalPrediction: candidate.externalPrediction ?? anchor.externalPrediction,
        source: candidate.source,
        fitScore: candidate.fitScore,
    };
}

function proposalFromPick(pick: PerMatchResult): StoredProposal {
    return {
        ...toStoredCandidate(pick),
        matchId: pick.matchId,
        homeTeam: pick.homeTeam,
        awayTeam: pick.awayTeam,
        league: pick.league,
        timestamp: pick.timestamp,
        oddsScore: pick.oddsScore,
        ...(pick.forced !== undefined ? { forced: pick.forced } : {}),
        ...(pick.forcedReason !== undefined ? { forcedReason: pick.forcedReason } : {}),
        ...(pick.assignedTier !== undefined ? { assignedTier: pick.assignedTier } : {}),
        ...(pick.tierProfiles
            ? {
                tierProfiles: {
                    ...(pick.tierProfiles.free ? { free: toStoredCandidate(pick.tierProfiles.free) } : {}),
                    ...(pick.tierProfiles.vip ? { vip: toStoredCandidate(pick.tierProfiles.vip) } : {}),
                    ...(pick.tierProfiles.paid ? { paid: toStoredCandidate(pick.tierProfiles.paid) } : {}),
                },
            }
            : {}),
        ...(pick.alternatives ? { alternatives: pick.alternatives.map(toStoredCandidate) } : {}),
    };
}

/** Stored marker for a match with no valid pick. Keeping it in proposals
 * stops the same match from being retried forever. */
function noPickProposal(row: MatchRow, reason: string): StoredProposal {
    return {
        matchId: row.id,
        pick: 'No pick',
        confidence: 0,
        risk: 'high',
        suggestedBet: 'No pick',
        reasoning: [reason],
        sources: [],
        homeTeam: row.home_team,
        awayTeam: row.away_team,
        league: row.league,
        timestamp: row.kickoff,
        oddsScore: oddsScoreOf(row),
        line: null,
        pickReason: `No pick — ${reason}`,
        noPick: true,
        noPickReason: reason,
    };
}

/** Match metadata carried by every candidate of a stored proposal. */
function candidateAnchorFromProposal(proposal: StoredProposal): CandidatePick {
    return {
        matchId: proposal.matchId,
        pick: proposal.pick,
        confidence: proposal.confidence,
        risk: proposal.risk,
        suggestedBet: proposal.suggestedBet,
        reasoning: proposal.reasoning,
        sources: proposal.sources,
        homeTeam: proposal.homeTeam,
        awayTeam: proposal.awayTeam,
        league: proposal.league,
        timestamp: proposal.timestamp,
        oddsScore: proposal.oddsScore,
        market: proposal.market ?? null,
        selection: proposal.selection ?? null,
        line: proposal.line ?? null,
        pickReason: proposal.pickReason ?? proposal.suggestedBet,
        probability: proposal.probability,
        edge: proposal.edge ?? null,
        valueScore: proposal.valueScore ?? null,
        pickOdds: proposal.pickOdds ?? null,
        oddsBookmakers: proposal.oddsBookmakers ?? null,
        oddsFetchedAt: proposal.oddsFetchedAt ?? null,
        externalPrediction: proposal.externalPrediction,
        source: proposal.source,
        fitScore: proposal.fitScore,
    };
}

function pickFromProposal(proposal: StoredProposal): PerMatchResult {
    const anchor = candidateAnchorFromProposal(proposal);
    return {
        ...anchor,
        forced: proposal.forced,
        forcedReason: proposal.forcedReason,
        assignedTier: proposal.assignedTier,
        ...(proposal.tierProfiles
            ? {
                tierProfiles: {
                    ...(proposal.tierProfiles.free ? { free: candidateFromStored(proposal.tierProfiles.free, anchor) } : {}),
                    ...(proposal.tierProfiles.vip ? { vip: candidateFromStored(proposal.tierProfiles.vip, anchor) } : {}),
                    ...(proposal.tierProfiles.paid ? { paid: candidateFromStored(proposal.tierProfiles.paid, anchor) } : {}),
                },
            }
            : {}),
        ...(proposal.alternatives ? { alternatives: proposal.alternatives.map((candidate) => candidateFromStored(candidate, anchor)) } : {}),
    };
}

/** Store the proposals in analysis_results only. A run never writes to
 * matches — the Approve step (api/analysis/approve) is the only writer of
 * ai_prediction, tier and reasoning on matches. */
async function saveProposals(db: SupabaseClient, resultId: string, proposals: StoredProposal[]): Promise<void> {
    if (proposals.length === 0) return;
    const { data } = await db
        .from('analysis_results')
        .select('proposals')
        .eq('id', resultId)
        .single();
    const newIds = new Set(proposals.map((p) => p.matchId));
    const existing = ((data?.proposals as StoredProposal[] | null) ?? []).filter((p) => !newIds.has(p.matchId));
    const { error } = await db
        .from('analysis_results')
        .update({ proposals: [...existing, ...proposals] })
        .eq('id', resultId);
    if (error) throw new Error(`Failed to store proposals: ${error.message}`);
}

async function callAnalyst(
    row: MatchRow,
    apiKey: string,
    previousErrors?: string[],
    oddsContext?: string,
    externalData?: string,
): Promise<ParsedAnalystOutput> {
    const correction = previousErrors && previousErrors.length > 0
        ? `\n\nYour previous answer was rejected: ${previousErrors.join('; ')}. Return a valid JSON object with an allowed market/selection, a numeric line where required and 3-5 reasoning points, or {"pick":"No pick"} only when no market is supported.`
        : '';
    // Keep multiple candidate evaluations so the tier profiles can choose the
    // best market for each tier instead of forcing one pick onto all tiers.
    const out = await callDeepSeek(SYSTEM_PROMPT_ANALYST, `${buildAnalystUserPrompt(row, oddsContext, externalData)}${correction}`, apiKey, {
        search: true,
        maxTokens: ANALYST_MAX_TOKENS,
    });
    return parseAnalystCandidates(out.content, row);
}

async function callVerifier(
    row: MatchRow,
    analystPick: PerMatchResult,
    apiKey: string,
    externalData?: string,
): Promise<ParsedPickOutcome> {
    const out = await callDeepSeek(
        SYSTEM_PROMPT_VERIFIER,
        buildVerifierUserPrompt(row, analystPick, externalData),
        apiKey,
        { search: false, maxTokens: VERIFIER_MAX_TOKENS },
    );
    return parseVerifierPick(out.content, analystPick);
}

export interface MatchAnalysis {
    proposal: StoredProposal;
    calls: number;
    noPick?: NoPickEntry;
}

/** Optional dependencies for {@link analyseMatch}, mainly used by tests so a
 * run can be exercised without the budget-guarded API fetches. Passing
 * `bookmakers` (even `null` meaning "no odds feed") replaces the odds fetch;
 * passing `prediction` (even `null`) replaces the predictions fetch. */
export interface AnalyseMatchOptions {
    bookmakers?: OddsBookmaker[] | null;
    prediction?: ApiFixturePrediction | null;
    /** Store the enrichment and read cached predictions through this client. */
    db?: SupabaseClient | null;
    now?: Date;
}

function isFatalDeepSeekError(error: unknown): boolean {
    return error instanceof DeepSeekApiError && (error.status === 401 || error.status === 402);
}

/** Price one candidate with bookmaker odds (already cached per fixture). */
function enrichCandidateWithOdds(
    candidate: PerMatchResult,
    bookmakers: OddsBookmaker[] | null,
    preferredBookmakerId: number | undefined,
): PerMatchResult {
    const probability = normalizeProbability(candidate);
    const base: PerMatchResult = { ...candidate, probability, source: candidate.source ?? 'ai' };
    if (!bookmakers || !candidate.market || !candidate.selection) {
        return {
            ...base,
            pickOdds: candidate.pickOdds ?? null,
            oddsBookmakers: candidate.oddsBookmakers ?? 0,
            oddsFetchedAt: candidate.oddsFetchedAt ?? null,
            edge: candidate.edge ?? null,
            valueScore: candidate.valueScore ?? null,
        };
    }
    const { pickOdds, oddsBookmakers } = resolveOddsForPick(
        bookmakers,
        candidate.market,
        candidate.selection,
        candidate.line,
        preferredBookmakerId,
    );
    return {
        ...base,
        pickOdds,
        oddsBookmakers,
        oddsFetchedAt: nowIso(),
        edge: computeEdge(probability, pickOdds),
        valueScore: computeValueScore(probability, pickOdds),
    };
}

/** Build a truthful pick from bookmaker odds only. Odds, probability and the
 * short reasoning are all derived from the feed; nothing is invented. */
export function oddsFallbackCandidate(row: MatchRow, fallback: FallbackOddsPick, reason?: string): PerMatchResult {
    const label = formatPickLabel(fallback.market, fallback.selection, fallback.line);
    const probability = Math.max(0, Math.min(100, fallback.probability));
    const bookmakerWord = fallback.bookmakers === 1 ? 'bookmaker' : 'bookmakers';
    return {
        ...rowAnchor(row),
        pick: label,
        confidence: Math.round(probability),
        risk: probability >= 70 ? 'low' : probability >= 50 ? 'medium' : 'high',
        suggestedBet: label,
        reasoning: [
            `Odds fallback: ${label} had the highest margin-removed implied probability (${probability.toFixed(1)}%).`,
            `Median available odds ${fallback.odds.toFixed(2)} from ${fallback.bookmakers} ${bookmakerWord}.`,
            ...(reason ? [`AI analysis did not produce a valid pick (${reason}); this pick comes from the odds feed only.`] : []),
        ],
        sources: [],
        market: fallback.market,
        selection: fallback.selection,
        line: fallback.line,
        pickReason: `Odds fallback — ${label} at ${fallback.odds.toFixed(2)} (${probability.toFixed(1)}% margin-removed).`,
        probability,
        edge: computeEdge(probability, fallback.odds),
        valueScore: computeValueScore(probability, fallback.odds),
        pickOdds: fallback.odds,
        oddsBookmakers: fallback.bookmakers,
        oddsFetchedAt: nowIso(),
        source: 'odds-fallback',
    };
}

export async function analyseMatch(
    row: MatchRow,
    apiKey: string,
    options: AnalyseMatchOptions = {},
): Promise<MatchAnalysis> {
    let calls = 0;
    const fixtureId = Number((row.external_id ?? '').replace(/^af-/, ''));
    const preferredBookmakerId = getPreferredBookmakerId();
    const injected = options.bookmakers !== undefined;
    let bookmakers: OddsBookmaker[] | null = injected ? options.bookmakers ?? null : null;
    let oddsContext: string | undefined;
    let failureReason: string | null = null;

    // API-Football's own prediction is evidence only. It never becomes our
    // pick; it is cached for 12h and passed to the prompts as one line.
    const injectedPrediction = options.prediction !== undefined;
    let prediction: ApiFixturePrediction | null = injectedPrediction ? options.prediction ?? null : null;
    if (!injectedPrediction && Number.isFinite(fixtureId) && fixtureId > 0 && budgetAllowsRequest()) {
        const result = await fetchFixturePrediction(fixtureId, 'analysis', {
            ...(options.db !== undefined ? { db: options.db } : {}),
            ...(options.now !== undefined ? { now: options.now } : {}),
        });
        if (result.ok) prediction = result.prediction ?? null;
    }
    const externalData = externalEvidenceLine(prediction);
    const externalPrediction = externalPredictionSummary(prediction);

    const persistEnrichment = async (): Promise<void> => {
        if (!options.db) return;
        const uniqueBookmakers = bookmakers
            ? new Set(bookmakers.map((bookmaker) => bookmaker.id).filter((id) => id > 0)).size
            : 0;
        const enrichmentOdds: StoredEnrichmentOdds | null = bookmakers && uniqueBookmakers > 0
            ? {
                bookmakers: uniqueBookmakers,
                fetchedAt: getFixtureOddsFetchedAt(fixtureId) ?? nowIso(),
                marketOdds1x2: extract1x2Odds(bookmakers, preferredBookmakerId),
            }
            : null;
        try {
            await storeMatchEnrichment(options.db, row.id, { predictions: prediction, odds: enrichmentOdds });
        } catch {
            // Enrichment must never fail the analysis run.
        }
    };

    // Fetch real bookmaker odds once per match (budget-guarded, cached 3h) so
    // the analyst gets value context and every candidate can be priced without
    // further requests. When bookmakers are injected (tests) the fetch is
    // skipped and the injected feed is used as-is.
    if (!injected && Number.isFinite(fixtureId) && fixtureId > 0 && budgetAllowsRequest()) {
        try {
            bookmakers = await getFixtureBookmakers(fixtureId, 'analysis');
        } catch {
            // odds not available - proceed without
        }
    }
    if (bookmakers) {
        const odds1x2 = extract1x2Odds(bookmakers, preferredBookmakerId);
        if (odds1x2) oddsContext = JSON.stringify(odds1x2);
    }
    await persistEnrichment();

    const candidates: PerMatchResult[] = [];
    let preferredCandidate: PerMatchResult | null = null;

    // Analyst: web search ON. Structured validation; retry invalid output
    // once. A deliberate "No pick" is kept so the odds fallback can take over.
    try {
        let analyst = await callAnalyst(row, apiKey, undefined, oddsContext, externalData);
        calls += 1;
        if (analyst.best.status === 'invalid' && analyst.candidates.length === 0) {
            analyst = await callAnalyst(row, apiKey, analyst.best.errors, oddsContext, externalData);
            calls += 1;
        }
        if (analyst.candidates.length > 0) {
            candidates.push(...analyst.candidates);
            preferredCandidate = analyst.best.status === 'valid' ? analyst.best.pick : analyst.candidates[0];
        } else if (analyst.best.status === 'no_pick') {
            failureReason = analyst.best.reason;
        } else if (analyst.best.status === 'invalid') {
            failureReason = `invalid analyst output after retry: ${analyst.best.errors.join('; ')}`;
        }
    } catch (error) {
        if (isFatalDeepSeekError(error)) throw error;
        failureReason = error instanceof Error ? error.message : String(error);
    }

    // Verifier: web search OFF. It may replace the market with a safer one;
    // invalid output is retried once, then the analyst's valid pick is kept.
    // A verifier "No pick" does not erase a valid analyst candidate.
    if (preferredCandidate) {
        try {
            let verifier = await callVerifier(row, preferredCandidate, apiKey, externalData);
            calls += 1;
            if (verifier.status === 'invalid') {
                verifier = await callVerifier(row, preferredCandidate, apiKey, externalData);
                calls += 1;
            }
            if (verifier.status === 'valid') {
                candidates.push(verifier.pick);
                preferredCandidate = verifier.pick;
            }
        } catch (error) {
            if (isFatalDeepSeekError(error)) throw error;
            failureReason = failureReason ?? (error instanceof Error ? error.message : String(error));
        }
    }

    // Price every candidate. The preferred (verifier) version wins a duplicate.
    const enrichedByKey = new Map<string, PerMatchResult>();
    if (preferredCandidate) {
        enrichedByKey.set(candidateKey(preferredCandidate), enrichCandidateWithOdds(preferredCandidate, bookmakers, preferredBookmakerId));
    }
    for (const candidate of candidates) {
        const key = candidateKey(candidate);
        if (!enrichedByKey.has(key)) {
            enrichedByKey.set(key, enrichCandidateWithOdds(candidate, bookmakers, preferredBookmakerId));
        }
    }
    const enriched = [...enrichedByKey.values()];

    // No valid AI candidate: fall back to the highest margin-removed implied
    // probability in the odds feed. If odds are missing entirely we cannot
    // invent a pick, so record the concrete reason instead.
    if (enriched.length === 0) {
        if (!injected && !bookmakers && Number.isFinite(fixtureId) && fixtureId > 0 && budgetAllowsRequest()) {
            try {
                bookmakers = await getFixtureBookmakers(fixtureId, 'analysis');
            } catch {
                bookmakers = null;
            }
            await persistEnrichment();
        }
        const fallback = bookmakers ? bestOddsFallbackPick(bookmakers, preferredBookmakerId) : null;
        if (fallback) {
            enriched.push(oddsFallbackCandidate(row, fallback, failureReason ?? undefined));
        } else {
            const reason = failureReason ?? 'no valid AI candidate and no odds were available for a fallback';
            return { proposal: noPickProposal(row, reason), calls, noPick: { matchId: row.id, reason } };
        }
    }

    // The external prediction is attached to every candidate as evidence only.
    if (externalPrediction !== '') {
        for (const candidate of enriched) candidate.externalPrediction = externalPrediction;
    }

    const preferredKey = preferredCandidate ? candidateKey(preferredCandidate) : null;
    const finalPick = (preferredKey ? enriched.find((candidate) => candidateKey(candidate) === preferredKey) : null) ?? enriched[0];
    const tierProfiles = buildTierProfiles(enriched) ?? undefined;
    const finalKey = candidateKey(finalPick);
    const alternatives = enriched.filter((candidate) => candidateKey(candidate) !== finalKey);

    return {
        proposal: proposalFromPick({ ...finalPick, ...(tierProfiles ? { tierProfiles } : {}), alternatives }),
        calls,
    };
}

async function processChunk(
    db: SupabaseClient,
    matches: MatchRow[],
    apiKey: string,
    errors: string[],
): Promise<{ proposals: StoredProposal[]; calls: number; noPicks: NoPickEntry[] }> {
    let next = 0;
    let fatal: DeepSeekApiError | null = null;
    const proposals: StoredProposal[] = [];
    const noPicks: NoPickEntry[] = [];
    let calls = 0;
    const worker = async (): Promise<void> => {
        while (fatal === null) {
            const idx = next;
            next += 1;
            if (idx >= matches.length) return;
            try {
                const result = await analyseMatch(matches[idx], apiKey, { db });
                calls += result.calls;
                proposals.push(result.proposal);
                if (result.noPick) noPicks.push(result.noPick);
            } catch (err) {
                if (err instanceof DeepSeekApiError && (err.status === 401 || err.status === 402)) {
                    fatal = err;
                    return;
                }
                errors.push(`${matches[idx].id}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }
    };
    const workers: Array<Promise<void>> = [];
    for (let i = 0; i < PARALLEL_WORKERS; i += 1) workers.push(worker());
    await Promise.all(workers);
    if (fatal) throw fatal;
    return { proposals, calls, noPicks };
}

// --- Ranges and candidate discovery ---

function normalizeText(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Prioritise the trending leagues: match rows flagged trending, or with a
 * details.leagueId in the shared TRENDING_LEAGUES list, or whose league name
 * is (part of) a trending league name. */
function isTrendingRow(row: MatchRow): boolean {
    if (row.trending) return true;
    const details = (row.details ?? {}) as Record<string, unknown>;
    if (typeof details.leagueId === 'number' && TRENDING_LEAGUE_IDS.has(details.leagueId)) return true;
    const name = normalizeText(row.league);
    if (name === '') return false;
    return TRENDING_LEAGUES.some((tl) => {
        const tlName = normalizeText(tl.name);
        return tlName !== '' && (tlName.includes(name) || name.includes(tlName));
    });
}

function isoDate(d: Date): string {
    return d.toISOString().slice(0, 10);
}

/** Range for the selected analysis: daily = the date, weekly = the
 * Monday..Sunday week containing the date. */
function rangeFor(date: string, analysisType: 'daily' | 'weekly'): { start: string; end: string } {
    if (analysisType !== 'weekly') return { start: date, end: date };
    const d = new Date(`${date}T12:00:00Z`);
    const day = d.getUTCDay();
    const mondayOffset = day === 0 ? -6 : -((day + 6) % 7);
    const monday = new Date(d.getTime() + mondayOffset * 86400000);
    const sunday = new Date(monday.getTime() + 6 * 86400000);
    return { start: isoDate(monday), end: isoDate(sunday) };
}

async function getRangeMatches(db: SupabaseClient, start: string, end: string): Promise<MatchRow[]> {
    const { data } = await db.from('matches').select('*').gte('match_date', start).lte('match_date', end).limit(500);
    return (data ?? []) as MatchRow[];
}

/** Statuses meaning "Scheduled": matches whose status is anything else have
 * kicked off and are never picked. */
function isScheduledStatus(status: string): boolean {
    return status.trim().toUpperCase() === 'SCHEDULED';
}

/** Kickoff of a row as a timestamp. */
function kickoffMs(row: MatchRow): number {
    return new Date(row.kickoff).getTime();
}

/** Best-known leagues (top European, Champions/Europa, UAE/Saudi Pro),
 * matched case-insensitively as substrings — the "tier 2" priority after
 * trending rows. */
const BEST_KNOWN_LEAGUE_NAMES = [
    'English Premier League',
    'LaLiga',
    'Serie A',
    'Bundesliga',
    'Ligue 1',
    'Champions League',
    'Europa League',
    'Europa Conference League',
    'UAE Pro League',
    'Saudi Pro League',
    'English Championship',
    'Japanese J1 League',
    'Australian A-League',
    'USA MLS',
    'English FA Cup',
    'Africa Cup of Nations',
];

/** True when the match's league is one of the best-known leagues. */
function isBestKnownRow(row: MatchRow): boolean {
    const name = normalizeText(row.league);
    if (name === '') return false;
    return BEST_KNOWN_LEAGUE_NAMES.some((leagueName) => {
        const normalized = normalizeText(leagueName);
        return normalized !== '' && (normalized.includes(name) || name.includes(normalized));
    });
}

/** Matches with kickoff at least this far in the future are preferred. */
const FUTURE_KICKOFF_MS = 20 * 60 * 1000;

interface CandidateMatches {
    matches: MatchRow[];
    /** Candidates excluded because they had already started. */
    excludedStarted: number;
}

/** Run Analysis input: untagged, result-less, Scheduled matches in the
 * range; matches that have already started are never candidates. Order:
 * (a) kickoff at least 20 minutes in the future, then (b) trending rows
 * (TRENDING_LEAGUES or Trending flag), then the best-known leagues, then
 * (c) soonest kickoff. */
async function getCandidateMatches(db: SupabaseClient, start: string, end: string): Promise<CandidateMatches> {
    const rows = await getRangeMatches(db, start, end);
    const now = Date.now();
    const excludedStarted = rows.filter(
        (row) => row.tier === 'unassigned' && (row.result == null || row.result === 'pending') && kickoffMs(row) <= now,
    ).length;
    const candidates = rows.filter((row) =>
        row.tier === 'unassigned' &&
        (row.result == null || row.result === 'pending') &&
        isScheduledStatus(row.status) &&
        kickoffMs(row) > now,
    );
    const futureFloor = now + FUTURE_KICKOFF_MS;
    candidates.sort((a, b) => {
        const aKick = kickoffMs(a);
        const bKick = kickoffMs(b);
        const aFuture = aKick >= futureFloor;
        const bFuture = bKick >= futureFloor;
        if (aFuture !== bFuture) return aFuture ? -1 : 1;
        const aTrending = Number(isTrendingRow(a));
        const bTrending = Number(isTrendingRow(b));
        if (aTrending !== bTrending) return bTrending - aTrending;
        const aKnown = Number(isBestKnownRow(a));
        const bKnown = Number(isBestKnownRow(b));
        if (aKnown !== bKnown) return bKnown - aKnown;
        return aKick - bKick;
    });
    return { matches: candidates, excludedStarted };
}

// --- Final ranking ---

const RISK_RANK: Record<'low' | 'medium' | 'high', number> = { low: 0, medium: 1, high: 2 };

export type TierName = 'free' | 'vip' | 'paid';

export function normalizeProbability(pick: { confidence: number; probability?: number }): number {
    const p = typeof pick.probability === 'number' && Number.isFinite(pick.probability) ? pick.probability : pick.confidence;
    return Math.max(0, Math.min(100, p));
}

export function passesTierPolicy(
    pick: { market: PickMarket | null; selection: string | null; line: number | null; confidence: number; probability?: number; pickOdds?: number | null; edge?: number | null },
    tier: TierName,
): boolean {
    const probability = normalizeProbability(pick);
    const odds = typeof pick.pickOdds === 'number' && Number.isFinite(pick.pickOdds) ? pick.pickOdds : null;
    const edge = pick.edge ?? computeEdge(probability, odds);
    const market = pick.market;
    if (!market) return false;
    if (tier === 'free') {
        if (probability < FREE_TIER_POLICY.minProbability) return false;
        if (odds !== null && (odds < FREE_TIER_POLICY.minOdds || odds > FREE_TIER_POLICY.maxOdds)) return false;
        if (!(FREE_TIER_POLICY.allowedMarkets as readonly string[]).includes(market)) return false;
        if (market === 'total_goals') {
            if (pick.line === null || !FREE_TIER_POLICY.totalGoalsLines.includes(pick.line as 1.5)) return false;
        }
        return true;
    }
    if (tier === 'vip') {
        if (probability < VIP_TIER_POLICY.minProbability) return false;
        if (odds !== null && (odds < VIP_TIER_POLICY.minOdds || odds > VIP_TIER_POLICY.maxOdds)) return false;
        if ((VIP_TIER_POLICY.disallowedMarkets as readonly string[]).includes(market)) return false;
        return true;
    }
    // paid
    if (odds !== null) {
        if (odds < PAID_TIER_POLICY.minOdds) return false;
        if (edge === null || edge < PAID_TIER_POLICY.minEdge) return false;
    } else {
        // no odds => cannot prove positive edge; paid requires positive edge
        return false;
    }
    return true;
}

// --- Forced-fill profiles and optimal quota assignment ---

const THRESHOLD_BONUS = 35;
const LONG_ODDS_MARKETS: ReadonlySet<PickMarket> = new Set<PickMarket>([
    'correct_score',
    'win_either_half',
    'win_both_halves',
    'ht_ft',
    'asian_handicap',
    'exact_total_goals',
    'highest_scoring_half',
    'first_half_result',
    'result_and_btts',
]);

function oddsOf(pick: { pickOdds?: number | null }): number | null {
    return typeof pick.pickOdds === 'number' && Number.isFinite(pick.pickOdds) ? pick.pickOdds : null;
}

/** Human-readable reason shown on a forced pick. */
export function forcedReasonFor(pick: CandidatePick, tier: TierName): string {
    const probability = normalizeProbability(pick);
    const odds = oddsOf(pick);
    if (tier === 'free') {
        return `No Free candidate met the preferred thresholds (probability >= ${FREE_TIER_POLICY.minProbability}, odds ${FREE_TIER_POLICY.minOdds}-${FREE_TIER_POLICY.maxOdds}, low-risk market); forced with ${probability.toFixed(0)}%${odds !== null ? ` at ${odds.toFixed(2)}` : ''}.`;
    }
    if (tier === 'vip') {
        return `No VIP candidate met the preferred thresholds (probability >= ${VIP_TIER_POLICY.minProbability}, odds ${VIP_TIER_POLICY.minOdds}-${VIP_TIER_POLICY.maxOdds}, mid-risk market); forced with ${probability.toFixed(0)}%${odds !== null ? ` at ${odds.toFixed(2)}` : ''}.`;
    }
    return `No Paid candidate met the preferred thresholds (edge >= ${PAID_TIER_POLICY.minEdge}pp and odds >= ${PAID_TIER_POLICY.minOdds}); forced with ${probability.toFixed(0)}%${odds !== null ? ` at ${odds.toFixed(2)}` : ''}.`;
}

/** Fit score for one candidate in one tier profile. Thresholds add a bonus;
 * they never exclude a candidate. */
export function candidateFitScore(pick: CandidatePick, tier: TierName): number {
    const probability = normalizeProbability(pick);
    const odds = oddsOf(pick);
    const edge = pick.edge ?? computeEdge(probability, odds);
    const value = pick.valueScore ?? computeValueScore(probability, odds);
    const riskBonus = pick.risk === 'low' ? 12 : pick.risk === 'medium' ? 4 : -8;
    const policyBonus = passesTierPolicy({ ...pick, probability, edge }, tier) ? THRESHOLD_BONUS : 0;
    const market = pick.market;

    if (tier === 'free') {
        const allowed = market !== null && (FREE_TIER_POLICY.allowedMarkets as readonly string[]).includes(market);
        const oddsBonus = odds !== null && odds >= FREE_TIER_POLICY.minOdds && odds <= FREE_TIER_POLICY.maxOdds ? 8 : 0;
        const lineBonus = market === 'total_goals' && pick.line === 1.5 ? 6 : 0;
        return probability + riskBonus + (allowed ? 10 : 0) + oddsBonus + lineBonus + policyBonus;
    }
    if (tier === 'vip') {
        const disallowed = market !== null && (VIP_TIER_POLICY.disallowedMarkets as readonly string[]).includes(market);
        const midRisk = pick.risk === 'medium' ? 6 : pick.risk === 'low' ? 3 : -4;
        return (value ?? -0.5) * 100 + probability * 0.15 + midRisk + (disallowed ? -12 : 0) + policyBonus;
    }
    const longOdds = market !== null && LONG_ODDS_MARKETS.has(market) ? 10 : 0;
    const oddsBonus = odds !== null ? 4 : -8;
    return (edge ?? -20) * 1.5 + (value ?? -0.5) * 100 + probability * 0.1 + longOdds + oddsBonus + policyBonus;
}

function tierCandidatePool(candidates: CandidatePick[], tier: TierName): CandidatePick[] {
    const base = candidates.filter((candidate) => candidate.market !== null);
    if (tier === 'free') {
        const lowRisk = base.filter((candidate) =>
            candidate.market !== null &&
            (FREE_TIER_POLICY.allowedMarkets as readonly string[]).includes(candidate.market),
        );
        return lowRisk.length > 0 ? lowRisk : (base.length > 0 ? base : candidates);
    }
    if (tier === 'vip') {
        const midRisk = base.filter((candidate) =>
            candidate.market !== null &&
            !(VIP_TIER_POLICY.disallowedMarkets as readonly string[]).includes(candidate.market),
        );
        return midRisk.length > 0 ? midRisk : (base.length > 0 ? base : candidates);
    }
    const withOdds = base.filter((candidate) => oddsOf(candidate) !== null);
    return withOdds.length > 0 ? withOdds : (base.length > 0 ? base : candidates);
}

function bestCandidateForTier(candidates: CandidatePick[], tier: TierName): CandidatePick {
    const pool = tierCandidatePool(candidates, tier);
    let best = pool[0];
    let bestScore = candidateFitScore(best, tier);
    for (const candidate of pool.slice(1)) {
        const score = candidateFitScore(candidate, tier);
        if (score > bestScore) {
            best = candidate;
            bestScore = score;
        }
    }
    return { ...best, fitScore: bestScore };
}

export type TierProfileSet = Record<TierName, CandidatePick>;

/** Best candidate per tier profile for one match. */
export function buildTierProfiles(candidates: CandidatePick[]): TierProfileSet | null {
    if (candidates.length === 0) return null;
    return {
        free: bestCandidateForTier(candidates, 'free'),
        vip: bestCandidateForTier(candidates, 'vip'),
        paid: bestCandidateForTier(candidates, 'paid'),
    };
}

/** Largest-remainder distribution of a match count over the quota weights.
 * Every tier gets at least one when three or more matches exist. */
export function proportionalTierTargets(count: number): TierQuotas {
    const total = Math.max(0, Math.floor(count));
    const quotas = exactTierQuotas();
    if (total >= TOTAL_QUOTA) return quotas;
    if (total <= 0) return { free: 0, vip: 0, paid: 0 };

    const weightSum = TOTAL_QUOTA > 0 ? TOTAL_QUOTA : 1;
    const raw: Array<{ tier: TierName; value: number }> = [
        { tier: 'free', value: (total * quotas.free) / weightSum },
        { tier: 'vip', value: (total * quotas.vip) / weightSum },
        { tier: 'paid', value: (total * quotas.paid) / weightSum },
    ];
    const targets: TierQuotas = {
        free: Math.floor(raw[0].value),
        vip: Math.floor(raw[1].value),
        paid: Math.floor(raw[2].value),
    };
    let assigned = targets.free + targets.vip + targets.paid;
    const remainders = [...raw].sort((a, b) => (b.value - Math.floor(b.value)) - (a.value - Math.floor(a.value)));
    let cursor = 0;
    while (assigned < total && remainders.length > 0) {
        const entry = remainders[cursor % remainders.length];
        targets[entry.tier] += 1;
        assigned += 1;
        cursor += 1;
    }

    if (total >= 3) {
        const tiers: TierName[] = ['free', 'vip', 'paid'];
        for (const tier of tiers) {
            if (targets[tier] > 0) continue;
            const donor = tiers
                .filter((other) => other !== tier && targets[other] > 1)
                .sort((a, b) => targets[b] - targets[a])[0];
            if (donor) {
                targets[donor] -= 1;
                targets[tier] += 1;
            }
        }
    }
    return targets;
}

/** Hungarian algorithm for a rectangular minimum-cost assignment. Rows must
 * be <= columns; returns the chosen column for every row. */
export function optimalAssignment(costs: number[][]): number[] {
    const rows = costs.length;
    if (rows === 0) return [];
    const cols = costs[0].length;
    if (cols === 0 || rows > cols) {
        throw new Error('optimalAssignment requires 0 < rows <= columns');
    }
    const u = new Array<number>(rows + 1).fill(0);
    const v = new Array<number>(cols + 1).fill(0);
    const p = new Array<number>(cols + 1).fill(0);
    const way = new Array<number>(cols + 1).fill(0);

    for (let i = 1; i <= rows; i += 1) {
        p[0] = i;
        let j0 = 0;
        const minv = new Array<number>(cols + 1).fill(Number.POSITIVE_INFINITY);
        const used = new Array<boolean>(cols + 1).fill(false);
        do {
            used[j0] = true;
            const i0 = p[j0];
            let delta = Number.POSITIVE_INFINITY;
            let j1 = 0;
            for (let j = 1; j <= cols; j += 1) {
                if (used[j]) continue;
                const cur = costs[i0 - 1][j - 1] - u[i0] - v[j];
                if (cur < minv[j]) {
                    minv[j] = cur;
                    way[j] = j0;
                }
                if (minv[j] < delta) {
                    delta = minv[j];
                    j1 = j;
                }
            }
            for (let j = 0; j <= cols; j += 1) {
                if (used[j]) {
                    u[p[j]] += delta;
                    v[j] -= delta;
                } else {
                    minv[j] -= delta;
                }
            }
            j0 = j1;
        } while (p[j0] !== 0);
        do {
            const j1 = way[j0];
            p[j0] = p[j1];
            j0 = j1;
        } while (j0 !== 0);
    }

    const result = new Array<number>(rows).fill(-1);
    for (let j = 1; j <= cols; j += 1) {
        if (p[j] > 0) result[p[j] - 1] = j - 1;
    }
    return result;
}

export interface TierAssignmentResult {
    split: TierSplit;
    targets: TierQuotas;
    /** Total fit score of the chosen assignment. */
    totalFit: number;
}

/** Assign each match at most once while filling the exact tier targets with
 * the maximum total fit score. */
export function assignTierProfilesToQuotas(
    profileSets: Array<{ matchId: string; profiles: TierProfileSet }>,
    quotas: TierQuotas,
): TierAssignmentResult {
    const split: TierSplit = { free: [], vip: [], paid: [] };
    if (profileSets.length === 0) return { split, targets: quotas, totalFit: 0 };

    const requested = quotas.free + quotas.vip + quotas.paid;
    const targets = requested > profileSets.length
        ? proportionalTierTargets(profileSets.length)
        : quotas;

    const slots: TierName[] = [];
    for (const tier of ['free', 'vip', 'paid'] as const) {
        for (let i = 0; i < targets[tier]; i += 1) slots.push(tier);
    }
    if (slots.length === 0) return { split, targets, totalFit: 0 };
    if (slots.length > profileSets.length) {
        return assignTierProfilesToQuotas(profileSets, proportionalTierTargets(profileSets.length));
    }

    const maxWeight = Math.max(
        ...profileSets.flatMap((set) => slots.map((tier) => set.profiles[tier].fitScore ?? candidateFitScore(set.profiles[tier], tier))),
    );
    const costs = slots.map((tier) =>
        profileSets.map((set) => {
            const score = set.profiles[tier].fitScore ?? candidateFitScore(set.profiles[tier], tier);
            return maxWeight - score;
        }),
    );
    const assignment = optimalAssignment(costs);
    let totalFit = 0;
    assignment.forEach((matchIndex, slotIndex) => {
        if (matchIndex < 0) return;
        const tier = slots[slotIndex];
        const set = profileSets[matchIndex];
        const score = set.profiles[tier].fitScore ?? candidateFitScore(set.profiles[tier], tier);
        totalFit += score;
        split[tier].push(set.matchId);
    });
    return { split, targets, totalFit };
}

/** True when a candidate satisfies the caller's optional odds/edge filters.
 * These filters are soft preferences: a match is never dropped entirely just
 * because every candidate misses the filter. */
function optionsAllow(pick: Pick<CandidatePick, 'pickOdds'> & { edge?: number | null; probability?: number; confidence: number }, options: RunAnalysisOptions): boolean {
    const odds = oddsOf(pick);
    if (options.minOdds !== undefined && odds !== null && odds < options.minOdds) return false;
    if (options.maxOdds !== undefined && odds !== null && odds > options.maxOdds) return false;
    if (options.positiveEdgeOnly) {
        const probability = normalizeProbability(pick);
        const edge = pick.edge ?? computeEdge(probability, odds);
        if (edge === null || edge <= 0) return false;
    }
    return true;
}

/** Every candidate we know for one analysed match: the stored per-tier
 * profiles, the alternatives, then the final pick itself. De-duplicated by
 * market/selection/line. */
function candidateListForPick(pick: PerMatchResult): CandidatePick[] {
    const out: CandidatePick[] = [];
    const seen = new Set<string>();
    const add = (candidate: CandidatePick | undefined): void => {
        if (!candidate) return;
        const key = candidateKey(candidate);
        if (seen.has(key)) return;
        seen.add(key);
        out.push(candidate);
    };
    add(pick.tierProfiles?.free);
    add(pick.tierProfiles?.vip);
    add(pick.tierProfiles?.paid);
    for (const alternative of pick.alternatives ?? []) add(alternative);
    add(pick);
    return out;
}

function profileSetsFromPicks(
    picks: PerMatchResult[],
    options: RunAnalysisOptions = {},
): Array<{ matchId: string; profiles: TierProfileSet }> {
    const out: Array<{ matchId: string; profiles: TierProfileSet }> = [];
    const seen = new Set<string>();
    for (const pick of picks) {
        if (seen.has(pick.matchId)) continue;
        seen.add(pick.matchId);
        const candidates = candidateListForPick(pick);
        if (candidates.length === 0) continue;
        const allowed = candidates.filter((candidate) => optionsAllow(candidate, options));
        const profiles = buildTierProfiles(allowed.length > 0 ? allowed : candidates);
        if (profiles) out.push({ matchId: pick.matchId, profiles });
    }
    return out;
}

export function rankPicksForTier(picks: PerMatchResult[], tier: TierName, options: RunAnalysisOptions = {}): PerMatchResult[] {
    const filtered = picks.filter((p) => {
        if ((p as { noPick?: boolean }).noPick) return false;
        const odds = typeof p.pickOdds === 'number' && Number.isFinite(p.pickOdds) ? p.pickOdds : null;
        if (options.minOdds !== undefined && odds !== null && odds < options.minOdds) return false;
        if (options.maxOdds !== undefined && odds !== null && odds > options.maxOdds) return false;
        const probability = normalizeProbability(p);
        const edge = p.edge ?? computeEdge(probability, odds);
        if (options.positiveEdgeOnly && (edge === null || edge <= 0)) return false;
        return passesTierPolicy({ ...p, probability, edge }, tier);
    });
    return [...filtered].sort((a, b) => {
        const pa = normalizeProbability(a); const pb = normalizeProbability(b);
        const oa = typeof a.pickOdds === 'number' ? a.pickOdds : null;
        const ob = typeof b.pickOdds === 'number' ? b.pickOdds : null;
        const va = a.valueScore ?? computeValueScore(pa, oa);
        const vb = b.valueScore ?? computeValueScore(pb, ob);
        // ranking = expected value (probability x odds - 1), then confidence, then lower risk
        if (vb !== null || va !== null) {
            const dv = (vb ?? -Infinity) - (va ?? -Infinity);
            if (dv !== 0) return dv;
        }
        if (pb !== pa) return pb - pa;
        return RISK_RANK[a.risk] - RISK_RANK[b.risk];
    });
}

/** In-code ranking (deterministic): choose the best candidate per tier
 * profile for every match, then solve an optimal assignment so each match is
 * used at most once while filling the exact quota of every tier. Thresholds
 * only add a fit bonus; a tier is filled even when no candidate passes them.
 * Optional odds/edge filters are soft preferences. */
export function rankPicksInCode(picks: PerMatchResult[], options: RunAnalysisOptions = {}): TierSplit {
    const profileSets = profileSetsFromPicks(picks, options);
    return assignTierProfilesToQuotas(profileSets, exactTierQuotas()).split;
}

/** Build the recommendation for one match/tier from the chosen tier-profile
 * candidate, keeping the match metadata and the honest per-candidate values. */
function toRecommendation(
    match: PerMatchResult,
    tier: Tier,
    candidate: CandidatePick,
    forced: boolean,
    forcedReason: string | undefined,
    alternatives: CandidatePick[],
): Recommendation {
    const probability = normalizeProbability(candidate);
    const edge = candidate.edge ?? computeEdge(probability, oddsOf(candidate));
    const valueScore = candidate.valueScore ?? computeValueScore(probability, oddsOf(candidate));
    return {
        matchId: match.matchId,
        homeTeam: match.homeTeam,
        awayTeam: match.awayTeam,
        league: match.league,
        timestamp: match.timestamp,
        recommendedType: tier,
        confidence: candidate.confidence,
        reasoning: candidate.reasoning,
        suggestedBet: candidate.suggestedBet,
        riskLevel: candidate.risk,
        risk: candidate.risk,
        sources: candidate.sources,
        pick: candidate.pick,
        ...(candidate.market ? { market: candidate.market } : {}),
        ...(candidate.selection ? { selection: candidate.selection } : {}),
        line: candidate.line,
        pickReason: candidate.pickReason,
        probability,
        ...(edge !== null ? { edge } : {}),
        ...(valueScore !== null ? { valueScore } : {}),
        ...(candidate.pickOdds !== undefined ? { pickOdds: candidate.pickOdds } : {}),
        ...(candidate.oddsBookmakers !== undefined ? { oddsBookmakers: candidate.oddsBookmakers } : {}),
        ...(candidate.oddsFetchedAt !== undefined ? { oddsFetchedAt: candidate.oddsFetchedAt } : {}),
        ...(candidate.externalPrediction !== undefined ? { externalPrediction: candidate.externalPrediction } : {}),
        ...(candidate.source !== undefined ? { source: candidate.source } : {}),
        forced,
        ...(forcedReason !== undefined ? { forcedReason } : {}),
        ...(candidate.fitScore !== undefined ? { fitScore: candidate.fitScore } : {}),
        ...(alternatives.length > 0 ? { alternatives: alternatives.map(toStoredCandidate) } : {}),
    };
}

function sameCandidate(a: Pick<CandidatePick, 'market' | 'selection' | 'line'>, b: Pick<CandidatePick, 'market' | 'selection' | 'line'>): boolean {
    return candidateKey(a) === candidateKey(b);
}

/** Persisted quota summary (also used by the admin page/ publishing check). */
function buildQuotaReport(
    recommendations: Record<TierName, Recommendation[]>,
    targets: TierQuotas,
    analysed: number,
    poolSize: number,
): TierQuotaReport {
    const quotas = exactTierQuotas();
    const shortfalls: TierQuotaReport['shortfalls'] = [];
    const count = (tier: TierName): TierQuotaCount => ({
        target: quotas[tier],
        actual: recommendations[tier].length,
        forced: recommendations[tier].filter((rec) => rec.forced === true).length,
    });
    for (const tier of ['free', 'vip', 'paid'] as const) {
        const actual = recommendations[tier].length;
        if (actual >= quotas[tier]) continue;
        const reason = analysed === 0
            ? `No valid pick could be built for any analysed match (no AI candidate and no bookmaker odds available).`
            : poolSize < TOTAL_QUOTA
                ? `Only ${poolSize} match(es) were available on the selected date(s); ${analysed} could be analysed. Published proportionally (Free ${targets.free}, VIP ${targets.vip}, Paid ${targets.paid}) so the quota could not be filled.`
                : `Only ${analysed} valid pick(s) could be built from ${poolSize} available match(es); a match can fill only one tier.`;
        shortfalls.push({ tier, target: quotas[tier], actual, reason });
    }
    const free = count('free');
    const vip = count('vip');
    const paid = count('paid');
    return {
        free,
        vip,
        paid,
        total: {
            target: TOTAL_QUOTA,
            actual: free.actual + vip.actual + paid.actual,
            forced: free.forced + vip.forced + paid.forced,
        },
        shortfalls,
        analysed,
        poolSize,
    };
}

async function ensureAnalysisResultRow(
    db: SupabaseClient,
    date: string,
    analysisType: 'daily' | 'weekly',
): Promise<AnalysisResult> {
    const { data: existing } = await db
        .from('analysis_results')
        .select('*')
        .eq('date', date)
        .eq('analysis_type', analysisType)
        .limit(1);
    if (existing && existing.length > 0) return mapAnalysisResult(existing[0] as AnalysisResultRow);

    const now = nowIso();
    const { error } = await db.from('analysis_results').insert({
        date,
        analysis_type: analysisType,
        status: 'verified',
        free_recommendations: [],
        paid_recommendations: [],
        vip_recommendations: [],
        model: getDeepSeekModel(),
        generated_at: now,
        created_at: now,
    });
    if (error) {
        throw new Error(`Failed to create analysis result: ${error.message}`);
    }
    const { data: rows } = await db
        .from('analysis_results')
        .select('*')
        .eq('date', date)
        .eq('analysis_type', analysisType)
        .order('created_at', { ascending: false })
        .limit(1);
    const row = (rows && rows[0]) as AnalysisResultRow | undefined;
    if (!row) {
        throw new Error(`Failed to create analysis result: row not returned`);
    }
    return mapAnalysisResult(row);
}

/** Rank all stored proposals into the exact tier quotas, mark forced picks,
 * persist the split + assignment metadata and return a quota report. */
export async function maybeCompleteRanking(
    db: SupabaseClient,
    date: string,
    analysisType: 'daily' | 'weekly',
    options: RunAnalysisOptions = {},
    poolSize = 0,
): Promise<CompleteRunPayload> {
    const row = await ensureAnalysisResultRow(db, date, analysisType);
    const { data } = await db
        .from('analysis_results')
        .select('proposals')
        .eq('id', row._id)
        .single();
    const proposals = (data?.proposals as StoredProposal[] | null) ?? [];
    const picks = proposals.filter((proposal) => !proposal.noPick).map(pickFromProposal);

    const candidatesById = new Map<string, CandidatePick[]>();
    const matchById = new Map<string, PerMatchResult>();
    const profileSets: Array<{ matchId: string; profiles: TierProfileSet }> = [];
    const seen = new Set<string>();
    for (const pick of picks) {
        if (seen.has(pick.matchId)) continue;
        seen.add(pick.matchId);
        const candidates = candidateListForPick(pick);
        if (candidates.length === 0) continue;
        const allowed = candidates.filter((candidate) => optionsAllow(candidate, options));
        const profiles = buildTierProfiles(allowed.length > 0 ? allowed : candidates);
        if (!profiles) continue;
        candidatesById.set(pick.matchId, candidates);
        matchById.set(pick.matchId, pick);
        profileSets.push({ matchId: pick.matchId, profiles });
    }

    const { split, targets } = assignTierProfilesToQuotas(profileSets, exactTierQuotas());
    const recommendations: Record<TierName, Recommendation[]> = { free: [], vip: [], paid: [] };
    const assignedByMatch = new Map<string, { tier: TierName; candidate: CandidatePick; forced: boolean; forcedReason?: string }>();

    for (const tier of ['free', 'vip', 'paid'] as const) {
        for (const matchId of split[tier]) {
            const match = matchById.get(matchId);
            const profiles = profileSets.find((set) => set.matchId === matchId);
            if (!match || !profiles) continue;
            const candidate = profiles.profiles[tier];
            const forced = !passesTierPolicy(
                { ...candidate, probability: normalizeProbability(candidate) },
                tier,
            );
            const forcedReason = forced ? forcedReasonFor(candidate, tier) : undefined;
            const alternatives = (candidatesById.get(matchId) ?? []).filter((item) => !sameCandidate(item, candidate));
            recommendations[tier].push(
                toRecommendation(match, tier, candidate, forced, forcedReason, alternatives),
            );
            assignedByMatch.set(matchId, { tier, candidate, forced, ...(forcedReason ? { forcedReason } : {}) });
        }
    }

    // Persist the assignment on each proposal so the admin page can move or
    // replace a pick without a fresh AI call. Old fields are merged.
    const updatedProposals = proposals.map((proposal) => {
        const assigned = assignedByMatch.get(proposal.matchId);
        if (!assigned) return proposal;
        return {
            ...proposal,
            ...toStoredCandidate(assigned.candidate),
            assignedTier: assigned.tier,
            forced: assigned.forced,
            ...(assigned.forcedReason ? { forcedReason: assigned.forcedReason } : {}),
        };
    });

    const quota = buildQuotaReport(recommendations, targets, picks.length, poolSize);
    const notes = quota.shortfalls.length === 0
        ? [`Tier quotas filled: Free ${quota.free.actual}/${quota.free.target}, VIP ${quota.vip.actual}/${quota.vip.target}, Paid ${quota.paid.actual}/${quota.paid.target}${quota.total.forced > 0 ? ` (${quota.total.forced} forced)` : ''}.`]
        : quota.shortfalls.map((entry) =>
            `${entry.tier[0].toUpperCase()}${entry.tier.slice(1)} short (${entry.actual}/${entry.target}): ${entry.reason}`,
        );

    const now = nowIso();
    const { error } = await db
        .from('analysis_results')
        .update({
            proposals: updatedProposals,
            free_recommendations: recommendations.free,
            paid_recommendations: recommendations.paid,
            vip_recommendations: recommendations.vip,
            verification_notes: notes,
            updated_at: now,
        })
        .eq('id', row._id);
    if (error) throw new Error(`Failed to store ranked split: ${error.message}`);

    return { ranked: split, analysed: picks.length, quota };
}

// --- Admin move / replace without a new AI call ---

export interface AdjustAnalysisInput {
    resultId: string;
    matchId: string;
    action: 'move' | 'replace';
    /** Target tier for `move`. */
    targetTier?: TierName;
}

export interface AdjustAnalysisResult {
    success: boolean;
    action: 'move' | 'replace';
    matchId: string;
    from?: TierName;
    to?: TierName;
    /** Match moved back to make room when the target tier was full. */
    swappedMatchId?: string;
    free: Recommendation[];
    vip: Recommendation[];
    paid: Recommendation[];
}

/** Turn a stored recommendation back into a candidate for fit/forced checks. */
function recommendationCandidate(rec: Recommendation): CandidatePick {
    return {
        matchId: rec.matchId,
        pick: rec.pick ?? rec.suggestedBet ?? '',
        confidence: rec.confidence,
        risk: rec.risk ?? rec.riskLevel ?? 'medium',
        suggestedBet: rec.suggestedBet ?? rec.pick ?? '',
        reasoning: rec.reasoning ?? [],
        sources: rec.sources ?? [],
        homeTeam: rec.homeTeam ?? '',
        awayTeam: rec.awayTeam ?? '',
        league: rec.league ?? '',
        timestamp: rec.timestamp ?? '',
        oddsScore: 0,
        market: rec.market ?? null,
        selection: rec.selection ?? null,
        line: rec.line ?? null,
        pickReason: rec.pickReason ?? rec.suggestedBet ?? '',
        probability: rec.probability,
        edge: rec.edge,
        valueScore: rec.valueScore,
        pickOdds: rec.pickOdds,
        oddsBookmakers: rec.oddsBookmakers,
        oddsFetchedAt: rec.oddsFetchedAt,
        externalPrediction: rec.externalPrediction,
        source: rec.source,
        fitScore: rec.fitScore,
    };
}

function fitOfRecommendation(rec: Recommendation, tier: TierName): number {
    return rec.fitScore ?? candidateFitScore(recommendationCandidate(rec), tier);
}

/** Recompute the forced flag/reason for the tier a pick is placed in. */
function retierRecommendation(rec: Recommendation, tier: TierName): Recommendation {
    const candidate = recommendationCandidate(rec);
    const forced = !passesTierPolicy({ ...candidate, probability: normalizeProbability(candidate) }, tier);
    const next: Recommendation = { ...rec, recommendedType: tier, forced };
    if (forced) next.forcedReason = forcedReasonFor(candidate, tier);
    else delete next.forcedReason;
    return next;
}

function findRecommendation(
    result: AnalysisResult,
    matchId: string,
): { tier: TierName; index: number } | null {
    for (const tier of ['free', 'vip', 'paid'] as const) {
        const list = tier === 'free'
            ? result.freeRecommendations
            : tier === 'vip'
                ? result.vipRecommendations
                : result.paidRecommendations;
        const index = list.findIndex((rec) => rec.matchId === matchId);
        if (index >= 0) return { tier, index };
    }
    return null;
}

function recommendationsFor(result: AnalysisResult): Record<TierName, Recommendation[]> {
    return {
        free: [...result.freeRecommendations],
        vip: [...result.vipRecommendations],
        paid: [...result.paidRecommendations],
    };
}

/** Move a pick to another tier (swapping with the lowest-fit pick when that
 * tier is full) or replace it with the match's next-best candidate. Only the
 * analysis_result row is touched; matches are still published by Approve. */
export async function adjustAnalysisPick(
    db: SupabaseClient,
    input: AdjustAnalysisInput,
): Promise<AdjustAnalysisResult> {
    const result = await getAnalysisResultById(db, input.resultId);
    if (!result) throw new Error('Analysis result not found');
    if (result.status === 'approved') throw new Error('Approved analysis cannot be changed; re-run the analysis instead');

    const found = findRecommendation(result, input.matchId);
    if (!found) throw new Error(`Match ${input.matchId} is not in this analysis split`);

    const recommendations = recommendationsFor(result);
    const sourceTier = found.tier;
    const sourceRecs = recommendations[sourceTier];
    const current = sourceRecs[found.index];
    if (!current) throw new Error(`Match ${input.matchId} is not in this analysis split`);

    let swappedMatchId: string | undefined;
    let targetTier: TierName = sourceTier;

    if (input.action === 'move') {
        if (!input.targetTier || !['free', 'vip', 'paid'].includes(input.targetTier)) {
            throw new Error('A valid target tier is required for a move');
        }
        targetTier = input.targetTier;
        if (targetTier !== sourceTier) {
            const targetRecs = recommendations[targetTier];
            sourceRecs.splice(found.index, 1);
            // Full target: swap with its lowest-fit pick so every tier keeps
            // its exact quota.
            if (targetRecs.length >= exactTierQuotas()[targetTier]) {
                let worstIndex = 0;
                for (let i = 1; i < targetRecs.length; i += 1) {
                    if (fitOfRecommendation(targetRecs[i], targetTier) < fitOfRecommendation(targetRecs[worstIndex], targetTier)) {
                        worstIndex = i;
                    }
                }
                const [swapped] = targetRecs.splice(worstIndex, 1);
                if (swapped) {
                    swappedMatchId = swapped.matchId;
                    sourceRecs.push(retierRecommendation(swapped, sourceTier));
                }
            }
            targetRecs.push(retierRecommendation(current, targetTier));
        }
    } else {
        const anchor = recommendationCandidate(current);
        const currentCandidate = anchor;
        const candidates: CandidatePick[] = [
            currentCandidate,
            ...(current.alternatives ?? []).map((candidate) => candidateFromStored(candidate, anchor)),
        ];
        const currentKey = candidateKey(currentCandidate);
        let best: CandidatePick | null = null;
        let bestScore = Number.NEGATIVE_INFINITY;
        for (const candidate of candidates) {
            if (candidateKey(candidate) === currentKey) continue;
            const score = candidateFitScore(candidate, sourceTier);
            if (best === null || score > bestScore) {
                best = candidate;
                bestScore = score;
            }
        }
        if (!best) throw new Error(`Match ${input.matchId} has no second-best candidate to replace with`);
        const alternatives = candidates.filter((candidate) => !sameCandidate(candidate, best));
        sourceRecs[found.index] = toRecommendation(
            anchor,
            sourceTier,
            best,
            !passesTierPolicy({ ...best, probability: normalizeProbability(best) }, sourceTier),
            passesTierPolicy({ ...best, probability: normalizeProbability(best) }, sourceTier)
                ? undefined
                : forcedReasonFor(best, sourceTier),
            alternatives,
        );
        targetTier = sourceTier;
    }

    const now = nowIso();
    const { error, count } = await db
        .from('analysis_results')
        .update({
            free_recommendations: recommendations.free,
            vip_recommendations: recommendations.vip,
            paid_recommendations: recommendations.paid,
            updated_at: now,
        }, { count: 'exact' })
        .eq('id', result._id);
    if (error || count !== 1) {
        throw new Error(error?.message ?? `expected to update 1 analysis result, updated ${count ?? 0}`);
    }

    return {
        success: true,
        action: input.action,
        matchId: input.matchId,
        from: sourceTier,
        to: targetTier,
        ...(swappedMatchId ? { swappedMatchId } : {}),
        free: recommendations.free,
        vip: recommendations.vip,
        paid: recommendations.paid,
    };
}

// --- Run endpoint entry point ---

/** One "run": process at most CHUNK_SIZE matches; the page repeats this
 * until state === 'complete'. Safe to retry: matches with a stored proposal
 * are excluded from future chunks (unless rerun). Proposals are stored in
 * analysis_results.proposals — matches are only written by the Approve
 * step. */
export interface RunAnalysisOptions {
    minOdds?: number;
    maxOdds?: number;
    positiveEdgeOnly?: boolean;
}

export async function processRunChunk(
    db: SupabaseClient,
    date: string,
    analysisType: 'daily' | 'weekly',
    rerun: boolean,
    maxMatches = MAX_MATCHES,
    options: RunAnalysisOptions = {},
): Promise<RunChunkResult> {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) throw new DeepSeekApiError(500, 'DEEPSEEK_API_KEY is not configured');

    const { start, end } = rangeFor(date, analysisType);
    const arRow = await ensureAnalysisResultRow(db, date, analysisType);
    const storedProposals = arRow.proposals ?? [];
    const storedIds = new Set(storedProposals.map((p) => p.matchId));
    const storedValid = rerun ? 0 : storedProposals.filter((proposal) => !proposal.noPick).length;

    const candidates = await getCandidateMatches(db, start, end);
    // Extend the pool (same dates, trending first) up to the hard cap when the
    // requested window cannot even reach the total quota.
    const window = candidates.matches.slice(0, maxMatches);
    const pendingInWindow = window.filter((m) => rerun || !storedIds.has(m.id)).length;
    const canReachQuota = storedValid + pendingInWindow >= TOTAL_QUOTA;
    const desired = canReachQuota ? maxMatches : Math.max(maxMatches, MAX_MATCHES_LIMIT);
    const limited = candidates.matches.slice(0, desired);
    const poolSize = Math.min(candidates.matches.length, MAX_MATCHES_LIMIT);
    const errors: string[] = [];

    // A rerun redoes the matches; a normal run skips ones already analysed.
    const toDo = limited.filter((m) => rerun || !storedIds.has(m.id));
    const skipped = rerun ? 0 : limited.filter((m) => storedIds.has(m.id)).length;

    let processedCount = 0;
    let deepseekCalls = 0;
    let noPicks: NoPickEntry[] = [];
    if (toDo.length > 0) {
        const chunk = toDo.slice(0, CHUNK_SIZE);
        const chunkResult = await processChunk(db, chunk, apiKey, errors);
        deepseekCalls = chunkResult.calls;
        noPicks = chunkResult.noPicks;
        // Store the proposals while the run is in progress; matches are
        // untouched — the Approve step publishes them.
        await saveProposals(db, arRow._id, chunkResult.proposals);
        processedCount = chunk.length;
    }

    const { data } = await db
        .from('analysis_results')
        .select('proposals')
        .eq('id', arRow._id)
        .single();
    const analysed = ((data?.proposals as StoredProposal[] | null) ?? [])
        .filter((proposal) => !proposal.noPick)
        .length;

    const base = {
        total: limited.length,
        analysed,
        errors,
        noPicks,
        excludedStarted: candidates.excludedStarted,
        skipped,
        deepseekCalls,
    };
    if (toDo.length === 0 || processedCount === 0) {
        const complete = await maybeCompleteRanking(db, date, analysisType, options, poolSize);
        return { state: 'complete', ...base, complete };
    }
    return { state: 'running', ...base };
}

export { DeepSeekApiError };
