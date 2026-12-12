-- supabase/setup.sql
--
-- Single-run Supabase setup for Trophy Games (web admin, apps/web).
--
-- Paste the entire file into the Supabase SQL Editor and run it once:
--   - Postgres 13+ (gen_random_uuid() is built in; the pgcrypto extension is
--     required on older versions).
--   - Idempotent / safe to run twice: CREATE TABLE and CREATE INDEX use IF NOT
--     EXISTS; policies use DROP POLICY IF EXISTS + CREATE POLICY.
--   - If the older supabase/schema.sql was already applied to this database
--     and created a `matches` table with the old columns, drop that table
--     first (DROP TABLE IF EXISTS matches CASCADE;). This file never alters an
--     existing `matches` table.
--
-- Field-name mapping for the `matches` table (per spec):
--   teams        -> home_team + away_team (the existing homeTeam/awayTeam fields)
--   league       -> league
--   kickoff      -> kickoff (the existing `timestamp` field, now timestamptz)
--   score        -> score
--   status       -> status
--   result       -> result ('pending' | 'win' | 'lose' | 'draw')
--   tier         -> tier (the existing `matchType` field: 'free'|'paid'|'vip'|'unassigned')
--   odds         -> odds (jsonb)
--   trending     -> trending (the existing `isTrending` field)
--   isHistory    -> is_history
--   matchDate    -> match_date
--   aiPrediction -> ai_prediction (jsonb; shape:
--                    {"prediction": string, "confidence": number,
--                     "suggestedBet"?: string, "reasoning": string[],
--                     "generatedAt": string})
--
-- Access rules for `matches`: deny-by-default like the other tables — RLS
-- enabled, no read or write policies, and PUBLIC / anon / authenticated
-- hold no privileges. The service_role key (the Postgres connection role
-- behind it bypasses RLS unless FORCE ROW LEVEL SECURITY is enabled) is the
-- only way to read or write. Re-running the file removes access granted
-- earlier.

-- ---------------------------------------------------------------------------
-- matches
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS matches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    home_team text NOT NULL,
    away_team text NOT NULL,
    league text NOT NULL,
    kickoff timestamptz NOT NULL,
    score text NOT NULL,
    status text NOT NULL,
    -- 'void' covers picks that settle on a technicality (draw no-bet,
    -- over/under push) and cancelled/postponed/abandoned fixtures.
    result text NULL CHECK (result IN ('pending', 'win', 'lose', 'draw', 'void')),
    tier text NULL CHECK (tier IN ('free', 'paid', 'vip', 'unassigned')),
    odds jsonb NULL,
    trending boolean NULL,
    is_history boolean NULL,
    match_date text NULL,
    ai_prediction jsonb NULL,
    -- Web-created matches keep their external string id here (e.g. the
    -- `manual-<timestamp>` ids the admin dashboard generates) — the schema's
    -- `id` column alone cannot hold non-UUID external ids.
    external_id text NULL UNIQUE,
    -- Rich per-match detail fields written back by the web dashboard
    -- (enrichMatch: homeForm, potentials, h2h, detailedOdds, ...). No
    -- dedicated columns exist for them, so they live in this jsonb.
    details jsonb NULL
);

-- API-Football crests / ids. Also mirrored into details json so older API
-- consumers keep receiving homeTeamLogo / awayTeamLogo / leagueLogo.
ALTER TABLE matches ADD COLUMN IF NOT EXISTS home_logo text NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS away_logo text NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS league_logo text NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS home_team_id bigint NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS away_team_id bigint NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS league_id bigint NULL;

-- Settlement audit fields: who settled the pick and why.
ALTER TABLE matches ADD COLUMN IF NOT EXISTS settled_by text NULL CHECK (settled_by IN ('auto', 'ai', 'admin'));
ALTER TABLE matches ADD COLUMN IF NOT EXISTS settle_reason text NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS settled_at timestamptz NULL;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS needs_review boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS matches_by_kickoff ON matches (kickoff);

CREATE INDEX IF NOT EXISTS matches_by_tier ON matches (tier);
CREATE INDEX IF NOT EXISTS matches_by_trending ON matches (trending);
CREATE INDEX IF NOT EXISTS matches_by_match_date ON matches (match_date);
CREATE INDEX IF NOT EXISTS matches_by_history ON matches (is_history);

-- Access rules (existing: RLS enabled — same as the other tables).
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;

-- Deny-by-default like the other tables: no read or write policies are
-- created, and PUBLIC / anon / authenticated hold no privileges. Re-running
-- the file also removes access granted earlier.
REVOKE ALL ON matches FROM PUBLIC, anon, authenticated;

