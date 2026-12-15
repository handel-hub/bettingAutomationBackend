-- 015_stage2_payment_lifecycle.sql
-- Stage 2: Separate financial, verification, and entitlement/redemption state machines,
-- add recurring subscription linkage on payment_transactions, and enrich payment_review_cases
-- with checkout/amount discrepancy context.

-- 1. Extend payment_transactions with separate verification_status, verification_metadata,
--    subscription_id (for recurring renewal linkage), and Stage 2 state-machine values.
ALTER TABLE public.payment_transactions
  ADD COLUMN IF NOT EXISTS verification_status VARCHAR(32) NOT NULL DEFAULT 'NOT_VERIFIED',
  ADD COLUMN IF NOT EXISTS verification_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS subscription_id UUID REFERENCES public.subscriptions(subscription_id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_payment_transactions_verification_status'
  ) THEN
    ALTER TABLE public.payment_transactions
      ADD CONSTRAINT chk_payment_transactions_verification_status
      CHECK (verification_status IN (
        'NOT_VERIFIED',
        'VERIFYING',
        'VERIFIED',
        'VERIFICATION_FAILED',
        'REQUIRES_REVIEW'
      ));
  END IF;
END $$;

ALTER TABLE public.payment_transactions
  DROP CONSTRAINT IF EXISTS payment_transactions_financial_status_check;

ALTER TABLE public.payment_transactions
  ADD CONSTRAINT payment_transactions_financial_status_check
  CHECK (financial_status IN (
    'PENDING',
    'SUCCESSFUL',
    'FAILED',
    'CONFIRMED',
    'PARTIALLY_REFUNDED',
    'REFUNDED',
    'DISPUTED',
    'DISPUTE_WON',
    'DISPUTE_LOST',
    'REVERSED'
  ));

ALTER TABLE public.payment_transactions
  DROP CONSTRAINT IF EXISTS payment_transactions_redemption_status_check;

ALTER TABLE public.payment_transactions
  ADD CONSTRAINT payment_transactions_redemption_status_check
  CHECK (redemption_status IN (
    'NOT_ELIGIBLE',
    'PENDING',
    'PENDING_REDEMPTION',
    'PROCESSING',
    'REDEEMED',
    'REQUIRES_REVIEW',
    'MANUAL_REVIEW',
    'UNREDEEMABLE_REVOKED',
    'REFUND_REQUIRED',
    'CANCELLED_BEFORE_REDEEM',
    'FAILED'
  ));

CREATE INDEX IF NOT EXISTS idx_payment_transactions_subscription
  ON public.payment_transactions(subscription_id)
  WHERE subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_transactions_verification
  ON public.payment_transactions(verification_status)
  WHERE verification_status IN ('NOT_VERIFIED', 'VERIFYING', 'VERIFICATION_FAILED', 'REQUIRES_REVIEW');

-- 2. Enrich payment_review_cases with checkout session, expected/actual minor amounts,
--    currency, and allow nullable payment_id for pre-payment verification conflicts.
ALTER TABLE public.payment_review_cases
  ALTER COLUMN payment_id DROP NOT NULL;

ALTER TABLE public.payment_review_cases
  ADD COLUMN IF NOT EXISTS checkout_session_id UUID REFERENCES public.checkout_sessions(session_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS expected_amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS actual_amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS currency VARCHAR(3);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_payment_review_cases_amounts'
  ) THEN
    ALTER TABLE public.payment_review_cases
      ADD CONSTRAINT chk_payment_review_cases_amounts
      CHECK (
        (expected_amount_minor IS NULL OR expected_amount_minor >= 0) AND
        (actual_amount_minor IS NULL OR actual_amount_minor >= 0)
      );
  END IF;
END $$;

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
    'REDEMPTION_ERROR'
  ));

CREATE INDEX IF NOT EXISTS idx_payment_review_cases_checkout
  ON public.payment_review_cases(checkout_session_id)
  WHERE checkout_session_id IS NOT NULL;
