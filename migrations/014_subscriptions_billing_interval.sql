-- 014_subscriptions_billing_interval.sql
-- Adds billing_interval column expected by billing/repository.mjs and billing.mjs.

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS billing_interval VARCHAR(20) NOT NULL DEFAULT 'monthly';
