/**
 * Optional AI explanation for the Goals Predictor.
 *
 * The model does all of the maths. The AI receives only the computed numbers
 * and both five-goal sequences, and may only choose one of the model's
 * correct-score candidates and one of its over/under candidates. Any error,
 * invalid JSON, out-of-range choice or missing key returns a fallback result;
 * the deterministic picks are always available.
 */

import type { GoalAiExplanation, GoalRisk, GoalsModelOutput, TeamRecentMatch } from './types';

const DEEPSEEK_API_URL = 'https://api.deepseek.com/v1/chat/completions';
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat';

export interface GoalAiInput {
    homeTeam: string;
    awayTeam: string;
    league: string;
    model: GoalsModelOutput;
    homeLast5: readonly TeamRecentMatch[];
    awayLast5: readonly TeamRecentMatch[];
}

export interface GoalAiDeps {
    /** Test seam: return the parsed JSON object from the model. */
    call?: (systemPrompt: string, userPrompt: string) => Promise<unknown>;
    model?: string;
}

function getModelName(deps: GoalAiDeps): string {
    const configured = deps.model ?? process.env.DEEPSEEK_MODEL;
    return configured && configured.trim().length > 0 ? configured.trim() : DEFAULT_DEEPSEEK_MODEL;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

interface CandidateSet {
    scores: readonly string[];
    lines: readonly number[];
}

/** Validate the strict AI response against the model candidates. */
export function validateGoalAiResponse(raw: unknown, candidates: CandidateSet): GoalAiExplanation {
    if (!isRecord(raw)) {
        return {
            used: false,
            fallback: true,
            error: 'AI response is not a JSON object',
            reasoning: [],
            risk: 'medium',
        };
    }

    const bestCorrectScore = typeof raw.bestCorrectScore === 'string' ? raw.bestCorrectScore.trim() : '';
    const overUnder = isRecord(raw.bestOverUnder) ? raw.bestOverUnder : null;
    const line = overUnder && typeof overUnder.line === 'number' ? overUnder.line : null;
    const selection = overUnder && typeof overUnder.selection === 'string'
        ? overUnder.selection.trim().toLowerCase()
        : '';
    const reasoning = stringArray(raw.reasoning);
    const risk = raw.risk;

    const errors: string[] = [];
    if (!candidates.scores.includes(bestCorrectScore)) {
        errors.push('bestCorrectScore is not one of the model candidates');
    }
    if (line === null || !candidates.lines.includes(line)) {
        errors.push('bestOverUnder.line is not one of the model lines');
    }
    if (selection !== 'over' && selection !== 'under') {
        errors.push('bestOverUnder.selection must be "over" or "under"');
    }
    if (reasoning.length !== 3) {
        errors.push('reasoning must contain exactly 3 short lines');
    }
    if (risk !== 'low' && risk !== 'medium' && risk !== 'high') {
        errors.push('risk must be "low", "medium" or "high"');
    }

    if (errors.length > 0 || line === null || (selection !== 'over' && selection !== 'under')) {
        return {
            used: false,
            fallback: true,
            error: `AI response rejected: ${errors.join('; ')}`,
            reasoning: [],
            risk: 'medium',
        };
    }

    const safeRisk: GoalRisk = risk === 'low' || risk === 'high' ? risk : 'medium';

    return {
        used: true,
        fallback: false,
        bestCorrectScore,
        bestOverUnder: { line, selection },
        reasoning: reasoning.slice(0, 3),
        risk: safeRisk,
    };
}

const SYSTEM_PROMPT = `You are a football analyst explaining a deterministic correct-score model.
You receive ONLY computed numbers and both teams' last five venue results. Do not invent data and do not change the maths.
Choose the single best correct score from the supplied candidates and the single best over/under pick from the supplied lines.
Return ONLY valid JSON with exactly this shape:
{"bestCorrectScore":"2-1","bestOverUnder":{"line":2.5,"selection":"under"},"reasoning":["line 1","line 2","line 3"],"risk":"low"}
Rules:
- bestCorrectScore MUST be one of candidateScores.
- bestOverUnder.line MUST be one of candidateLines and selection MUST be "over" or "under".
- reasoning MUST be exactly 3 short sentences.
- risk MUST be "low", "medium" or "high".
- Never mention odds, injuries, lineups or facts that were not supplied.`;

function buildUserPrompt(input: GoalAiInput): string {
    const payload = {
        homeTeam: input.homeTeam,
        awayTeam: input.awayTeam,
        league: input.league,
        homeLast5: input.homeLast5.map((match) => ({
            date: match.date,
            venue: match.venue,
            opponent: match.opponent,
            score: match.score,
            result: match.result,
            goalsFor: match.goalsFor,
            goalsAgainst: match.goalsAgainst,
            competition: match.league,
        })),
        awayLast5: input.awayLast5.map((match) => ({
            date: match.date,
            venue: match.venue,
            opponent: match.opponent,
            score: match.score,
            result: match.result,
            goalsFor: match.goalsFor,
            goalsAgainst: match.goalsAgainst,
            competition: match.league,
        })),
        homeForm: {
            found: input.model.home.found,
            weightedGoalsFor: input.model.home.weightedGoalsFor,
            weightedGoalsAgainst: input.model.home.weightedGoalsAgainst,
            trend: input.model.home.trend,
        },
        awayForm: {
            found: input.model.away.found,
            weightedGoalsFor: input.model.away.weightedGoalsFor,
            weightedGoalsAgainst: input.model.away.weightedGoalsAgainst,
            trend: input.model.away.trend,
        },
        lambdaHome: input.model.lambdaHome,
        lambdaAway: input.model.lambdaAway,
        candidateScores: input.model.topScores.map((score) => score.score),
        candidateLines: input.model.overUnder.map((entry) => entry.line),
        overUnderProbabilities: input.model.overUnder,
        deterministicPicks: input.model.picks,
    };
    return JSON.stringify(payload);
}

interface DeepSeekResponse {
    choices?: Array<{ message?: { content?: string } }>;
}

async function defaultCall(systemPrompt: string, userPrompt: string, model: string): Promise<unknown> {
    const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) throw new Error('DEEPSEEK_API_KEY is not configured');

    let res: Response;
    try {
        res = await fetch(DEEPSEEK_API_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt },
                ],
                temperature: 0.2,
                max_tokens: 600,
                response_format: { type: 'json_object' },
            }),
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : 'network error';
        throw new Error(`Failed to reach DeepSeek: ${reason}`);
    }
    if (!res.ok) {
        throw new Error(`DeepSeek API returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as DeepSeekResponse;
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error('DeepSeek returned an empty response');
    return JSON.parse(content) as unknown;
}

/**
 * Ask the AI to choose among the deterministic candidates. Never throws: any
 * failure becomes a fallback result with a visible reason.
 */
export async function explainGoalsPrediction(
    input: GoalAiInput,
    deps: GoalAiDeps = {},
): Promise<GoalAiExplanation> {
    const modelName = getModelName(deps);
    const candidates: CandidateSet = {
        scores: input.model.topScores.map((score) => score.score),
        lines: input.model.overUnder.map((entry) => entry.line),
    };

    if (!deps.call && !process.env.DEEPSEEK_API_KEY?.trim()) {
        return {
            used: false,
            fallback: true,
            error: 'DEEPSEEK_API_KEY is not configured; using deterministic picks.',
            reasoning: [],
            risk: 'medium',
        };
    }

    try {
        const call = deps.call ?? ((system, user) => defaultCall(system, user, modelName));
        const raw = await call(SYSTEM_PROMPT, buildUserPrompt(input));
        const validated = validateGoalAiResponse(raw, candidates);
        return { ...validated, model: modelName };
    } catch (error) {
        return {
            used: false,
            fallback: true,
            error: error instanceof Error ? error.message : 'AI explanation failed',
            reasoning: [],
            risk: 'medium',
            model: modelName,
        };
    }
}
