# Security Hardening

This document describes the containment work applied after unknown actors
created VIP/Paid access tokens and triggered token emails without an admin
action. It covers the threat model, the new environment variables, the database
migration, and the Google Play service-account setup.

> Never paste real credentials into this file or into any chat/issue. Use the
> hosting provider's secret manager (Vercel project settings / GitHub Actions
> secrets). Values below are placeholders.

## What changed

- **Admin auth is a real session.** `POST /api/admin/auth/login` verifies
  `ADMIN_PASSWORD` in constant time, applies a per-IP lockout plus the shared
  `consume_rate_limit` limiter, and sets an httpOnly, Secure, SameSite=Strict
  signed cookie (`tg_admin_session`). HTTP Basic auth is still accepted for
  scripts and as an operator fallback.
- **Deny by default.** `proxy.ts` protects every path except the mobile API
  (`/api/app/*`), cron (`/api/cron/*`), the login page and login endpoint,
  and static assets. Every privileged handler also calls `requireAdmin()` so a
  proxy bypass does not grant access.
- **Public mobile API is bounded.** `/api/app/*` writes enforce a 20 KB body
  cap, zod validation, UUID-only device ids, and fixed-window rate limits
  (database-backed when available, per-process fallback otherwise).
- **Purchases are verified server-side.** `recordPurchase` never trusts the
  client. It verifies the Play subscription via a service account, binds one
  purchase token to one device, refuses revoked purchases, and records
  provenance (`created_via`, `creator_ip_hash`). If verification is not
  configured it fails closed.
- **Email queue is gated.** `setPurchaseEmail` only accepts a verified,
  non-revoked purchase, ignores any client `dueNow` hint, and rate limits new
  emails. The admin resend path sends only to the stored recipient.
- **Auditability.** Token/request/settle/cleanup actions and login
  success/failure append to `admin_audit_log` (never token values or raw IPs).
- **Safety switches.** `PUBLIC_API_LOCKDOWN=true` makes all `/api/app/*`
  writes return `503` immediately. `ALLOW_UNVERIFIED_PURCHASES` is
  development-only.

## Environment variables

### Required in production

| Variable | Purpose |
| --- | --- |
| `ADMIN_PASSWORD` | Admin login password. Basic auth still uses it. |
| `ADMIN_SESSION_SECRET` | Optional but recommended. Signs admin session cookies. If unset, a key is derived from `ADMIN_PASSWORD`; rotating either invalidates sessions. |
| `SUPABASE_URL` | Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only Supabase key. Never expose as `NEXT_PUBLIC_*`. |
| `CRON_SECRET` | Cron authorization (`x-cron-secret` or `Authorization: Bearer`). |
| `GOOGLE_PLAY_PACKAGE_NAME` | e.g. `com.khanblair.trophygames`. |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Single-line service-account JSON. |
| `NEXT_PUBLIC_APP_URL` | Canonical public URL, used for CSRF origin checks. |

### Recommended

| Variable | Purpose |
| --- | --- |
| `RATE_LIMIT_SALT` | Salt for hashed rate-limit keys. Set a long random value. |
| `AUDIT_IP_SALT` | Salt for hashed audit IPs. Set a long random value. |

### Optional / dangerous

| Variable | Purpose |
| --- | --- |
| `PUBLIC_API_LOCKDOWN` | `true` disables all `/api/app/*` writes with `503` (emergency brake). |
| `LEGACY_DEVICE_ACCESS` | Default **false**. `true` temporarily re-enables read access for legacy package/version device ids. Writes still require a UUID. |
| `ALLOW_UNVERIFIED_PURCHASES` | Development only. `true` bypasses Google Play verification. Never set in production. |

## Database migration

Run [`supabase/security_hardening.sql`](../supabase/security_hardening.sql) in
the Supabase SQL editor. It is idempotent (`CREATE ... IF NOT EXISTS`,
`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) and never drops data. It adds:

- `rate_limits` plus the `consume_rate_limit(p_key, p_limit, p_window_seconds)`
  RPC used by the public API.
- `admin_audit_log` with RLS and revoked `anon`/`authenticated` access.
- `created_via` and `creator_ip_hash` provenance columns.
- A unique index on `purchases(purchase_token)`. Before creating it, the script
  keeps the earliest row per token (`created_at`, then `id`), repoints
  `email_outbox.purchase_id` from removed duplicates to the kept row, and
  deletes the extra duplicates. Re-running is a no-op once duplicates are gone.

To inspect duplicates **before** running the migration, run the read-only query
in the comment immediately above the dedupe block in
[`supabase/security_hardening.sql`](../supabase/security_hardening.sql) (also
reproduced below):

```sql
WITH ranked AS (
    SELECT id, device_id, product_id, purchase_token, status, created_at,
           row_number() OVER (
               PARTITION BY purchase_token ORDER BY created_at ASC, id ASC
           ) AS rn
    FROM public.purchases
)
SELECT * FROM ranked WHERE rn > 1 ORDER BY purchase_token, rn;
```

## Google Play service-account setup

1. Open **Google Cloud Console** → create or select the project that owns the
   Play integration.
2. **APIs & Services → Library** → enable **Google Play Android Developer
   API**.
3. **IAM & Admin → Service Accounts → Create service account**.
   - Name: `trophy-games-play-verifier`.
   - No project-level roles are required. Do not grant Editor/Owner.
4. Open the service account → **Keys → Add key → Create new key → JSON**.
   Download it once. Treat the file as a production secret.
5. Copy the JSON as a **single line** and set it as
   `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` in the web app's secret manager. Set
   `GOOGLE_PLAY_PACKAGE_NAME=com.khanblair.trophygames`.
6. In **Google Play Console → Settings → API access**, link the same Cloud
   project, then grant the service account access to the app with permission
   to **View financial data / manage orders** (read-only is sufficient for
   `purchases.subscriptionsv2.get`).
7. Deploy, then confirm in Play Console that verification calls appear. A
   missing/invalid configuration fails closed: purchases are rejected, no
   token is issued.
8. Rotate the key if it was ever pasted into a document, chat or issue. Delete
   the old key in Cloud Console and update the secret.

## Incident runbook

1. **Stop new token creation.** Set `PUBLIC_API_LOCKDOWN=true` (or remove the
   purchase/cron environment) and redeploy.
2. **Rotate credentials.** `ADMIN_PASSWORD`, `ADMIN_SESSION_SECRET`,
   `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, and the Play service-account
   key. Rotating `ADMIN_PASSWORD`/`ADMIN_SESSION_SECRET` logs out all admins.
3. **Review the damage.** Open **Admin → Security** (`/admin/security`) to see
   tokens created in the last 30 days, legacy/shared device ids, and tokens
   with no matching purchase.
4. **Revoke.** Use **Revoke tokens created after** with the timestamp of the
   first suspicious token. The endpoint only deactivates tokens
   (`is_active=false`, `revoked_at=now()`); it never deletes rows.
5. **Review the audit log** for `admin.login_failed`, `token.created`,
   `request.approved`, and `purchase.unverified_rejected` events.
6. **Re-enable** with `PUBLIC_API_LOCKDOWN` unset only after the Play
   verification and unique purchase-token index are confirmed working.

## Secret scanning

`scripts/scan-secrets.sh` scans tracked and untracked-but-not-ignored files for
credential-shaped strings and tracked env files. It prints only file, line and
rule — never the matched value. CI runs it via
`.github/workflows/security.yml` along with the web tests, type check and lint.
