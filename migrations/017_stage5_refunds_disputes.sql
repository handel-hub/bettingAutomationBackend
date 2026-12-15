-- 017_stage5_refunds_disputes.sql
-- Stage 5: Durable refund state machine, dispute lifecycle, reversal accounting,
-- partial refund tracking on payment_transactions & invoices, and audit event types.
-- Additive and safe for existing populated databases.

-- 1. Track cumulative confirmed refunds on payment_transactions
ALTER TABLE public.payment_transactions
  ADD COLUMN IF NOT EXISTS refunded_amount_minor BIGINT NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_payment_transactions_refunded_minor'
  ) THEN
    ALTER TABLE public.payment_transactions
      ADD CONSTRAINT chk_payment_transactions_refunded_minor
      CHECK (refunded_amount_minor >= 0);
  END IF;
END $$;

-- 2. Invoices: distinguish PartiallyRefunded and track refunded_amount_minor + dispute_status separately from Refunded
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS refunded_amount_minor BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS dispute_status VARCHAR(32);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_invoices_refunded_minor'
  ) THEN
    ALTER TABLE public.invoices
      ADD CONSTRAINT chk_invoices_refunded_minor
      CHECK (refunded_amount_minor >= 0);
  END IF;
END $$;

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_status_check;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('Paid', 'Failed', 'Pending', 'PartiallyRefunded', 'Refunded', 'Void'));

-- 3. Refunds: expand state machine & add confirmed amount, approval, error, and entitlement adjustment tracking
ALTER TABLE public.refunds
  ADD COLUMN IF NOT EXISTS confirmed_amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES public.admin_users(admin_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS entitlement_adjusted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS entitlement_adjustment_action VARCHAR(48);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_refunds_confirmed_amount_minor'
  ) THEN
    ALTER TABLE public.refunds
      ADD CONSTRAINT chk_refunds_confirmed_amount_minor
      CHECK (confirmed_amount_minor IS NULL OR (confirmed_amount_minor >= 0 AND confirmed_amount_minor <= amount_minor));
  END IF;
END $$;

ALTER TABLE public.refunds
  DROP CONSTRAINT IF EXISTS refunds_status_check;

ALTER TABLE public.refunds
  ADD CONSTRAINT refunds_status_check
  CHECK (status IN ('REQUESTED', 'APPROVED', 'PROCESSING', 'PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED'));

CREATE INDEX IF NOT EXISTS idx_refunds_payment_status
  ON public.refunds(payment_id, status);

-- 4. Payment Disputes: track category, evidence workflow, resolution, timestamps, and entitlement adjustment
ALTER TABLE public.payment_disputes
  ADD COLUMN IF NOT EXISTS category VARCHAR(64),
  ADD COLUMN IF NOT EXISTS evidence_status VARCHAR(32) NOT NULL DEFAULT 'NOT_SUBMITTED',
  ADD COLUMN IF NOT EXISTS evidence_details JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS resolution VARCHAR(64),
  ADD COLUMN IF NOT EXISTS provider_created_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_event_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS entitlement_adjusted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS entitlement_adjustment_action VARCHAR(48);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_payment_disputes_evidence_status'
  ) THEN
    ALTER TABLE public.payment_disputes
      ADD CONSTRAINT chk_payment_disputes_evidence_status
      CHECK (evidence_status IN ('NOT_SUBMITTED', 'SUBMITTED', 'MANUAL_DASHBOARD_REQUIRED', 'NOT_CONTESTED'));
  END IF;
END $$;

-- 5. Expand payment_review_cases case_type for unmatched refunds/disputes, reversals, and adjustments
ALTER TABLE public.payment_review_cases
  DROP CONSTRAINT IF EXISTS payment_review_cases_case_type_check;

ALTER TABLE public.payment_review_cases
  ADD CONSTRAINT payment_review_cases_case_type_check
  CHECK (case_type IN (
    'UNDERPAID',
    'OVERPAID',
    'CURRENCY_MISMATCH',
    'INACTIVE_PLAN',
    'REVOKED_LICENSE',
    'UNATTRIBUTED_PAYMENT',
    'DUPLICATE_CHECKOUT_PAYMENT',
    'PROVIDER_TX_ID_MISMATCH',
    'VERIFICATION_CONFLICT',
    'AMOUNT_DISCREPANCY',
    'REDEMPTION_ERROR',
    'UNMATCHED_REFUND',
    'UNMATCHED_DISPUTE',
    'DISPUTE_REVIEW',
    'REVERSAL_REVIEW',
    'PARTIAL_REFUND_REVIEW',
    'ENTITLEMENT_ADJUSTMENT_REVIEW'
  ));

-- 6. Expand security_events event_type check constraint for Stage 5 financial adjustments
ALTER TABLE public.security_events
  DROP CONSTRAINT IF EXISTS security_events_event_type_check;

ALTER TABLE public.security_events
  ADD CONSTRAINT security_events_event_type_check
  CHECK (event_type IN (
    'LOGIN_SUCCESS','LOGIN_FAILURE','SESSION_RENEWED','SESSION_EXPIRED','SESSION_REVOKED',
    'LICENSE_CHANGED','LICENSE_REVOKED','LICENSE_CREATED','LICENSE_SUSPENDED','LICENSE_REACTIVATED',
    'MACHINE_IDENTITY_CHANGED','MACHINE_REGISTERED','MACHINE_REVOKED','MACHINE_CLONE_DETECTED',
    'KEY_ROTATED','SERVER_KEY_CHANGED','INTEGRITY_FAILURE','ROLLBACK_DETECTED','CLOCK_ANOMALY',
    'STORAGE_CORRUPTION','UNAUTHORIZED_IPC','AUTHORIZATION_GRANTED','AUTHORIZATION_REVOKED',
    'AUTHORIZATION_EXPIRED','PAYMENT_RECEIVED','PAYMENT_FAILED','PAYMENT_REFUNDED',
    'PAYMENT_REVERSED','PAYMENT_DISPUTED','DISPUTE_UPDATED','DISPUTE_RESOLVED',
    'ACCOUNT_LOCKED','ACCOUNT_SUSPENDED','ACCOUNT_REINSTATED','ADMIN_ACTION',
    'CIRCUIT_BREAKER_TRIGGERED','CIRCUIT_BREAKER_OVERRIDDEN','RECONCILIATION_PERFORMED',
    'GENERATION_COUNTER_FORGERY','REVOCATION_CASCADE'
  ));
