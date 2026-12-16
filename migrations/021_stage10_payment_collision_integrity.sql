-- 021_stage10_payment_collision_integrity.sql
-- Stage 10: Enforce immutable payment_transactions tenant/checkout ownership
-- and add PROVIDER_TX_COLLISION review case and security event classifications.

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
    'PROVIDER_TX_COLLISION',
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
    'PROVIDER_TX_COLLISION',
    'ACCOUNT_LOCKED','ACCOUNT_SUSPENDED','ACCOUNT_REINSTATED','ADMIN_ACTION',
    'CIRCUIT_BREAKER_TRIGGERED','CIRCUIT_BREAKER_OVERRIDDEN','RECONCILIATION_PERFORMED',
    'GENERATION_COUNTER_FORGERY','REVOCATION_CASCADE'
  ));

CREATE OR REPLACE FUNCTION public.enforce_payment_transaction_immutability()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.provider IS DISTINCT FROM NEW.provider THEN
    RAISE EXCEPTION 'payment_transactions.provider is immutable once recorded'
      USING ERRCODE = '23505';
  END IF;

  IF OLD.account_id IS NOT NULL AND NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    RAISE EXCEPTION 'payment_transactions.account_id is immutable once assigned (% -> %)', OLD.account_id, NEW.account_id
      USING ERRCODE = '23505';
  END IF;

  IF OLD.checkout_session_id IS NOT NULL AND NEW.checkout_session_id IS DISTINCT FROM OLD.checkout_session_id THEN
    RAISE EXCEPTION 'payment_transactions.checkout_session_id is immutable once assigned (% -> %)', OLD.checkout_session_id, NEW.checkout_session_id
      USING ERRCODE = '23505';
  END IF;

  IF OLD.provider_reference IS NOT NULL AND NEW.provider_reference IS DISTINCT FROM OLD.provider_reference THEN
    RAISE EXCEPTION 'payment_transactions.provider_reference is immutable once assigned (% -> %)', OLD.provider_reference, NEW.provider_reference
      USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_transactions_immutable_ownership ON public.payment_transactions;

CREATE TRIGGER trg_payment_transactions_immutable_ownership
  BEFORE UPDATE ON public.payment_transactions
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_payment_transaction_immutability();
