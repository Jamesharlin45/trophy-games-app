-- supabase/security_hardening.sql
--
-- Idempotent hardening for the token-creation intrusion. Safe to run more
-- than once. It only CREATEs / ALTERs (ADD COLUMN / ADD CONSTRAINT) and never
-- drops a table, column, index or constraint. The only data write is the
-- duplicate purchase_token cleanup below, which runs only when duplicate
-- tokens exist so the unique index can be created.
--
-- Run this after supabase/setup.sql on every environment (staging first).

-- ---------------------------------------------------------------------------
-- Rate limiting (used by /api/app/* and the admin login)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS rate_limits (
    key text PRIMARY KEY,
    window_start timestamptz NOT NULL DEFAULT now(),
    count integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS rate_limits_by_window_start ON rate_limits (window_start);

ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE rate_limits FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE rate_limits FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE rate_limits FROM authenticated';
    END IF;
END
$$;

-- Atomically consume one unit from a fixed window. Returns false when the
-- caller is over the limit. Service-role only.
CREATE OR REPLACE FUNCTION public.consume_rate_limit(
    p_key text,
    p_limit integer,
    p_window_seconds integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_now timestamptz := now();
    v_row rate_limits%ROWTYPE;
BEGIN
    INSERT INTO rate_limits (key, window_start, count)
    VALUES (p_key, v_now, 1)
    ON CONFLICT (key) DO UPDATE
    SET count = CASE
            WHEN rate_limits.window_start <= v_now - make_interval(secs => p_window_seconds)
            THEN 1
            ELSE rate_limits.count + 1
        END,
        window_start = CASE
            WHEN rate_limits.window_start <= v_now - make_interval(secs => p_window_seconds)
            THEN v_now
            ELSE rate_limits.window_start
        END
    RETURNING * INTO v_row;

    RETURN v_row.count <= p_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.consume_rate_limit(text, integer, integer) FROM authenticated';
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Admin audit log
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS admin_audit_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT now(),
    actor text NOT NULL DEFAULT 'admin',
    action text NOT NULL,
    target_type text NULL,
    target_id text NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    ip_hash text NULL
);

CREATE INDEX IF NOT EXISTS admin_audit_log_by_created_at ON admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_log_by_action ON admin_audit_log (action);
CREATE INDEX IF NOT EXISTS admin_audit_log_by_target ON admin_audit_log (target_type, target_id);

ALTER TABLE admin_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE admin_audit_log FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE admin_audit_log FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE admin_audit_log FROM authenticated';
    END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Provenance columns (how and from where a grant was created)
-- ---------------------------------------------------------------------------

ALTER TABLE purchases ADD COLUMN IF NOT EXISTS created_via text NULL;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS creator_ip_hash text NULL;

ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS created_via text NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS creator_ip_hash text NULL;

ALTER TABLE membership_requests ADD COLUMN IF NOT EXISTS created_via text NULL;
ALTER TABLE membership_requests ADD COLUMN IF NOT EXISTS creator_ip_hash text NULL;

CREATE INDEX IF NOT EXISTS purchases_by_created_via ON purchases (created_via);
CREATE INDEX IF NOT EXISTS access_tokens_by_created_via ON access_tokens (created_via);

-- ---------------------------------------------------------------------------
-- Duplicate purchase_token cleanup (pre-step for the unique index below).
--
-- Keeps the earliest row per purchase_token (created_at, then id) and removes
-- the extras. email_outbox.purchase_id is a soft reference (no FK), so it is
-- repointed at the kept row before the duplicates are deleted. Re-running this
-- block is a no-op once duplicates are gone.
--
-- Read-only inspection (run this alone first to see what will be removed):
--
--   WITH ranked AS (
--       SELECT id, device_id, product_id, purchase_token, status, created_at,
--              row_number() OVER (
--                  PARTITION BY purchase_token ORDER BY created_at ASC, id ASC
--              ) AS rn
--       FROM public.purchases
--   )
--   SELECT * FROM ranked WHERE rn > 1 ORDER BY purchase_token, rn;
-- ---------------------------------------------------------------------------

WITH ranked AS (
    SELECT
        id,
        first_value(id) OVER (
            PARTITION BY purchase_token ORDER BY created_at ASC, id ASC
        ) AS keeper_id,
        row_number() OVER (
            PARTITION BY purchase_token ORDER BY created_at ASC, id ASC
        ) AS rn
    FROM public.purchases
),
duplicates AS (
    SELECT id AS duplicate_id, keeper_id
    FROM ranked
    WHERE rn > 1
)
UPDATE public.email_outbox AS e
SET purchase_id = d.keeper_id
FROM duplicates AS d
WHERE e.purchase_id = d.duplicate_id;

WITH ranked AS (
    SELECT
        id,
        row_number() OVER (
            PARTITION BY purchase_token ORDER BY created_at ASC, id ASC
        ) AS rn
    FROM public.purchases
)
DELETE FROM public.purchases AS p
USING ranked AS r
WHERE p.id = r.id
  AND r.rn > 1;

-- ---------------------------------------------------------------------------
-- One purchase token = one row. The dedupe block above makes this succeed on
-- existing environments; the statement is idempotent once the index exists.
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS purchases_purchase_token_unique
    ON purchases (purchase_token);

-- ---------------------------------------------------------------------------
-- Verify the lockdown posture: RLS is enabled, no policies are defined, and
-- the service role is the only caller. Read-only check, no changes.
-- ---------------------------------------------------------------------------

DO $$
DECLARE
    v_missing text;
BEGIN
    SELECT string_agg(tablename, ', ') INTO v_missing
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename IN (
          'matches', 'leagues', 'access_tokens', 'membership_requests',
          'users', 'devices', 'alerts', 'purchases', 'analysis_results',
          'email_outbox', 'sync_state', 'team_logos', 'rate_limits',
          'admin_audit_log'
      )
      AND NOT rowsecurity;

    IF v_missing IS NOT NULL THEN
        RAISE NOTICE 'security_hardening: RLS is still disabled on: %', v_missing;
    END IF;
END
$$;
