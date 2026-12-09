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

/** Prediction percentages/advice/form extracted from the /predictions response. */
export interface ApiFixturePrediction {
    /** Graded percentages (0-100), as returned by the API. */
    percent?: { home?: number; draw?: number; away?: number };
    /** API advice string (e.g. "Combo Winner : X and Over 2.5 goals"). */
    advice?: string;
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
        percent?: { home?: string; draw?: string; away?: string };
    };
    teams?: {
        home?: RawTeamPrediction;
        away?: RawTeamPrediction;
    };
}

/** Fetch the API prediction for one fixture. Never throws: failures come
 * back as { ok: false, error } so runs can collect per-fixture errors. */
export async function fetchFixturePrediction(
    fixtureId: number,
    feature: ApiFootballFeature = 'analysis',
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
            form: {
                home: formHome && formHome.length > 0 ? formHome : undefined,
                away: formAway && formAway.length > 0 ? formAway : undefined,
            },
            leagueGoals,
        },
    };
}
