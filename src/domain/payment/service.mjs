// @ts-check
import crypto from 'crypto';
import { getProvider } from './provider.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { canonicalStringify } from '../../protocol/canonical.mjs';
import { sha256 } from '../../crypto/hashing.mjs';
import { findCheckoutSessionByIdempotency } from './transaction-repository.mjs';

/** @type {Map<string, { accountId: string, planId: string, billingInterval: string, customerEmail?: string, expectedAmount?: number, createdAt: number }>} */
const initiatedCheckoutBindings = new Map();

/**
 * Record an authoritative server-side binding between a checkout reference and the initiating account/plan.
 * @param {string} reference
 * @param {{ accountId: string, planId: string, billingInterval?: string, customerEmail?: string, expectedAmount?: number, createdAt?: number }} binding
 */
export function recordCheckoutBinding(reference, binding) {
  if (!reference || !binding?.accountId) return;
  const key = String(reference).trim();
  if (!key) return;
  initiatedCheckoutBindings.set(key, {
    accountId: String(binding.accountId),
    planId: String(binding.planId || 'pro').toLowerCase(),
    billingInterval: String(binding.billingInterval || 'monthly').toLowerCase(),
    customerEmail: binding.customerEmail ? String(binding.customerEmail).trim().toLowerCase() : undefined,
    expectedAmount: binding.expectedAmount,
    createdAt: binding.createdAt || Date.now()
  });
}

/**
 * Retrieve the authoritative checkout binding for a reference, if one was recorded.
 * @param {string} reference
 */
export function getCheckoutBinding(reference) {
  if (!reference) return null;
  return initiatedCheckoutBindings.get(String(reference).trim()) || null;
}

/**
 * Create and persist an immutable checkout commercial snapshot, then initialize provider checkout.
 *
 * @param {{ accountId: string, planId: string, billingInterval?: string, returnUrl: string, idempotencyKey: string, providerName?: string }} params
 */
