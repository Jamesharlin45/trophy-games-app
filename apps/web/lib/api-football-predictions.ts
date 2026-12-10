/**
 * API-Football predictions helper.
 *
 * All requests go through the central gateway (`lib/api-football-hub.ts`),
 * which enforces the daily cap, feature share, suspension pause and the
 * 12-hour `api_cache` entry for a fixture prediction.
 *
 * The predictions object carries the graded percentages (percent.home /
 * draw / away), advice, recent form and each team's season goal averages.
 */

import { API_CACHE_TTL, BudgetExhausted, hubGet, type ApiFootballFeature } from './api-football-hub';
import type { ApiFootballEnvelope } from './api-football-parse';
import type { SupabaseClient } from '@supabase/supabase-js';

/** Prediction percentages/advice/form extracted from the /predictions response. */
export interface ApiFixturePrediction {
    /** Graded percentages (0-100), as returned by the API. */
    percent?: { home?: number; draw?: number; away?: number };
    /** API advice string (e.g. "Combo Winner : X and Over 2.5 goals"). */
    advice?: string;
    /** API under/over verdict, e.g. "-3.5" (under) or "+2.5" (over). */
    underOver?: string;
    /** Expected goals for each side, as returned by the API. */
    expectedGoals?: { home?: number; away?: number };
    /** Recent form labels (e.g. "WLL") for the home/away team. */
    form?: { home?: string; away?: string };
    /** Season league goal averages per team, used by the cheap Goals source. */
    leagueGoals?: {
        home?: { for?: number; against?: number };
        away?: { for?: number; against?: number };
    };
}

export interface ApiFixturePredictionResult {
    ok: boolean;
    prediction?: ApiFixturePrediction;
    error?: string;
    /** True when the gateway refused the request (cap/pause/kill switch). */
    budgetStopped?: boolean;
}

function parsePercent(value: unknown): number | undefined {
    if (typeof value !== 'string') return undefined;
    const num = Number(value.replace(/%/g, '').trim());
    return Number.isFinite(num) ? num : undefined;
}

function parseNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string') {
        const num = Number(value.trim());
        return Number.isFinite(num) ? num : undefined;
    }
    return undefined;
}

interface RawTeamPrediction {
    last_5?: { form?: string };
    league?: {
        goals?: {
            for?: { total?: number; average?: number };
            against?: { total?: number; average?: number };
        };
    };
}

interface RawPredictionEntry {
    predictions?: {
        winner?: { name?: string };
        advice?: string;
        under_over?: string | null;
        goals?: { home?: string | number | null; away?: string | number | null };
        percent?: { home?: string; draw?: string; away?: string };
    };
    teams?: {
        home?: RawTeamPrediction;
        away?: RawTeamPrediction;
    };
}

function expectedGoals(value: string | number | null | undefined): number | undefined {
    return parseNumber(value);
}

/** One honest evidence line for the analyst prompts. Empty when the API has
 * no usable prediction, so a prompt never gains an empty bullet. */
export function externalPredictionSummary(
    prediction: ApiFixturePrediction | null | undefined,
): string {
    if (!prediction) return '';
    const parts: string[] = [];
    const advice = prediction.advice?.trim();
    if (advice) parts.push(`advice ${advice}`);
    const percent = prediction.percent;
    if (percent && (
        typeof percent.home === 'number'
        || typeof percent.draw === 'number'
        || typeof percent.away === 'number'
    )) {
        const show = (value: number | undefined): string => typeof value === 'number' ? `${value}%` : '—';
        parts.push(`home ${show(percent.home)} / draw ${show(percent.draw)} / away ${show(percent.away)}`);
    }
    const underOver = prediction.underOver?.trim();
    if (underOver) {
        const match = underOver.match(/^([+-])\s*(\d+(?:\.\d+)?)$/);
        parts.push(match
            ? `${match[1] === '+' ? 'over' : 'under'} ${match[2]} goals`
            : `under/over ${underOver}`);
    }
    const goals = prediction.expectedGoals;
    if (goals && (typeof goals.home === 'number' || typeof goals.away === 'number')) {
        const show = (value: number | undefined): string => typeof value === 'number' ? value.toFixed(1) : '—';
        parts.push(`expected goals ${show(goals.home)}-${show(goals.away)}`);
    }
    return parts.length > 0 ? `API-Football says: ${parts.join('; ')}`.replace(/\s+/g, ' ') : '';
}

/** One evidence line for the analyst prompts. Empty when there is no usable
 * prediction so the prompt never gains an empty bullet. */
export function externalEvidenceLine(
    prediction: ApiFixturePrediction | null | undefined,
): string {
    const summary = externalPredictionSummary(prediction);
    return summary === '' ? '' : `externalData: ${summary}`;
}

/** Fetch the API prediction for one fixture. Never throws: failures come
 * back as { ok: false, error } so runs can collect per-fixture errors. */
export interface PredictionFetchOptions {
    /** Injected for tests; production lets the gateway create its client. */
    db?: SupabaseClient | null;
    now?: Date;
}

export async function fetchFixturePrediction(
    fixtureId: number,
    feature: ApiFootballFeature = 'analysis',
    options: PredictionFetchOptions = {},
): Promise<ApiFixturePredictionResult> {
    let body: ApiFootballEnvelope<RawPredictionEntry>;
    try {
        const result = await hubGet<RawPredictionEntry>({
            feature,
            endpoint: 'predictions',
            query: { fixture: fixtureId },
            cache: {
                key: `predictions:fixture:${fixtureId}`,
                ttlMs: API_CACHE_TTL.predictions,
            },
            ...(options.db !== undefined ? { db: options.db } : {}),
            ...(options.now !== undefined ? { now: options.now } : {}),
        });
        body = result.body;
    } catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : 'API-Football request failed',
            ...(error instanceof BudgetExhausted ? { budgetStopped: true } : {}),
        };
    }

    const entry = body.response?.[0];
    const pred = entry?.predictions;
    if (!pred) return { ok: true, prediction: {} };

    const formHome = entry?.teams?.home?.last_5?.form?.trim();
    const formAway = entry?.teams?.away?.last_5?.form?.trim();
    const homeGoals = entry?.teams?.home?.league?.goals;
    const awayGoals = entry?.teams?.away?.league?.goals;
    const leagueGoals = {
        home: {
            for: parseNumber(homeGoals?.for?.average),
            against: parseNumber(homeGoals?.against?.average),
        },
        away: {
            for: parseNumber(awayGoals?.for?.average),
            against: parseNumber(awayGoals?.against?.average),
        },
    };

    return {
        ok: true,
        prediction: {
            percent: {
                home: parsePercent(pred.percent?.home),
                draw: parsePercent(pred.percent?.draw),
                away: parsePercent(pred.percent?.away),
            },
            advice: typeof pred.advice === 'string' ? pred.advice.trim() : undefined,
            underOver: typeof pred.under_over === 'string' && pred.under_over.trim() !== ''
                ? pred.under_over.trim()
                : undefined,
            expectedGoals: {
                home: expectedGoals(pred.goals?.home),
                away: expectedGoals(pred.goals?.away),
            },
            form: {
                home: formHome && formHome.length > 0 ? formHome : undefined,
                away: formAway && formAway.length > 0 ? formAway : undefined,
            },
            leagueGoals,
        },
    };
}
