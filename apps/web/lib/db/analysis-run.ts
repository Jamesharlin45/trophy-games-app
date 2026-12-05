// Reworked "Run Analysis": analyse stored Supabase matches for the selected
// date (daily) or week (weekly) with DeepSeek web search.
//
// - No football APIs are called in this flow.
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
import { mapAnalysisResult, type AnalysisResult, type AnalysisResultRow, type Recommendation, type StoredProposal } from './analysis';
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
import { fetchAndResolvePickOdds, getPreferredBookmakerId, budgetAllowsRequest } from '../api-football-odds';

// --- Tier split constants (top of this file) ---
export const FREE_COUNT = 3;
export const VIP_COUNT = 3;
export const PAID_COUNT = 4;
export const MIN_TIP_CONFIDENCE = 55;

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
export const MAX_MATCHES = 10;
// Hard cap for the user-supplied "Matches to analyse" page value (1..30).
export const MAX_MATCHES_LIMIT = 30;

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

export interface CandidateBet {
    market: PickMarket;
    selection: string;
    line: number | null;
    probability: number; // 0-100
    reasoning: string[];
    pick: string;
}

export interface PerMatchResult {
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
    complete?: { ranked: TierSplit; analysed: number };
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

function buildAnalystUserPrompt(row: MatchRow, oddsContext?: string): string {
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

function buildVerifierUserPrompt(row: MatchRow, analystPick: PerMatchResult): string {
    return `Verify the analyst's pick for the match.\nMatch: ${row.home_team} vs ${row.away_team} (id: ${row.id}, league: ${row.league}, timestamp: ${row.kickoff})\nAnalyst output (JSON, including its market and sources): ${JSON.stringify(pickToJson(analystPick))}\n\nAllowed markets and selections (ONLY these): ${marketMenuText()}\n\nKeep, adjust or replace the market with a safer gradeable one. Return ONLY the JSON object with the same shape as the analyst output.`;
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

function proposalFromPick(pick: PerMatchResult): StoredProposal {
    return {
        matchId: pick.matchId,
        pick: pick.pick,
        confidence: pick.confidence,
        risk: pick.risk,
        suggestedBet: pick.suggestedBet,
        reasoning: pick.reasoning,
        sources: pick.sources.slice(0, MAX_SOURCES_PER_PICK),
        homeTeam: pick.homeTeam,
        awayTeam: pick.awayTeam,
        league: pick.league,
        timestamp: pick.timestamp,
        oddsScore: pick.oddsScore,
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

function pickFromProposal(proposal: StoredProposal): PerMatchResult {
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
): Promise<ParsedPickOutcome> {
    const correction = previousErrors && previousErrors.length > 0
        ? `\n\nYour previous answer was rejected: ${previousErrors.join('; ')}. Return a valid JSON object with an allowed market/selection, a numeric line where required and 3-5 reasoning points, or {"pick":"No pick"} only when no market is supported.`
        : '';
    const out = await callDeepSeek(SYSTEM_PROMPT_ANALYST, `${buildAnalystUserPrompt(row, oddsContext)}${correction}`, apiKey, {
        search: true,
        maxTokens: ANALYST_MAX_TOKENS,
    });
    return parseAnalystPick(out.content, row);
}

async function callVerifier(
    row: MatchRow,
    analystPick: PerMatchResult,
    apiKey: string,
): Promise<ParsedPickOutcome> {
    const out = await callDeepSeek(
        SYSTEM_PROMPT_VERIFIER,
        buildVerifierUserPrompt(row, analystPick),
        apiKey,
        { search: false, maxTokens: VERIFIER_MAX_TOKENS },
    );
    return parseVerifierPick(out.content, analystPick);
}

interface MatchAnalysis {
    proposal: StoredProposal;
    calls: number;
    noPick?: NoPickEntry;
}

async function analyseMatch(row: MatchRow, apiKey: string): Promise<MatchAnalysis> {
    let calls = 0;
    const fixtureId = Number((row.external_id ?? '').replace(/^af-/, ''));
    const preferredBookmakerId = getPreferredBookmakerId();
    let oddsContext: string | undefined;
    let prefetchedOdds: { pickOdds: number | null; oddsBookmakers: number; oddsFetchedAt: string; marketOdds1x2?: { home: number; away: number; draw: number } | null } | null = null;

    // Fetch real bookmaker odds once per match (budget-guarded, cached 3h) to give analyst value context.
    if (Number.isFinite(fixtureId) && fixtureId > 0 && budgetAllowsRequest()) {
        try {
            // Prefetch by resolving a common market to warm cache and get 1x2 context
            prefetchedOdds = await fetchAndResolvePickOdds(fixtureId, '1x2', 'home', null, preferredBookmakerId);
            if (prefetchedOdds.marketOdds1x2) {
                oddsContext = JSON.stringify(prefetchedOdds.marketOdds1x2);
            }
        } catch {
            // odds not available - proceed without
        }
    }

    // Analyst: web search ON. Structured validation; retry invalid output
    // once, then record "no pick" instead of defaulting to Home Win.
    let analyst = await callAnalyst(row, apiKey, undefined, oddsContext);
    calls += 1;
    if (analyst.status === 'invalid') {
        analyst = await callAnalyst(row, apiKey, analyst.errors, oddsContext);
        calls += 1;
    }
    if (analyst.status === 'invalid') {
        const reason = `invalid analyst output after retry: ${analyst.errors.join('; ')}`;
        return { proposal: noPickProposal(row, reason), calls, noPick: { matchId: row.id, reason } };
    }
    if (analyst.status === 'no_pick') {
        return {
            proposal: noPickProposal(row, analyst.reason),
            calls,
            noPick: { matchId: row.id, reason: analyst.reason },
        };
    }

    const analystPick = analyst.pick;

    // Verifier: web search OFF, analyst JSON + sources as input. It may
    // replace the market with a safer one; invalid output is retried once,
    // then the analyst's valid pick is kept.
    let verifier = await callVerifier(row, analystPick, apiKey);
    calls += 1;
    if (verifier.status === 'invalid') {
        verifier = await callVerifier(row, analystPick, apiKey);
        calls += 1;
    }
    let finalPick = analystPick;
    if (verifier.status === 'valid') {
        finalPick = verifier.pick;
    } else if (verifier.status === 'no_pick') {
        return {
            proposal: noPickProposal(row, verifier.reason),
            calls,
            noPick: { matchId: row.id, reason: verifier.reason },
        };
    }

    // Resolve real bookmaker odds for the chosen pick (cached, at most 1 request per match).
    if (Number.isFinite(fixtureId) && fixtureId > 0 && finalPick.market && finalPick.selection) {
        try {
            const odds = await fetchAndResolvePickOdds(fixtureId, finalPick.market as PickMarket, finalPick.selection, finalPick.line, preferredBookmakerId);
            const probability = normalizeProbability(finalPick);
            finalPick = {
                ...finalPick,
                pickOdds: odds.pickOdds,
                oddsBookmakers: odds.oddsBookmakers,
                oddsFetchedAt: odds.oddsFetchedAt,
                edge: computeEdge(probability, odds.pickOdds),
                valueScore: computeValueScore(probability, odds.pickOdds),
            };
        } catch {
            // odds not available - keep nulls
            const probability = normalizeProbability(finalPick);
            finalPick = { ...finalPick, pickOdds: null, oddsBookmakers: 0, oddsFetchedAt: null, edge: null, valueScore: null, probability };
        }
    } else {
        const probability = normalizeProbability(finalPick);
        finalPick = { ...finalPick, probability, pickOdds: null, oddsBookmakers: 0, oddsFetchedAt: null, edge: null, valueScore: null };
    }

    return { proposal: proposalFromPick(finalPick), calls };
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
                const result = await analyseMatch(matches[idx], apiKey);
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

/** In-code ranking (deterministic): sort by confidence desc, ties lower
 * risk first then higher odds; assign tiers greedily with a soft diversity
 * rule — Free up to FREE_COUNT, then VIP up to VIP_COUNT, then Paid up to
 * PAID_COUNT. Picks below MIN_TIP_CONFIDENCE get no tier and stay
 * unassigned; when fewer than 10 qualify the tiers are still filled in
 * Free → VIP → Paid order. */
export function rankPicksInCode(picks: PerMatchResult[], options: RunAnalysisOptions = {}): TierSplit {
    const out: TierSplit = { free: [], vip: [], paid: [] };
    const used = new Set<string>();
    const tierBudgets: Array<[TierName, number]> = [
        ['free', FREE_COUNT],
        ['vip', VIP_COUNT],
        ['paid', PAID_COUNT],
    ];
    for (const [tier, budget] of tierBudgets) {
        const pool = picks.filter((p) => !used.has(p.matchId));
        const ranked = rankPicksForTier(pool, tier, options);
        const chosen = selectDiverse(
            ranked,
            budget,
            (pick) => pickMarketKeyOf(pick.market),
            (pick) => normalizeProbability(pick),
            DIVERSITY_MAX_SHARE,
        );
        for (const pick of chosen) {
            used.add(pick.matchId);
            out[tier].push(pick.matchId);
        }
    }
    return out;
}

function toRecommendation(p: PerMatchResult, tier: Tier): Recommendation {
    return {
        matchId: p.matchId,
        homeTeam: p.homeTeam,
        awayTeam: p.awayTeam,
        league: p.league,
        timestamp: p.timestamp,
        recommendedType: tier,
        confidence: p.confidence,
        reasoning: p.reasoning,
        suggestedBet: p.suggestedBet,
        riskLevel: p.risk,
        risk: p.risk,
        sources: p.sources,
        pick: p.pick,
        ...(p.market ? { market: p.market } : {}),
        ...(p.selection ? { selection: p.selection } : {}),
        line: p.line,
        pickReason: p.pickReason,
        ...(p.probability !== undefined ? { probability: p.probability } : {}),
        ...(p.edge !== undefined ? { edge: p.edge } : {}),
        ...(p.valueScore !== undefined ? { valueScore: p.valueScore } : {}),
        ...(p.pickOdds !== undefined ? { pickOdds: p.pickOdds } : {}),
        ...(p.oddsBookmakers !== undefined ? { oddsBookmakers: p.oddsBookmakers } : {}),
        ...(p.oddsFetchedAt !== undefined ? { oddsFetchedAt: p.oddsFetchedAt } : {}),
    };
}

function pickById(picks: PerMatchResult[], matchId: string): PerMatchResult {
    const pick = picks.find((p) => p.matchId === matchId);
    if (!pick) throw new Error(`Ranked pick not found: ${matchId}`);
    return pick;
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

async function maybeCompleteRanking(
    db: SupabaseClient,
    date: string,
    analysisType: 'daily' | 'weekly',
    options: RunAnalysisOptions = {},
): Promise<{ ranked: TierSplit; analysed: number }> {
    const row = await ensureAnalysisResultRow(db, date, analysisType);
    const { data } = await db
        .from('analysis_results')
        .select('proposals')
        .eq('id', row._id)
        .single();
    const picks = ((data?.proposals as StoredProposal[] | null) ?? [])
        .filter((proposal) => !proposal.noPick)
        .map(pickFromProposal);

    const split: TierSplit = picks.length > 0 ? rankPicksInCode(picks, options) : { free: [], vip: [], paid: [] };

    const now = nowIso();
    const { error } = await db
        .from('analysis_results')
        .update({
            free_recommendations: split.free.map((id) => toRecommendation(pickById(picks, id), 'free')),
            paid_recommendations: split.paid.map((id) => toRecommendation(pickById(picks, id), 'paid')),
            vip_recommendations: split.vip.map((id) => toRecommendation(pickById(picks, id), 'vip')),
            updated_at: now,
        })
        .eq('id', row._id);
    if (error) throw new Error(`Failed to store ranked split: ${error.message}`);

    return { ranked: split, analysed: picks.length };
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
    const storedIds = new Set((arRow.proposals ?? []).map((p) => p.matchId));

    const candidates = await getCandidateMatches(db, start, end);
    const limited = candidates.matches.slice(0, maxMatches);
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
        const complete = await maybeCompleteRanking(db, date, analysisType, options);
        return { state: 'complete', ...base, complete };
    }
    return { state: 'running', ...base };
}

export { DeepSeekApiError };
