-- 019_seat_recovery_tokens.sql
-- Short-lived, single-use, account-bound tokens scoped strictly to seat conflict recovery.
-- Cannot be accepted as general operator session tokens.

CREATE TABLE IF NOT EXISTS public.seat_recovery_tokens (
  token_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  account_id UUID NOT NULL REFERENCES public.accounts(account_id) ON DELETE CASCADE,
  requesting_machine_id UUID REFERENCES public.machines(machine_id) ON DELETE SET NULL,
  scope VARCHAR(64) NOT NULL DEFAULT 'SEAT_RECOVERY' CHECK (scope = 'SEAT_RECOVERY'),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_seat_recovery_tokens_account
  ON public.seat_recovery_tokens(account_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_seat_recovery_tokens_active
  ON public.seat_recovery_tokens(token_hash)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
