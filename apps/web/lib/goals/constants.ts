/**
 * Client-safe Goals Predictor constants.
 *
 * This module must not import the data-access layer: the admin page reads
 * these values to render the selection counter and the API request estimate.
 */

/** Hard cap on the number of fixtures a single run may process. */
export const MAX_MATCHES_PER_RUN = 10;
/** Matches requested per team sequence. */
export const REQUESTED_RECENT_MATCHES = 5;
/** Initial estimate: one request per team (home + away) per match. */
export const REQUESTS_PER_MATCH_ESTIMATE = 2;
/** Worst case: five fallback attempts (last 15, last 30, current season,
 * previous season, date range) for each of the two teams. */
export const MAX_REQUESTS_PER_MATCH_ESTIMATE = 10;
/** Never start another API-Football request below this many remaining. */
export const MIN_API_REQUESTS_REMAINING = 15;