-- Reads and writes stay with the service_role key: there are deliberately no
-- read or write policies, so the service_role connection role is the only
-- non-owner that can access the table (it bypasses RLS unless FORCE ROW
-- LEVEL SECURITY is enabled).

-- ---------------------------------------------------------------------------
-- leagues
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS leagues (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE, -- old Convex _id (import mapping)
    created_at timestamptz NOT NULL DEFAULT now(), -- Convex _creationTime
    old_id double precision NOT NULL, -- doc field id (v.number); name changed, new id is taken
    name text NOT NULL,
    url text NULL,
    logo text NULL,
    type text NULL,
    match_count double precision NULL,
    country text NULL,
    country_id double precision NULL,
    country_flag text NULL
);

CREATE INDEX IF NOT EXISTS leagues_by_league_id ON leagues (old_id);

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE leagues ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- access_tokens
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS access_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    convex_created_at text NOT NULL, -- doc field createdAt
    token text NOT NULL,
    type text NOT NULL CHECK (type IN ('vip', 'paid')),
    device_id text NOT NULL,
    username text NULL,
    match_id text NULL,
    expires_at text NULL,
    is_active boolean NOT NULL,
    is_claimed boolean NOT NULL,
    claimed_at text NULL,
    failed_attempts double precision NULL
);

CREATE INDEX IF NOT EXISTS access_tokens_by_token ON access_tokens (token);
CREATE INDEX IF NOT EXISTS access_tokens_by_device_id ON access_tokens (device_id);
CREATE INDEX IF NOT EXISTS access_tokens_by_username ON access_tokens (username);

-- Added by the access-revoke/expiry migration; keep setup.sql re-runnable.
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS revoked_at text NULL;

-- Plan-specific access (see supabase/plans.sql). Nullable and additive.
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS plan_id text NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS duration_days integer NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS requested_plan_id text NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS granted_by text NULL;

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE access_tokens ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- membership_requests
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS membership_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    device_id text NOT NULL,
    username text NULL,
    type text NOT NULL CHECK (type IN ('vip', 'paid')),
    status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    requested_at text NOT NULL,
    resolved_at text NULL,
    issued_token text NULL
);

CREATE INDEX IF NOT EXISTS membership_requests_by_device_id ON membership_requests (device_id);
CREATE INDEX IF NOT EXISTS membership_requests_by_username ON membership_requests (username);
CREATE INDEX IF NOT EXISTS membership_requests_by_status ON membership_requests (status);

-- Token-by-email on manual requests. The address is captured on the device
-- before the request is sent, then used when the admin approves it.
ALTER TABLE membership_requests ADD COLUMN IF NOT EXISTS email text NULL;
ALTER TABLE membership_requests ADD COLUMN IF NOT EXISTS revoked_at text NULL;

-- Plan-specific access (see supabase/plans.sql). Nullable and additive.
ALTER TABLE membership_requests ADD COLUMN IF NOT EXISTS plan_id text NULL;

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE membership_requests ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    convex_created_at text NOT NULL,
    username text NOT NULL,
    device_id text NOT NULL,
    last_active_at text NULL,
    is_blocked boolean NULL,
    failed_attempts double precision NULL,
    last_failed_at text NULL
);

CREATE INDEX IF NOT EXISTS users_by_username ON users (username);
CREATE INDEX IF NOT EXISTS users_by_device_id ON users (device_id);

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE users ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- devices
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    device_id text NOT NULL,
    push_token text NULL,
    last_active_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS devices_by_device_id ON devices (device_id);

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- alerts
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS alerts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    convex_created_at text NOT NULL,
    device_id text NULL,
    title text NOT NULL,
    body text NOT NULL,
    data jsonb NULL,
    read_by jsonb NULL
);

CREATE INDEX IF NOT EXISTS alerts_by_device_id ON alerts (device_id);

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- purchases
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS purchases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    convex_created_at text NOT NULL,
    device_id text NOT NULL,
    product_id text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('vip', 'paid')),
    purchase_token text NOT NULL,
    transaction_id text NULL,
    status text NOT NULL CHECK (status IN ('pending', 'verified', 'expired', 'refunded')),
    receipt_data text NULL,
    verified_at text NULL,
    expires_at text NULL,
    updated_at text NULL
);

CREATE INDEX IF NOT EXISTS purchases_by_device_id ON purchases (device_id);
CREATE INDEX IF NOT EXISTS purchases_by_purchase_token ON purchases (purchase_token);
CREATE INDEX IF NOT EXISTS purchases_by_status ON purchases (status);

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE purchases ENABLE ROW LEVEL SECURITY;

