-- 018_stage6_checkout_reconciliation.sql
-- Stage 6: Additive checkout state hardening (INIT_AMBIGUOUS, CANCELLED),
-- supported checkout reconciliation sweep indexing, and ambiguous initiation timestamps.

ALTER TABLE public.checkout_sessions
  ADD COLUMN IF NOT EXISTS ambiguous_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE public.checkout_sessions
  DROP CONSTRAINT IF EXISTS checkout_sessions_status_check;

ALTER TABLE public.checkout_sessions
  ADD CONSTRAINT checkout_sessions_status_check
  CHECK (status IN (
    'INITIALIZING',
    'INIT_AMBIGUOUS',
    'REQUIRES_ACTION',
    'PROCESSING',
    'SUCCEEDED',
    'FAILED',
    'EXPIRED',
    'INIT_FAILED',
    'ABANDONED',
    'CANCELLED'
  ));

DROP INDEX IF EXISTS idx_checkout_sessions_reconcile;

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_reconcile
  ON public.checkout_sessions(status, expires_at, created_at)
  WHERE status IN ('INITIALIZING', 'INIT_AMBIGUOUS', 'REQUIRES_ACTION', 'PROCESSING');
