-- 024_operational_sessions_and_capabilities.sql
-- Additive, non-destructive migration introducing:
--   1. Portal ('WEB') vs Operational App ('DESKTOP', 'WEB_APP', 'ANDROID') session types
--   2. Device metadata columns on sessions & client_platform on machines
--   3. Subscriptions billing_interval backfill + default (fixes silent 014_ prefix collision)
--   4. Admin persistent last_totp_step for restart-safe TOTP replay protection
--   5. CAP_WEB_ACCESS entitlement on 'pro' and 'elite' plans (NOT 'starter') + active license backfill

-- 1. Widen sessions.session_type CHECK additively
ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_session_type_check;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_session_type_check
  CHECK (session_type IN ('WEB', 'DESKTOP', 'WEB_APP', 'ANDROID'));

-- 2. Optional operational device metadata on sessions (WEB_APP & ANDROID seats)
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS device_id VARCHAR(128),
  ADD COLUMN IF NOT EXISTS device_name VARCHAR(120),
  ADD COLUMN IF NOT EXISTS last_client_ip INET,
  ADD COLUMN IF NOT EXISTS client_version VARCHAR(40);

-- Partial index for unified operational seat counting (excludes Portal 'WEB')
CREATE INDEX IF NOT EXISTS idx_sessions_operational_active
  ON public.sessions (account_id, session_type, last_renewed_at DESC)
  WHERE session_type IN ('DESKTOP', 'WEB_APP', 'ANDROID') AND status = 'AUTHENTICATED';

-- 3. Tag machines with operational client platform (defaults to DESKTOP for full v1.10.1 compat)
ALTER TABLE public.machines
  ADD COLUMN IF NOT EXISTS client_platform VARCHAR(16) NOT NULL DEFAULT 'DESKTOP';

ALTER TABLE public.machines
  DROP CONSTRAINT IF EXISTS machines_client_platform_check;

ALTER TABLE public.machines
  ADD CONSTRAINT machines_client_platform_check
  CHECK (client_platform IN ('DESKTOP', 'WEB_APP', 'ANDROID'));

-- 4. Fix silent 014_subscriptions_billing_interval.sql no-op on clean databases
UPDATE public.subscriptions
  SET billing_interval = 'monthly'
  WHERE billing_interval IS NULL;

ALTER TABLE public.subscriptions
  ALTER COLUMN billing_interval SET DEFAULT 'monthly';

-- 5. Restart-safe admin MFA TOTP replay tracking
ALTER TABLE public.admin_users
  ADD COLUMN IF NOT EXISTS last_totp_step BIGINT;

-- 6. Seed CAP_WEB_ACCESS ONLY on 'pro' and 'elite' plans (explicitly NOT 'starter')
UPDATE public.plan_entitlements
  SET capabilities = capabilities || '["CAP_WEB_ACCESS"]'::jsonb,
      updated_at = now()
  WHERE LOWER(plan_id) IN ('pro', 'elite')
    AND NOT (COALESCE(capabilities, '[]'::jsonb) @> '["CAP_WEB_ACCESS"]'::jsonb);

-- Backfill CAP_WEB_ACCESS onto currently active VALID licenses on pro/elite plans
UPDATE public.licenses
  SET capabilities = COALESCE(capabilities, '[]'::jsonb) || '["CAP_WEB_ACCESS"]'::jsonb,
      license_revision = license_revision + 1
  WHERE LOWER(plan_id) IN ('pro', 'elite')
    AND status = 'VALID'
    AND (expires_at IS NULL OR expires_at > now())
    AND NOT (COALESCE(capabilities, '[]'::jsonb) @> '["CAP_WEB_ACCESS"]'::jsonb);