-- Backup email address (where the access token is mailed). ADD COLUMN IF NOT
-- EXISTS keeps this file safe to re-run on databases created earlier.
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS email text NULL;

-- Fixed-plan columns (additive; see supabase/plans.sql). Legacy rows keep NULL.
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS plan_id text NULL;

-- Admin "Remove access" marks purchases revoked. Older databases had a check
-- constraint without this value, which made revocation fail (and left stale
-- email rows sendable). Recreate it idempotently.
ALTER TABLE purchases DROP CONSTRAINT IF EXISTS purchases_status_check;
ALTER TABLE purchases ADD CONSTRAINT purchases_status_check
    CHECK (status IN ('pending', 'verified', 'expired', 'refunded', 'revoked'));

-- ---------------------------------------------------------------------------
-- analysis_results
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS analysis_results (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    convex_id text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    convex_created_at text NOT NULL,
    date text NOT NULL,
    analysis_type text NOT NULL CHECK (analysis_type IN ('daily', 'weekly')),
    status text NOT NULL CHECK (status IN ('pending', 'verified', 'approved', 'rejected')),
    free_recommendations jsonb NOT NULL,
    paid_recommendations jsonb NOT NULL,
    vip_recommendations jsonb NOT NULL,
    verification_notes jsonb NULL,
    removed_matches jsonb NULL,
    confidence_adjustment double precision NULL,
    generated_at text NOT NULL,
    verified_at text NULL,
    approved_at text NULL,
    approved_by text NULL,
    model text NOT NULL,
    updated_at text NULL,
    -- Per-match proposals stored while Run Analysis is in progress; matches
    -- get ai_prediction/tier only when this split is approved.
    proposals jsonb NULL,
    -- Per-match outcome of the last Approve / re-publish attempt.
    approve_report jsonb NULL
);

CREATE INDEX IF NOT EXISTS analysis_results_by_date ON analysis_results (date);
CREATE INDEX IF NOT EXISTS analysis_results_by_status ON analysis_results (status);
CREATE INDEX IF NOT EXISTS analysis_results_by_analysis_type ON analysis_results (analysis_type);

-- Access rules (existing: RLS enabled, no policies).
ALTER TABLE analysis_results ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- ---------------------------------------------------------------------------
-- email_outbox
-- ---------------------------------------------------------------------------
-- Token-email outbox. Rows are created by POST /api/app/purchases/set-email
-- (the mobile app right after a successful Google Play purchase) and sent by
-- GET /api/cron/send-emails. The token column holds the app access token
-- (access_tokens.token); purchase_id links back to the purchases row.

CREATE TABLE IF NOT EXISTS email_outbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    to_email text NOT NULL,
    subject text NOT NULL,
    body_text text NOT NULL,
    body_html text NULL,
    token text NOT NULL,
    purchase_id uuid NULL,
    send_after timestamptz NOT NULL,
    sent_at timestamptz NULL,
    cancelled_at timestamptz NULL,
    attempts integer NOT NULL DEFAULT 0,
    last_error text NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS email_outbox_by_send_after ON email_outbox (sent_at, send_after);

-- Manual-request emails have no purchase row; request_id links to the
-- membership_requests row that produced the token. The token index is used by
-- the idempotency/resend lookups.
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS request_id uuid NULL;
CREATE INDEX IF NOT EXISTS email_outbox_by_token ON email_outbox (token);

-- Access rules (same deny-by-default as the other tables): RLS enabled with
-- no policies, and no privileges granted to PUBLIC / anon / authenticated.
ALTER TABLE email_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON email_outbox FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- sync_state — the singleton `sync_state` row records the last fixture-sync
-- timestamp. Written by apps/web's fixture sync (lib/sync-fixtures.ts) and
-- read by the admin Matches page to decide whether to auto-sync on open.
-- `results_synced_at` is the results-sync marker (see /api/cron/sync-results).
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS sync_state (
    id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_synced_at timestamptz NOT NULL,
    results_synced_at timestamptz NULL,
    auto_settle_at timestamptz NULL,
    auto_settle_result jsonb NULL
);

