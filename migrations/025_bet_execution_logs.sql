-- 025_bet_execution_logs.sql
-- Additive migration consolidating per-bet execution results across DESKTOP, WEB_APP, and ANDROID.

CREATE TABLE IF NOT EXISTS public.bet_execution_logs (
  log_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  session_id UUID REFERENCES public.sessions(session_id) ON DELETE SET NULL,
  client_type VARCHAR(16) NOT NULL CHECK (client_type IN ('WEB_APP', 'DESKTOP', 'ANDROID')),
  client_event_id VARCHAR(128),
  slot_id VARCHAR(16) NOT NULL,
  execution_mode VARCHAR(24) NOT NULL CHECK (execution_mode IN ('mirror', 'direct', 'two_pane_manual', 'aba', 'rebet', 'cashout')),
  source VARCHAR(32) NOT NULL,
  result_code VARCHAR(40) NOT NULL,
  message VARCHAR(200),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  stake_minor BIGINT CHECK (stake_minor IS NULL OR stake_minor >= 0),
  currency VARCHAR(8) NOT NULL DEFAULT 'NGN',
  selections_count INTEGER CHECK (selections_count IS NULL OR selections_count >= 0),
  odds NUMERIC(10, 4) CHECK (odds IS NULL OR odds >= 0),
  group_id VARCHAR(64),
  correlation_id VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bet_execution_logs_idemp
  ON public.bet_execution_logs (account_id, client_event_id)
  WHERE client_event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bet_execution_logs_account_ts
  ON public.bet_execution_logs (account_id, created_at DESC);
