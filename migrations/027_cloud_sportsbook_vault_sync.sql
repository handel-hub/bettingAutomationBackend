-- 027_cloud_sportsbook_vault_sync.sql
-- Additive cloud sportsbook vault extensions supporting encrypted cross-device snapshot
-- hydration (password + PIN + metadata + optimistic vault_revision) across DESKTOP,
-- WEB_APP, and future ANDROID operational sessions.

ALTER TABLE public.betting_accounts
  ADD COLUMN IF NOT EXISTS account_pin_encrypted TEXT,
  ADD COLUMN IF NOT EXISTS pin_iv VARCHAR(32),
  ADD COLUMN IF NOT EXISTS pin_tag VARCHAR(32),
  ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'NGN',
  ADD COLUMN IF NOT EXISTS proxy_url TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS encryption_key_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_bet_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_bet_source VARCHAR(32),
  ADD COLUMN IF NOT EXISTS last_bet_latency_ms INTEGER;

CREATE TABLE IF NOT EXISTS public.account_vault_state (
  account_id UUID PRIMARY KEY REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  vault_revision BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