-- Access rules (same as the other tables: RLS enabled, no policies).
ALTER TABLE sync_state ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- team_logos: normalised team/league name -> crest URL. Filled whenever a
-- logo is learned (fixture sync, manual matches, AI flow, backfill). RLS on
-- with no policies: the service role is the only access path.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS team_logos (
    normalized_name text PRIMARY KEY,
    logo_url text NOT NULL,
    learned_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE team_logos ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON team_logos FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Retention / diagnostics migration (safe to re-run).
-- ---------------------------------------------------------------------------

-- SMTP delivery evidence for the admin Email status card. Values are written
-- by lib/db/email-outbox.ts after strict accepted/rejected validation and are
-- already truncated/redacted before they reach the database.
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS provider_response text NULL;
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS message_id text NULL;

-- The results-sync throttle marker must also exist on databases created
-- before sync_state gained this column.
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS results_synced_at timestamptz NULL;
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS auto_settle_at timestamptz NULL;
ALTER TABLE sync_state ADD COLUMN IF NOT EXISTS auto_settle_result jsonb NULL;

-- Child references used by the admin retention cleanup. Only analysis_results
-- and alerts are cleaned up; access_tokens, purchases, membership_requests,
-- users and email_outbox are never touched by retention.
ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS match_id uuid NULL REFERENCES matches(id) ON DELETE CASCADE;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS match_id uuid NULL REFERENCES matches(id) ON DELETE CASCADE;

-- Publishing diagnostics. The old Convex-shaped NOT NULL columns have no
-- default in databases created from schema.sql, which makes Run Analysis
-- inserts fail; defaults keep them non-null without dropping any constraint.
ALTER TABLE analysis_results ADD COLUMN IF NOT EXISTS approve_report jsonb NULL;
ALTER TABLE analysis_results ALTER COLUMN convex_id SET DEFAULT gen_random_uuid()::text;
ALTER TABLE analysis_results ALTER COLUMN convex_created_at SET DEFAULT now()::text;

-- ---------------------------------------------------------------------------
-- Goals Predictor (web admin only). Safe to re-run.
--
-- `team_recent_results` is the 24-hour cache of a team's last five finished
-- matches at one venue (home or away). `fixtures` stores the normalised
-- TeamRecentMatch[] array; timestamps are ISO strings.
--
-- `goal_predictions` stores drafts and published Goals Predictor picks. A
-- match has at most one row (unique match_id). Publishing writes the tier and
-- matches.ai_prediction; `status`/`tier`/`published_at` record the outcome.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS team_recent_results (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    team_id bigint NOT NULL,
    venue text NOT NULL CHECK (venue IN ('home', 'away')),
    scope text NOT NULL,
    fixtures jsonb NOT NULL DEFAULT '[]'::jsonb,
    complete boolean NOT NULL DEFAULT false,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    source text NULL,
    meta jsonb NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS team_recent_results_by_key
    ON team_recent_results (team_id, venue, scope);
CREATE INDEX IF NOT EXISTS team_recent_results_by_expiry
    ON team_recent_results (expires_at);

-- Additive columns for Gemini web-search fallback provenance (safe to re-run).
ALTER TABLE team_recent_results ADD COLUMN IF NOT EXISTS source text NULL;
ALTER TABLE team_recent_results ADD COLUMN IF NOT EXISTS meta jsonb NULL;

ALTER TABLE team_recent_results ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON team_recent_results FROM PUBLIC, anon, authenticated;

CREATE TABLE IF NOT EXISTS goal_predictions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    external_id text NOT NULL,
    home_last5 jsonb NOT NULL DEFAULT '[]'::jsonb,
    away_last5 jsonb NOT NULL DEFAULT '[]'::jsonb,
    model jsonb NOT NULL,
    picks jsonb NOT NULL,
    ai jsonb NULL,
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
    tier text NULL CHECK (tier IN ('free', 'paid', 'vip')),
    created_at timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS goal_predictions_by_match
    ON goal_predictions (match_id);
CREATE INDEX IF NOT EXISTS goal_predictions_by_status
    ON goal_predictions (status);
CREATE INDEX IF NOT EXISTS goal_predictions_by_external_id
    ON goal_predictions (external_id);

ALTER TABLE goal_predictions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON goal_predictions FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- API-Football gateway (web only). Safe to re-run.
--
-- `api_usage` counts every outbound attempt before it happens. The primary key
-- is (day, feature, endpoint, status), so the same feature/endpoint accumulates
-- a count for the UTC day. Failed attempts are counted too.
--
-- `api_state` is the singleton (id = 1) kill switch / suspension / provider
-- budget state. `settings.features` holds the per-feature on/off switches.
--
-- `api_cache` is the central response cache; `empty` records negative caching
-- of an empty API response so a miss is not re-requested immediately.
--
-- `api_capabilities` stores the latest capability probe (plan allowances and
-- the exact error text), always under id = 'latest'.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS api_usage (
    day date NOT NULL,
    feature text NOT NULL,
    endpoint text NOT NULL,
    status text NOT NULL,
    count integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, feature, endpoint, status)
);

CREATE INDEX IF NOT EXISTS api_usage_by_day_feature
    ON api_usage (day, feature);

CREATE TABLE IF NOT EXISTS api_state (
    id integer PRIMARY KEY DEFAULT 1,
    disabled boolean NOT NULL DEFAULT false,
    paused_until timestamptz NULL,
    paused_reason text NULL,
    provider_remaining integer NULL,
    provider_day date NULL,
    settings jsonb NOT NULL DEFAULT '{}'::jsonb,
    recent_errors jsonb NOT NULL DEFAULT '[]'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Migration for databases created before the provider day was tracked.
ALTER TABLE api_state ADD COLUMN IF NOT EXISTS provider_day date NULL;

CREATE TABLE IF NOT EXISTS api_cache (
    key text PRIMARY KEY,
    payload jsonb NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    empty boolean NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS api_cache_by_expiry
    ON api_cache (expires_at);

CREATE TABLE IF NOT EXISTS api_capabilities (
    id text PRIMARY KEY DEFAULT 'latest',
    probed_at timestamptz NULL,
    plan text NULL,
    active boolean NULL,
    requests_today integer NULL,
    daily_limit integer NULL,
    fixtures_by_date boolean NULL,
    fixtures_by_ids boolean NULL,
    last_parameter boolean NULL,
    predictions boolean NULL,
    odds boolean NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    errors jsonb NOT NULL DEFAULT '[]'::jsonb
);

-- `match_stats` keeps the final fixture statistics used to grade corners and
-- cards. `match_enrichment` keeps the API-Football prediction and odds snapshot
-- for one match. Both are evidence only; they never replace our pick.
CREATE TABLE IF NOT EXISTS match_stats (
    match_id uuid PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
    stats jsonb NOT NULL DEFAULT '{}'::jsonb,
    fetched_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS match_enrichment (
    match_id uuid PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
    predictions jsonb NOT NULL DEFAULT '{}'::jsonb,
    odds jsonb NOT NULL DEFAULT '{}'::jsonb,
    fetched_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE api_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_capabilities ENABLE ROW LEVEL SECURITY;
ALTER TABLE match_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE match_enrichment ENABLE ROW LEVEL SECURITY;

-- No policies are created on purpose: only the service-role key used by the
-- web server can read or write these tables.
REVOKE ALL ON api_usage FROM PUBLIC, anon, authenticated;
REVOKE ALL ON api_state FROM PUBLIC, anon, authenticated;
REVOKE ALL ON api_cache FROM PUBLIC, anon, authenticated;
REVOKE ALL ON api_capabilities FROM PUBLIC, anon, authenticated;
REVOKE ALL ON match_stats FROM PUBLIC, anon, authenticated;
REVOKE ALL ON match_enrichment FROM PUBLIC, anon, authenticated;

-- Atomically reserve one request for a feature. The advisory lock serialises
-- concurrent serverless instances so the hard daily cap cannot be overrun.
CREATE OR REPLACE FUNCTION api_football_claim_request(
    p_day date,
    p_feature text,
    p_endpoint text,
    p_daily_cap integer,
    p_feature_cap integer
)
RETURNS TABLE (allowed boolean, total_used integer, feature_used integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_total integer;
    v_feature integer;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('api_football_usage'));

    SELECT COALESCE(SUM(count), 0) INTO v_total
    FROM api_usage
    WHERE day = p_day;

    SELECT COALESCE(SUM(count), 0) INTO v_feature
    FROM api_usage
    WHERE day = p_day AND feature = p_feature;

    IF v_total >= p_daily_cap OR v_feature >= p_feature_cap THEN
        RETURN QUERY SELECT false, v_total, v_feature;
        RETURN;
    END IF;

    INSERT INTO api_usage (day, feature, endpoint, status, count, updated_at)
    VALUES (p_day, p_feature, p_endpoint, 'attempt', 1, now())
    ON CONFLICT (day, feature, endpoint, status)
    DO UPDATE SET count = api_usage.count + 1, updated_at = now();

    v_total := v_total + 1;
    v_feature := v_feature + 1;
    RETURN QUERY SELECT true, v_total, v_feature;
END;
$$;

REVOKE ALL ON FUNCTION api_football_claim_request(date, text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION api_football_claim_request(date, text, text, integer, integer) TO service_role;

-- Seed the singleton state row so the admin card can toggle it immediately.
INSERT INTO api_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
INSERT INTO api_capabilities (id) VALUES ('latest') ON CONFLICT (id) DO NOTHING;
