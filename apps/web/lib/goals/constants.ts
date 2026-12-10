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
