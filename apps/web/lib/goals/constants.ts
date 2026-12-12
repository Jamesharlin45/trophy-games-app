/**
 * Client-safe Goals Predictor constants.
 *
 * This module must not import the data-access layer: the admin page reads
 * these values to render the selection counter and the API request estimate.
 */

/** Hard cap on the number of fixtures a single run may process. */
export const MAX_MATCHES_PER_RUN = 3;
/** Matches requested per team sequence. */
export const REQUESTED_RECENT_MATCHES = 5;
/** Cheap default: one `/predictions?fixture=` request per match. */
export const REQUESTS_PER_MATCH_ESTIMATE = 1;
/** Optional exact mode: one fixtures request per team (home + away). */
export const EXACT_REQUESTS_PER_MATCH_ESTIMATE = 2;
/** Worst case for a run. The cheap source is the default; exact mode is opt-in. */
export const MAX_REQUESTS_PER_MATCH_ESTIMATE = EXACT_REQUESTS_PER_MATCH_ESTIMATE;
/** Never start another API-Football request below this many remaining. */
export const MIN_API_REQUESTS_REMAINING = 15;

/** Default Gemini model for grounded team-form fallback + explanation. */
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
/** Gemini request timeout (ms). */
export const GEMINI_TIMEOUT_MS = 15000;
/** Cache TTL for Gemini-fetched team form (24h). */
export const GEMINI_FORM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Default OpenRouter model for grounded team-form fallback + explanation. */
export const DEFAULT_OPENROUTER_MODEL = 'meta-llama/llama-3.3-70b-instruct:free';
/** OpenRouter request timeout (ms). */
export const OPENROUTER_TIMEOUT_MS = 20000;
/** Cache TTL for OpenRouter-fetched team form (24h). */
export const OPENROUTER_FORM_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
