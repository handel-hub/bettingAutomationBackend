-- 014_payment_foundation.sql
-- Stage 1: Additive database foundation for durable payment recording, checkout snapshots,
-- provider-scoped event identity, subscription period history, refunds, disputes,
-- operator review cases, reconciliation tracking, and outbox dead-letter metadata.
--
-- Compatibility guarantees:
--   - All new columns on existing tables are nullable (no fabricated historical defaults).
--   - Existing unique constraints on payment_events (provider_event_id, idempotency_key) are
--     preserved alongside the new composite UNIQUE(provider, provider_event_id) so existing
--     ON CONFLICT (provider_event_id) writers and rolling instances continue to work safely.
--   - Existing rows in all tables remain untouched and valid.

-- 1. Extend checkout_sessions with nullable commercial snapshot & lifecycle fields
ALTER TABLE public.checkout_sessions
  ADD COLUMN IF NOT EXISTS provider_reference VARCHAR(255),
  ADD COLUMN IF NOT EXISTS provider_access_code VARCHAR(255),
  ADD COLUMN IF NOT EXISTS expected_amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS currency VARCHAR(3),
  ADD COLUMN IF NOT EXISTS tax_rate NUMERIC(6, 4),
  ADD COLUMN IF NOT EXISTS plan_name VARCHAR(100),
  ADD COLUMN IF NOT EXISTS request_hash VARCHAR(64),
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_error_code VARCHAR(64),
  ADD COLUMN IF NOT EXISTS last_error_message TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_checkout_sessions_expected_amount_minor'
  ) THEN
    ALTER TABLE public.checkout_sessions
      ADD CONSTRAINT chk_checkout_sessions_expected_amount_minor
      CHECK (expected_amount_minor IS NULL OR expected_amount_minor >= 0);
  END IF;
END $$;

ALTER TABLE public.checkout_sessions
  DROP CONSTRAINT IF EXISTS checkout_sessions_status_check;

ALTER TABLE public.checkout_sessions
  ADD CONSTRAINT checkout_sessions_status_check
  CHECK (status IN (
    'INITIALIZING',
    'REQUIRES_ACTION',
    'PROCESSING',
    'SUCCEEDED',
    'FAILED',
    'EXPIRED',
    'INIT_FAILED',
    'ABANDONED'
  ));

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_reconcile
  ON public.checkout_sessions(status, created_at)
  WHERE status IN ('INITIALIZING', 'REQUIRES_ACTION', 'PROCESSING');

