-- 013_checkout_sessions_and_refunds.sql
-- Adds persisted checkout_sessions for idempotency & polling (INT-007),
-- refund_requests + expanded invoice statuses (INT-009),
-- and optional account_id on support_tickets for guest contact (INT-011).

CREATE TABLE IF NOT EXISTS public.checkout_sessions (
  session_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  plan_id VARCHAR(64) NOT NULL,
  billing_interval VARCHAR(20) NOT NULL DEFAULT 'monthly',
  idempotency_key VARCHAR(128) NOT NULL,
  provider VARCHAR(32) NOT NULL,
  reference VARCHAR(255) NOT NULL UNIQUE,
  status VARCHAR(32) NOT NULL DEFAULT 'REQUIRES_ACTION'
    CHECK (status IN ('REQUIRES_ACTION', 'PROCESSING', 'SUCCEEDED', 'FAILED')),
  action JSONB,
  receipt_id VARCHAR(128),
  failure_code VARCHAR(64),
  failure_message TEXT,
  charged BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_account_id
  ON public.checkout_sessions(account_id, created_at DESC);

ALTER TABLE public.invoices
  DROP CONSTRAINT IF EXISTS invoices_status_check;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('Paid', 'Failed', 'Pending', 'Refunded', 'Void'));

CREATE TABLE IF NOT EXISTS public.refund_requests (
  request_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id VARCHAR(100) NOT NULL,
  account_id UUID NOT NULL REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'approved', 'declined', 'paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.support_tickets
  ALTER COLUMN account_id DROP NOT NULL;

ALTER TABLE public.support_tickets
  ADD COLUMN IF NOT EXISTS guest_email VARCHAR(255),
  ADD COLUMN IF NOT EXISTS receipt_number VARCHAR(100);
