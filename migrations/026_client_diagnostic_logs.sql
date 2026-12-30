-- 026_client_diagnostic_logs.sql
-- Additive, retention-bounded batched diagnostic log ingestion table.
-- Pruned daily by the client-diag-purge job (14-day default retention).

CREATE TABLE IF NOT EXISTS public.client_diagnostic_logs (
  id BIGSERIAL PRIMARY KEY,
  account_id UUID REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  session_id UUID REFERENCES public.sessions(session_id) ON DELETE SET NULL,
  client_type VARCHAR(16) NOT NULL CHECK (client_type IN ('WEB', 'WEB_APP', 'DESKTOP', 'ANDROID', 'WISP_EDGE')),
  level VARCHAR(10) NOT NULL CHECK (level IN ('DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL')),
  component VARCHAR(64) NOT NULL,
  operation VARCHAR(64) NOT NULL,
  event VARCHAR(64) NOT NULL,
  correlation_id VARCHAR(128),
  slot_id VARCHAR(16),
  reason_code VARCHAR(64),
  duration_ms INTEGER,
  message VARCHAR(500),
  meta_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_client_diag_logs_account_ts
  ON public.client_diagnostic_logs (account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_client_diag_logs_corr
  ON public.client_diagnostic_logs (correlation_id)
  WHERE correlation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_client_diag_logs_created_at
  ON public.client_diagnostic_logs (created_at);
