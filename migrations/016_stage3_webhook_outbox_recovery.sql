-- 016_stage3_webhook_outbox_recovery.sql
-- Stage 3: Provider-scoped webhook deduplication (drop legacy global single-column unique
-- constraints on payment_events while keeping uq_payment_events_provider_event),
-- link payment_events & outbox_events to payment_transactions/checkout_sessions,
-- and add DLQ index for administrative inspection/replay.

-- 1. Drop legacy global unique constraints on payment_events so:
--    (a) two providers can share numeric event IDs, and
--    (b) multiple events (e.g., failed attempt then successful retry) can share a tx_ref.
ALTER TABLE public.payment_events
  DROP CONSTRAINT IF EXISTS payment_events_provider_event_id_key,
  DROP CONSTRAINT IF EXISTS payment_events_idempotency_key_key;

-- Ensure composite provider-scoped uniqueness exists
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
  ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES public.payment_transactions(payment_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS checkout_session_id UUID REFERENCES public.checkout_sessions(session_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_payment_events_payment_id
  ON public.payment_events(payment_id)
  WHERE payment_id IS NOT NULL;

-- 2. Link outbox_events to payment_events and index dead-lettered events
ALTER TABLE public.outbox_events
  ADD COLUMN IF NOT EXISTS payment_event_id UUID REFERENCES public.payment_events(event_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_dead_lettered
  ON public.outbox_events(status, dead_lettered_at DESC, created_at DESC)
  WHERE status IN ('DEAD_LETTERED', 'FAILED');