export async function createCheckoutSnapshot({
  accountId,
  planId,
  billingInterval = 'monthly',
  returnUrl,
  idempotencyKey,
  providerName = undefined
}) {
  const pool = getPool();
  const targetPlanId = String(planId || '').trim().toLowerCase();
  const interval = String(billingInterval || 'monthly').trim().toLowerCase();

  if (interval !== 'monthly' && interval !== 'annual') {
    const err = new Error(`Unsupported billingInterval: ${billingInterval}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_BILLING_INTERVAL';
    throw err;
  }

  const planRes = await pool.query(
    'SELECT * FROM subscription_plans WHERE LOWER(plan_id) = $1 AND is_active = true',
    [targetPlanId]
  );
  const plan = planRes.rows[0];
  if (!plan) {
    const err = new Error(`Unknown or inactive subscription plan: ${targetPlanId}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN';
    throw err;
  }

  const majorPrice = interval === 'annual' ? Number(plan.annual_price) : Number(plan.monthly_price);
  if (!Number.isFinite(majorPrice) || majorPrice <= 0) {
    const err = new Error(`Invalid pricing configured for plan ${plan.plan_id} (${interval})`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN_PRICING';
    throw err;
  }

  // Reject checkout upfront if the account's local license is administratively REVOKED (F-20).
  // Keygen CE is retired and never consulted.
  const licCheck = await pool.query(
    `SELECT status FROM licenses WHERE account_id = $1 ORDER BY expires_at DESC NULLS LAST, created_at DESC LIMIT 1`,
    [accountId]
  );
  if (licCheck.rows.length > 0 && licCheck.rows[0].status === 'REVOKED') {
    const err = new Error('License has been administratively revoked and cannot initiate new checkouts without administrator clearance');
    // @ts-ignore
    err.status = 403;
    // @ts-ignore
    err.code = 'LICENSE_REVOKED';
    throw err;
  }

  const expectedAmountMinor = Math.round(majorPrice * 100);
  const currency = String(plan.currency || 'NGN').trim().toUpperCase();
  const taxRate = plan.tax_rate !== null && plan.tax_rate !== undefined ? Number(plan.tax_rate) : 0;
  const planName = String(plan.name || plan.plan_id);
  const requestHash = sha256(canonicalStringify({
    planId: plan.plan_id,
    billingInterval: interval
  }));

  // Check idempotency key against persisted checkout_sessions snapshot
  const existingSess = await findCheckoutSessionByIdempotency(pool, accountId, idempotencyKey);
  if (existingSess) {
    if (existingSess.request_hash && existingSess.request_hash !== requestHash) {
      const err = new Error('Idempotency-Key was already used for a different checkout plan or interval');
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'IDEMPOTENCY_KEY_CONFLICT';
      throw err;
    }

    const snapAmountMinor = existingSess.expected_amount_minor !== null && existingSess.expected_amount_minor !== undefined
      ? Number(existingSess.expected_amount_minor)
      : expectedAmountMinor;

    return {
      sessionId: existingSess.session_id,
      checkoutUrl: existingSess.action?.url || null,
      authorizationUrl: existingSess.action?.url || null,
      reference: existingSess.reference,
      accessCode: existingSess.provider_access_code || existingSess.reference,
      amount: snapAmountMinor / 100,
      amountMinor: snapAmountMinor,
      currency: existingSess.currency || currency,
      currencySymbol: plan.currency_symbol || '₦',
      planName: existingSess.plan_name || planName,
      billingInterval: existingSess.billing_interval || interval,
      status: existingSess.status.toLowerCase(),
      replayed: true
    };
  }

  let customerEmail = 'operator@bettingautomation.io';
  const accRes = await pool.query('SELECT email FROM accounts WHERE account_id = $1', [accountId]);
  if (accRes.rows[0]?.email) {
    customerEmail = accRes.rows[0].email;
  }

  const effectiveProvider = providerName || process.env.PAYMENT_PROVIDER || 'paystack';
  const reference = `hdl_${accountId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

  const provider = getProvider();
  const checkoutUrl = await provider.createCheckoutSession(
    accountId,
    plan.plan_id,
    returnUrl,
    interval,
    {
      reference,
      amountMinor: expectedAmountMinor,
      currency,
      customerEmail
    }
  );

  // If Flutterwave or Stub embedded its own tx_ref in URL, prefer our generated reference if present, else extracted
  const txRefMatch = typeof checkoutUrl === 'string' ? checkoutUrl.match(/[?&]tx_ref=([^&#]+)/) : null;
  const payMatch = typeof checkoutUrl === 'string' ? checkoutUrl.match(/\/pay\/([^?&#]+)/) : null;
  const resolvedRef = txRefMatch
    ? decodeURIComponent(txRefMatch[1])
    : (payMatch ? payMatch[1] : reference);

  const actionPayload = { kind: 'redirect', url: checkoutUrl };
  const insertedSess = await pool.query(
    `INSERT INTO checkout_sessions (
       account_id, plan_id, plan_name, billing_interval, idempotency_key, request_hash,
       provider, reference, provider_reference, expected_amount_minor, currency, tax_rate,
       status, action, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'REQUIRES_ACTION', $13, now() + interval '24 hours')
     ON CONFLICT (account_id, idempotency_key) DO UPDATE SET updated_at = now()
     RETURNING *`,
    [
      accountId,
      plan.plan_id,
      planName,
      interval,
      String(idempotencyKey),
      requestHash,
      effectiveProvider,
      resolvedRef,
      resolvedRef,
      expectedAmountMinor,
      currency,
      taxRate,
      JSON.stringify(actionPayload)
    ]
  );

  const saved = insertedSess.rows[0];
  recordCheckoutBinding(resolvedRef, {
    accountId,
    planId: plan.plan_id,
    billingInterval: interval,
    customerEmail,
    expectedAmount: majorPrice
  });

  return {
    sessionId: saved.session_id,
    checkoutUrl,
    authorizationUrl: checkoutUrl,
    reference: saved.reference,
    accessCode: saved.provider_access_code || saved.reference,
    amount: expectedAmountMinor / 100,
    amountMinor: expectedAmountMinor,
    currency,
    currencySymbol: plan.currency_symbol || '₦',
    planName,
    billingInterval: interval,
    status: saved.status.toLowerCase(),
    replayed: false
  };
}

/**
 * Backward-compatible checkout initiation wrapper returning the hosted checkout URL.
 * @param {string} accountId
 * @param {string} planId
 * @param {string} returnUrl
 * @param {string} idempotencyKey
 * @param {string} [billingInterval='monthly']
 * @returns {Promise<string>}
 */
export async function initiateCheckout(accountId, planId, returnUrl, idempotencyKey, billingInterval = 'monthly') {
  const result = await createCheckoutSnapshot({
    accountId,
    planId,
    billingInterval,
    returnUrl,
    idempotencyKey
  });
  return result.checkoutUrl;
}

