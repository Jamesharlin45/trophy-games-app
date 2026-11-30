/**
 * The only supported way to turn a Date into a value for Supabase.
 *
 * timestamptz columns (email_outbox.send_after/sent_at/cancelled_at/created_at,
 * matches.kickoff, sync_state.*) require ISO strings. Passing a Date to the
 * client makes PostgREST serialize it with Date.toString(), which Postgres
 * rejects with `invalid input syntax for type timestamp with time zone`.
 * Legacy Convex-shaped columns (access_tokens.expires_at,
 * membership_requests.requested_at, users.last_active_at, …) are text and
 * already store ISO strings, so the same helper is safe for them too.
 */

/** Convert a Date (or epoch millis / parseable string) to an ISO string. */
export function toIso(value: Date | number | string): string {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new Error('Invalid date value');
    }
    return date.toISOString();
}

/** Current time as an ISO string. */
export function nowIso(): string {
    return toIso(new Date());
}