-- 2. Durable financial payment ledger (distinct from checkout intent & entitlement redemption)
CREATE TABLE IF NOT EXISTS public.payment_transactions (
  payment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(32) NOT NULL,
  provider_tx_id VARCHAR(255) NOT NULL,
  provider_reference VARCHAR(255),
  checkout_session_id UUID REFERENCES public.checkout_sessions(session_id) ON DELETE SET NULL,
  account_id UUID REFERENCES public.accounts(account_id) ON DELETE SET NULL,
  plan_id VARCHAR(64),
  billing_interval VARCHAR(20),
  expected_amount_minor BIGINT CHECK (expected_amount_minor IS NULL OR expected_amount_minor >= 0),
  paid_amount_minor BIGINT NOT NULL CHECK (paid_amount_minor >= 0),
  provider_fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (provider_fee_minor >= 0),
  currency VARCHAR(3) NOT NULL,
  financial_status VARCHAR(32) NOT NULL
    CHECK (financial_status IN (
      'CONFIRMED',
      'PARTIALLY_REFUNDED',
      'REFUNDED',
      'DISPUTED',
      'DISPUTE_WON',
      'DISPUTE_LOST',
      'REVERSED'
    )),
  redemption_status VARCHAR(32) NOT NULL DEFAULT 'PENDING_REDEMPTION'
    CHECK (redemption_status IN (
      'PENDING_REDEMPTION',
      'REDEEMED',
      'MANUAL_REVIEW',
      'UNREDEEMABLE_REVOKED',
      'REFUND_REQUIRED',
      'CANCELLED_BEFORE_REDEEM'
    )),
  redemption_failure_reason TEXT,
  payment_channel VARCHAR(64),
  payment_method_summary JSONB,
  customer_email VARCHAR(255),
  paid_at TIMESTAMPTZ,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  redeemed_at TIMESTAMPTZ,
  provider_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_payment_transactions_provider_tx UNIQUE (provider, provider_tx_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_account
  ON public.payment_transactions(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_provider_ref
  ON public.payment_transactions(provider, provider_reference);

CREATE INDEX IF NOT EXISTS idx_payment_transactions_checkout
  ON public.payment_transactions(checkout_session_id)
  WHERE checkout_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_transactions_review
  ON public.payment_transactions(redemption_status, created_at)
  WHERE redemption_status IN ('PENDING_REDEMPTION', 'MANUAL_REVIEW', 'UNREDEEMABLE_REVOKED', 'REFUND_REQUIRED');

-- 3. Extend subscriptions for nullable billing_interval, payment linkage, and prepaid model
ALTER TABLE public.subscriptions
  ALTER COLUMN provider_subscription_id DROP NOT NULL;

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS billing_interval VARCHAR(20),
  ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN,
  ADD COLUMN IF NOT EXISTS latest_payment_id UUID REFERENCES public.payment_transactions(payment_id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_subscriptions_billing_interval'
  ) THEN
    ALTER TABLE public.subscriptions
      ADD CONSTRAINT chk_subscriptions_billing_interval
      CHECK (billing_interval IS NULL OR billing_interval IN ('monthly', 'annual'));
  END IF;
END $$;

ALTER TABLE public.subscriptions
  DROP CONSTRAINT IF EXISTS subscriptions_status_check;

ALTER TABLE public.subscriptions
  ADD CONSTRAINT subscriptions_status_check
  CHECK (status IN ('ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED', 'SUSPENDED'));

-- 4. Append-only subscription period history (1 payment -> at most 1 granted period)
CREATE TABLE IF NOT EXISTS public.subscription_periods (
  period_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id UUID NOT NULL REFERENCES public.subscriptions(subscription_id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  payment_id UUID REFERENCES public.payment_transactions(payment_id) ON DELETE RESTRICT,
  plan_id VARCHAR(50) NOT NULL,
  billing_interval VARCHAR(20) CHECK (billing_interval IS NULL OR billing_interval IN ('monthly', 'annual')),
  change_type VARCHAR(32) NOT NULL
    CHECK (change_type IN (
      'INITIAL',
      'RENEWAL',
      'EXTENSION',
      'UPGRADE',
      'DOWNGRADE',
      'REACTIVATION',
      'REVOCATION',
      'ADMIN_ADJUSTMENT'
    )),
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_subscription_periods_range CHECK (period_end >= period_start)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_subscription_periods_payment
  ON public.subscription_periods(payment_id)
  WHERE payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_subscription_periods_sub
  ON public.subscription_periods(subscription_id, period_start DESC);

CREATE INDEX IF NOT EXISTS idx_subscription_periods_account
  ON public.subscription_periods(account_id, period_start DESC);

-- 5. Extend invoices with nullable payment_id, period link, provider, and minor-unit amounts
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES public.payment_transactions(payment_id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS subscription_period_id UUID REFERENCES public.subscription_periods(period_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS provider VARCHAR(32),
  ADD COLUMN IF NOT EXISTS amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS subtotal_minor BIGINT,
  ADD COLUMN IF NOT EXISTS tax_amount_minor BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_invoices_payment_id'
  ) THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT uq_invoices_payment_id UNIQUE (payment_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_invoices_minor_amounts'
  ) THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT chk_invoices_minor_amounts
      CHECK (
        (amount_minor IS NULL OR amount_minor >= 0) AND
        (subtotal_minor IS NULL OR subtotal_minor >= 0) AND
        (tax_amount_minor IS NULL OR tax_amount_minor >= 0)
      );
  END IF;
END $$;

-- 6. Prepare payment_events for provider-scoped identity & nullable account_id
--    Existing UNIQUE(provider_event_id) and UNIQUE(idempotency_key) constraints are intentionally retained
--    for rolling-deployment compatibility with Stage 0/pre-Stage 3 writers.
ALTER TABLE public.payment_events
  ALTER COLUMN account_id DROP NOT NULL;

ALTER TABLE public.payment_events
  ADD COLUMN IF NOT EXISTS provider_tx_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS checkout_reference VARCHAR(255),
  ADD COLUMN IF NOT EXISTS raw_payload JSONB,
  ADD COLUMN IF NOT EXISTS error_message TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'uq_payment_events_provider_event'
  ) THEN
    ALTER TABLE public.payment_events
      ADD CONSTRAINT uq_payment_events_provider_event UNIQUE (provider, provider_event_id);
  END IF;
END $$;

ALTER TABLE public.payment_events
  DROP CONSTRAINT IF EXISTS payment_events_status_check;

ALTER TABLE public.payment_events
  ADD CONSTRAINT payment_events_status_check
  CHECK (status IN (
    'RECEIVED',
    'PROCESSING',
    'PROCESSED',
    'FAILED',
    'IGNORED',
    'FAILED_PERMANENT',
    'DEAD_LETTERED'
  ));

CREATE INDEX IF NOT EXISTS idx_payment_events_checkout_ref
  ON public.payment_events(checkout_reference)
  WHERE checkout_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_events_provider_tx
  ON public.payment_events(provider, provider_tx_id)
  WHERE provider_tx_id IS NOT NULL;

-- 7. Refunds & Payment Disputes
CREATE TABLE IF NOT EXISTS public.refunds (
  refund_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL REFERENCES public.payment_transactions(payment_id) ON DELETE RESTRICT,
  invoice_id VARCHAR(100) REFERENCES public.invoices(id) ON DELETE SET NULL,
  refund_request_id UUID REFERENCES public.refund_requests(request_id) ON DELETE SET NULL,
  account_id UUID REFERENCES public.accounts(account_id) ON DELETE SET NULL,
  provider VARCHAR(32) NOT NULL,
  provider_refund_id VARCHAR(255),
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency VARCHAR(3) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  reason TEXT,
  initiated_by_type VARCHAR(20) CHECK (initiated_by_type IN ('SYSTEM', 'ADMIN', 'PROVIDER')),
  initiated_by_id VARCHAR(100),
  provider_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_refunds_provider_refund UNIQUE (provider, provider_refund_id)
);

CREATE INDEX IF NOT EXISTS idx_refunds_payment
  ON public.refunds(payment_id);

CREATE INDEX IF NOT EXISTS idx_refunds_account
  ON public.refunds(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.payment_disputes (
  dispute_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID REFERENCES public.payment_transactions(payment_id) ON DELETE SET NULL,
  account_id UUID REFERENCES public.accounts(account_id) ON DELETE SET NULL,
  provider VARCHAR(32) NOT NULL,
  provider_dispute_id VARCHAR(255) NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency VARCHAR(3) NOT NULL,
  status VARCHAR(32) NOT NULL
    CHECK (status IN ('OPEN', 'EVIDENCE_SUBMITTED', 'WON', 'LOST', 'CLOSED')),
  reason TEXT,
  due_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  provider_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_payment_disputes_provider_dispute UNIQUE (provider, provider_dispute_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_disputes_payment
  ON public.payment_disputes(payment_id);

CREATE INDEX IF NOT EXISTS idx_payment_disputes_account
  ON public.payment_disputes(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_disputes_status
  ON public.payment_disputes(status)
  WHERE status IN ('OPEN', 'EVIDENCE_SUBMITTED');

-- 8. Operator Manual-Review Cases
CREATE TABLE IF NOT EXISTS public.payment_review_cases (
  case_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id UUID NOT NULL UNIQUE REFERENCES public.payment_transactions(payment_id) ON DELETE RESTRICT,
  account_id UUID REFERENCES public.accounts(account_id) ON DELETE SET NULL,
  case_type VARCHAR(48) NOT NULL
    CHECK (case_type IN (
      'UNDERPAID',
      'OVERPAID',
      'CURRENCY_MISMATCH',
      'INACTIVE_PLAN',
      'REVOKED_LICENSE',
      'UNATTRIBUTED_PAYMENT',
      'DUPLICATE_CHECKOUT_PAYMENT',
      'REDEMPTION_ERROR'
    )),
  status VARCHAR(32) NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED_GRANTED', 'RESOLVED_REFUNDED', 'DISMISSED')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  notes TEXT,
  assigned_to UUID REFERENCES public.admin_users(admin_id) ON DELETE SET NULL,
  resolved_by UUID REFERENCES public.admin_users(admin_id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payment_review_cases_open
  ON public.payment_review_cases(status, created_at)
  WHERE status IN ('OPEN', 'IN_PROGRESS');

-- 9. Reconciliation Runs & Discrepancies
CREATE TABLE IF NOT EXISTS public.reconciliation_runs (
  run_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider VARCHAR(32) NOT NULL,
  run_type VARCHAR(32) NOT NULL
    CHECK (run_type IN ('PENDING_CHECKOUT_SWEEP', 'TRANSACTION_SYNC', 'DAILY_DEEP_AUDIT')),
  window_start TIMESTAMPTZ NOT NULL,
  window_end TIMESTAMPTZ NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'RUNNING'
    CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_provider
  ON public.reconciliation_runs(provider, started_at DESC);

CREATE TABLE IF NOT EXISTS public.reconciliation_discrepancies (
  discrepancy_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id UUID REFERENCES public.reconciliation_runs(run_id) ON DELETE SET NULL,
  provider VARCHAR(32) NOT NULL,
  discrepancy_type VARCHAR(48) NOT NULL
    CHECK (discrepancy_type IN (
      'PROVIDER_TX_MISSING_LOCAL',
      'LOCAL_TX_MISSING_AT_PROVIDER',
      'AMOUNT_MISMATCH',
      'CURRENCY_MISMATCH',
      'REFUND_MISSING_LOCAL',
      'DISPUTE_MISSING_LOCAL',
      'UNBACKED_ENTITLEMENT',
      'STALE_CHECKOUT'
    )),
  provider_tx_id VARCHAR(255),
  reference VARCHAR(255),
  payment_id UUID REFERENCES public.payment_transactions(payment_id) ON DELETE SET NULL,
  checkout_session_id UUID REFERENCES public.checkout_sessions(session_id) ON DELETE SET NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'AUTO_RESOLVED', 'ACKNOWLEDGED', 'RESOLVED', 'IGNORED')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolved_by UUID REFERENCES public.admin_users(admin_id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_recon_open_discrepancy
  ON public.reconciliation_discrepancies (provider, discrepancy_type, COALESCE(provider_tx_id, reference, ''))
  WHERE status IN ('OPEN', 'ACKNOWLEDGED');

CREATE INDEX IF NOT EXISTS idx_recon_discrepancies_status
  ON public.reconciliation_discrepancies(status, created_at DESC);

-- 10. Outbox Dead-Letter & Replay Metadata
ALTER TABLE public.outbox_events
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS dead_lettered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS replayed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS replayed_by UUID REFERENCES public.admin_users(admin_id) ON DELETE SET NULL;

ALTER TABLE public.outbox_events
  DROP CONSTRAINT IF EXISTS outbox_events_status_check;

ALTER TABLE public.outbox_events
  ADD CONSTRAINT outbox_events_status_check
  CHECK (status IN ('PENDING', 'PROCESSING', 'DELIVERED', 'FAILED', 'DEAD_LETTERED'));
