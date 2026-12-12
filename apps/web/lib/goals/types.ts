/** Shared types for the Goals Predictor (web admin only). */

export type GoalVenue = 'home' | 'away';
export type GoalTrend = 'up' | 'down' | 'flat';
export type GoalConfidence = 'low' | 'medium' | 'high';
export type GoalRisk = 'low' | 'medium' | 'high';
export type GoalMarket = 'correct_score' | 'total_goals';
export type GoalHeadline = 'correct_score' | 'over_under';

/** One finished match from a team's recent home or away sequence. */
export interface TeamRecentMatch {
    fixtureId: number;
    date: string;
    leagueId: number;
    league: string;
    opponentId: number | null;
    opponent: string;
    venue: GoalVenue;
    goalsFor: number;
    goalsAgainst: number;
    result: 'W' | 'D' | 'L';
    score: string;
    /** True when the row was estimated from form + goal averages rather than
     * an exact fixture sequence. */
    estimated?: boolean;
}

/** Result of loading a team's recent venue results (API + 24h cache). */
export interface TeamRecentResults {
    teamId: number;
    venue: GoalVenue;
    scope: string;
    matches: TeamRecentMatch[];
    /** True when at least five qualifying matches were found. */
    complete: boolean;
    found: number;
    requested: number;
    source: 'cache' | 'api' | 'predictions' | 'gemini' | 'openrouter' | 'none';
    apiRequests: number;
    /** Fields the prediction payload did not report (cheap source only). */
    missingFields?: string[];
    /** Set when the `last` parameter was blocked and a fallback was used. */
    planFallback?: string;
    /** Set when the API could not supply the sequence. */
    error?: string;
    /** Set when the budget guard stopped the request. */
    budgetStopped?: string;
    /** True when the provider/gateway refused the attempt; stop the run. */
    refused?: boolean;
}

export interface ScoreProbability {
    score: string;
    home: number;
    away: number;
    probability: number;
}

export interface OverUnderProbability {
    line: number;
    over: number;
    under: number;
}

/** Pickable candidate produced by the deterministic model. */
export interface GoalPick {
    market: GoalMarket;
    selection: string;
    line: number | null;
    pick: string;
    probability: number;
    confidence: GoalConfidence;
    /** 0-100 value written to matches.ai_prediction.confidence. */
    confidenceScore: number;
}

export interface TeamFormSummary {
    teamId: number;
    venue: GoalVenue;
    found: number;
    requested: number;
    goalsForAvg: number;
    goalsAgainstAvg: number;
    weightedGoalsFor: number;
    weightedGoalsAgainst: number;
    trend: GoalTrend;
    trendDetail: string;
    sequence: string[];
}

export interface GoalsModelOutput {
    home: TeamFormSummary;
    away: TeamFormSummary;
    leagueAverageGoals: number;
    lambdaHome: number;
    lambdaAway: number;
    topScores: ScoreProbability[];
    overUnder: OverUnderProbability[];
    picks: {
        correctScore: GoalPick;
        overUnder: GoalPick;
    };
    /** Dixon-Coles low-score dependency used for the grid. */
    dixonColesRho: number;
    /** Deterministic explanation lines (used when AI is off or fails). */
    reasoning: string[];
}

export interface GoalAiExplanation {
    /** True only when a valid model candidate was chosen by the AI. */
    used: boolean;
    fallback: boolean;
    error?: string;
    bestCorrectScore?: string;
    bestOverUnder?: { line: number; selection: 'over' | 'under' };
    reasoning: string[];
    risk: GoalRisk;
    model?: string;
}

/** Stored picks column of goal_predictions. */
export interface GoalStoredPicks {
    headline: GoalHeadline;
    correctScore: GoalPick;
    overUnder: GoalPick;
}

export interface GoalPrediction {
    id: string;
    matchId: string;
    externalId: string;
    homeLast5: TeamRecentMatch[];
    awayLast5: TeamRecentMatch[];
    model: GoalsModelOutput;
    picks: GoalStoredPicks;
    ai: GoalAiExplanation | null;
    status: 'draft' | 'published';
    tier: 'free' | 'paid' | 'vip' | null;
    createdAt: string;
    publishedAt: string | null;
}

/** A fixture the admin can select on the Goals Predictor page. */
export interface GoalFixture {
    id: string;
    externalId: string;
    fixtureId: number;
    homeTeam: string;
    awayTeam: string;
    league: string;
    kickoff: string;
    status: string;
    homeLogo?: string;
    awayLogo?: string;
    leagueLogo?: string;
    homeTeamId: number | null;
    awayTeamId: number | null;
    leagueId: number | null;
    tier: string | null;
    hasPrediction: boolean;
    predictionSource?: string;
}

/** A result card returned by the run endpoint. */
export interface GoalPredictionCard {
    fixture: GoalFixture;
    prediction: GoalPrediction | null;
    error?: string;
    /** Which sequence source produced the card. */
    sequenceSource?: 'predictions' | 'exact' | 'gemini' | 'openrouter' | 'cache' | 'mixed' | 'none';
    /** Prediction fields that were unavailable (shown in the admin card). */
    missingFields?: string[];
    /** True when Gemini web-search grounding filled missing team form. */
    usedGeminiFallback?: boolean;
    /** True when OpenRouter web-search filled missing team form. */
    usedOpenRouterFallback?: boolean;
    /** Which AI provider produced the fallback, when any. */
    fallbackProvider?: 'gemini' | 'openrouter';
    /** Human-readable fallback note for the UI. */
    fallbackNote?: string;
}

export interface GoalsRunResult {
    cards: GoalPredictionCard[];
    apiRequestsUsed: number;
    /** Upper bound of API requests this run could spend. */
    requestEstimate: number;
    /** Primary sequence source used for the run. */
    sequenceSource: 'predictions' | 'exact' | 'gemini' | 'openrouter' | 'cache' | 'mixed';
    remaining: number | null;
    budgetStopped: string | null;
    errors: string[];
}
