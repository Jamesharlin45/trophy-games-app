-- ---------------------------------------------------------------------------
-- Plan-specific access (idempotent)
-- ---------------------------------------------------------------------------
-- Adds the fixed-plan columns used by the shared plan table:
--   paid_monthly, vip_weekly, vip_monthly
--
-- All columns are nullable and additive. Existing rows keep working:
--   - paid rows without plan_id are treated as paid_monthly;
--   - vip rows are mapped only when their duration is ~7d or ~30d;
--   - anything else is shown as "legacy" until an admin picks a plan.
--
-- Safe to run more than once.
-- ---------------------------------------------------------------------------

ALTER TABLE membership_requests ADD COLUMN IF NOT EXISTS plan_id text NULL;

ALTER TABLE purchases ADD COLUMN IF NOT EXISTS plan_id text NULL;

ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS plan_id text NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS duration_days integer NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS requested_plan_id text NULL;
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS granted_by text NULL;

CREATE INDEX IF NOT EXISTS access_tokens_by_plan_id ON access_tokens (plan_id);
CREATE INDEX IF NOT EXISTS membership_requests_by_plan_id ON membership_requests (plan_id);
CREATE INDEX IF NOT EXISTS purchases_by_plan_id ON purchases (plan_id);

COMMENT ON COLUMN membership_requests.plan_id IS
    'Fixed plan requested by the app: paid_monthly | vip_weekly | vip_monthly. NULL on legacy rows.';
COMMENT ON COLUMN purchases.plan_id IS
    'Fixed plan bought from Google Play: paid_monthly | vip_weekly | vip_monthly. NULL on legacy rows.';
COMMENT ON COLUMN access_tokens.plan_id IS
    'Effective plan granted by this token: paid_monthly | vip_weekly | vip_monthly. NULL on legacy rows.';
COMMENT ON COLUMN access_tokens.duration_days IS
    'Length of the grant in days at creation time (7 or 30). NULL on legacy rows.';
COMMENT ON COLUMN access_tokens.requested_plan_id IS
    'Plan the user requested before any admin override.';
COMMENT ON COLUMN access_tokens.granted_by IS
    'Origin of the grant: admin | google_play.';
