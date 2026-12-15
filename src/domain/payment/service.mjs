// @ts-check
import crypto from 'crypto';
import { getProvider } from './provider.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { withTransaction } from '../../persistence/transaction.mjs';
import { canonicalStringify } from '../../protocol/canonical.mjs';
import { sha256 } from '../../crypto/hashing.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { metrics } from '../../utils/metrics.mjs';

const checkoutLogger = rootLogger.child({ component: 'CheckoutService' });

const SUPPORTED_CURRENCIES = new Set(['NGN', 'USD', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR']);

/**
 * Resolve an authoritative commercial snapshot from PostgreSQL, serialize concurrent checkout
 * creation via claim-then-initialize (`INITIALIZING` -> `REQUIRES_ACTION` | `INIT_AMBIGUOUS` | `INIT_FAILED`),
 * and persist everything durably with zero process-local state.
 *
 * @param {{ accountId: string, planId: string, billingInterval?: string, returnUrl: string, idempotencyKey: string, providerName?: string, providerInstance?: any }} params
 */
export async function createCheckoutSnapshot({
  accountId,
  planId,
  billingInterval = 'monthly',
  returnUrl,
  idempotencyKey,
  providerName = undefined,
  providerInstance = undefined
}) {
  const pool = getPool();
  const targetPlanId = String(planId || '').trim().toLowerCase();
  const interval = String(billingInterval || 'monthly').trim().toLowerCase();

  if (!accountId) {
    const err = new Error('Account ID is required');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'MISSING_ACCOUNT_ID';
    throw err;
  }

  if (!targetPlanId) {
    const err = new Error('Plan ID is required');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN';
    throw err;
  }

  if (interval !== 'monthly' && interval !== 'annual') {
    metrics.recordPaymentEvent('checkout_init', 'invalid_interval');
    const err = new Error(`Unsupported billingInterval: ${billingInterval}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_BILLING_INTERVAL';
    throw err;
  }

  if (!idempotencyKey || String(idempotencyKey).trim() === '') {
    const err = new Error('Missing Idempotency-Key for checkout request');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'BE_VALIDATION_MISSING_IDEMPOTENCY_KEY';
    throw err;
  }
  const normalizedIdempotencyKey = String(idempotencyKey).trim();

  // Fail-closed pricing & license lookup (DB errors propagate loudly without any default price fallback)
  let planRes;
  try {
    planRes = await pool.query(
      'SELECT * FROM subscription_plans WHERE LOWER(plan_id) = $1 AND is_active = true',
      [targetPlanId]
    );
  } catch (dbErr) {
    metrics.recordPaymentEvent('checkout_init', 'db_error');
    checkoutLogger.error({ event: 'checkout_plan_lookup_failed', accountId, planId: targetPlanId, err: dbErr.message }, 'Checkout plan DB lookup failed');
    throw dbErr;
  }

  const plan = planRes.rows[0];
  if (!plan) {
    metrics.recordPaymentEvent('checkout_init', 'invalid_plan');
    const err = new Error(`Unknown or inactive subscription plan: ${targetPlanId}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN';
    throw err;
  }

  const rawPrice = interval === 'annual' ? plan.annual_price : plan.monthly_price;
  const majorPrice = rawPrice === null || rawPrice === undefined || String(rawPrice).trim() === ''
    ? NaN
    : Number(rawPrice);
  if (!Number.isFinite(majorPrice) || majorPrice <= 0) {
    metrics.recordPaymentEvent('checkout_init', 'invalid_pricing');
    const err = new Error(`Invalid or missing pricing configured for plan ${plan.plan_id} (${interval})`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN_PRICING';
    throw err;
  }

  const currency = String(plan.currency || '').trim().toUpperCase();
  if (!SUPPORTED_CURRENCIES.has(currency)) {
    metrics.recordPaymentEvent('checkout_init', 'unsupported_currency');
    const err = new Error(`Unsupported currency configured for plan ${plan.plan_id}: ${currency || 'NONE'}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'UNSUPPORTED_CURRENCY';
    throw err;
  }

  const expectedAmountMinor = Math.round(majorPrice * 100);
  if (!Number.isSafeInteger(expectedAmountMinor) || expectedAmountMinor <= 0) {
    const err = new Error(`Invalid minor-unit pricing for plan ${plan.plan_id}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN_PRICING';
    throw err;
  }

  // Reject checkout upfront if the account's local license is administratively REVOKED (Keygen CE retired).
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

  const taxRate = plan.tax_rate !== null && plan.tax_rate !== undefined ? Number(plan.tax_rate) : 0;
  const planName = String(plan.name || plan.plan_id);
  const requestHash = sha256(canonicalStringify({
    planId: plan.plan_id,
    billingInterval: interval,
    currency
  }));

  const effectiveProvider = String(providerName || process.env.PAYMENT_PROVIDER || 'paystack').trim().toLowerCase();
  const initialReference = `hdl_${accountId}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

  // Step 1: PostgreSQL-coordinated atomic claim (Claim-Then-Initialize)
  const claimOutcome = await withTransaction('READ COMMITTED', async (client) => {
    const accRes = await client.query('SELECT email FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);
    const customerEmail = accRes.rows[0]?.email || 'operator@bettingautomation.io';

    const insRes = await client.query(
      `INSERT INTO checkout_sessions (
         account_id, plan_id, plan_name, billing_interval, idempotency_key, request_hash,
         provider, reference, provider_reference, expected_amount_minor, currency, tax_rate,
         status, expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11, 'INITIALIZING', now() + interval '24 hours')
       ON CONFLICT (account_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        accountId,
        plan.plan_id,
        planName,
        interval,
        normalizedIdempotencyKey,
        requestHash,
        effectiveProvider,
        initialReference,
        expectedAmountMinor,
        currency,
        taxRate
      ]
    );

    if (insRes.rows.length > 0) {
      return { action: 'PROCEED_INIT', session: insRes.rows[0], customerEmail };
    }

    const existingRes = await client.query(
      `SELECT * FROM checkout_sessions WHERE account_id = $1 AND idempotency_key = $2 FOR UPDATE`,
      [accountId, normalizedIdempotencyKey]
    );
    const existing = existingRes.rows[0];

    if (existing.request_hash && existing.request_hash !== requestHash) {
      metrics.recordPaymentEvent('checkout_idempotency', 'conflict');
      const err = new Error('Idempotency-Key was already used for a different checkout plan, interval, or price');
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'IDEMPOTENCY_KEY_CONFLICT';
      throw err;
    }

    if (existing.status === 'REQUIRES_ACTION' || existing.status === 'PROCESSING' || existing.status === 'SUCCEEDED') {
      if (existing.status === 'REQUIRES_ACTION' && existing.expires_at && new Date(existing.expires_at) <= new Date()) {
        await client.query(
          `UPDATE checkout_sessions SET status = 'EXPIRED', updated_at = now() WHERE session_id = $1`,
          [existing.session_id]
        );
        const err = new Error('Checkout session has expired; use a new Idempotency-Key to start a new checkout');
        // @ts-ignore
        err.status = 409;
        // @ts-ignore
        err.code = 'CHECKOUT_SESSION_EXPIRED';
        throw err;
      }
      return { action: 'RETURN_REPLAY', session: existing, customerEmail };
    }

    if (existing.status === 'EXPIRED' || existing.status === 'CANCELLED' || existing.status === 'FAILED') {
      const err = new Error(`Checkout session is terminal (${existing.status}) and cannot be re-initialized`);
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'CHECKOUT_SESSION_TERMINAL';
      throw err;
    }

    if (existing.status === 'INITIALIZING') {
      const ageMs = Date.now() - new Date(existing.updated_at).getTime();
      if (ageMs < 30000) {
        metrics.recordPaymentEvent('checkout_init', 'concurrent_in_progress');
        const err = new Error('Checkout initiation is already in progress for this Idempotency-Key');
        // @ts-ignore
        err.status = 409;
        // @ts-ignore
        err.code = 'CHECKOUT_IN_PROGRESS';
        // @ts-ignore
        err.retryable = true;
        throw err;
      }
      // Stale crashed INITIALIZING claim older than 30s -> inspect via ambiguous recovery path before re-issuing
      return { action: 'RECOVER_AMBIGUOUS', session: existing, customerEmail };
    }

    if (existing.status === 'INIT_AMBIGUOUS') {
      return { action: 'RECOVER_AMBIGUOUS', session: existing, customerEmail };
    }

    // INIT_FAILED / ABANDONED -> re-claim with fresh reference inside lock
    const freshRef = `hdl_${accountId}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const reclaimRes = await client.query(
      `UPDATE checkout_sessions
       SET status = 'INITIALIZING',
           reference = $2,
           provider_reference = $2,
           last_error_code = NULL,
           last_error_message = NULL,
           updated_at = now()
       WHERE session_id = $1
       RETURNING *`,
      [existing.session_id, freshRef]
    );
    return { action: 'PROCEED_INIT', session: reclaimRes.rows[0], customerEmail };
  });

  if (claimOutcome.action === 'RETURN_REPLAY') {
    const s = claimOutcome.session;
    const snapAmountMinor = s.expected_amount_minor !== null && s.expected_amount_minor !== undefined
      ? Number(s.expected_amount_minor)
      : expectedAmountMinor;
    return {
      sessionId: s.session_id,
      checkoutUrl: s.action?.url || null,
      authorizationUrl: s.action?.url || null,
      reference: s.reference,
      accessCode: s.provider_access_code || s.reference,
      amount: snapAmountMinor / 100,
      amountMinor: snapAmountMinor,
      currency: s.currency || currency,
      currencySymbol: plan.currency_symbol || '₦',
      planName: s.plan_name || planName,
      billingInterval: s.billing_interval || interval,
      status: s.status.toLowerCase(),
      replayed: true
    };
  }

  const provider = providerInstance || getProvider();

  // Step 1b: If prior attempt crashed/timed out ambiguously, verify reference with provider BEFORE starting another checkout
  let activeSession = claimOutcome.session;
  if (claimOutcome.action === 'RECOVER_AMBIGUOUS') {
    if (typeof provider.verifyTransaction === 'function') {
      try {
        const checkTx = await provider.verifyTransaction(activeSession.reference);
        const rawSt = String(checkTx?.data?.status || '').trim().toLowerCase();
        if (rawSt === 'success' || rawSt === 'successful') {
          const { verifyAndRecordPayment } = await import('./verification-service.mjs');
          const ver = await verifyAndRecordPayment({
            reference: activeSession.reference,
            callerAccountId: accountId,
            providerName: activeSession.provider,
            source: 'checkout_recovery',
            providerInstance: provider
          });
          if (ver.verified) {
            return {
              sessionId: activeSession.session_id,
              checkoutUrl: activeSession.action?.url || null,
              authorizationUrl: activeSession.action?.url || null,
              reference: activeSession.reference,
              accessCode: activeSession.provider_access_code || activeSession.reference,
              amount: Number(activeSession.expected_amount_minor) / 100,
              amountMinor: Number(activeSession.expected_amount_minor),
              currency: activeSession.currency || currency,
              currencySymbol: plan.currency_symbol || '₦',
              planName: activeSession.plan_name || planName,
              billingInterval: activeSession.billing_interval || interval,
              status: 'succeeded',
              replayed: true
            };
          }
          const revErr = new Error(ver.error || 'Recovered payment for ambiguous checkout requires manual review');
          // @ts-ignore
          revErr.status = 409;
          // @ts-ignore
          revErr.code = ver.code || 'CHECKOUT_PAYMENT_REQUIRES_REVIEW';
          throw revErr;
        }
      } catch (verifyErr) {
        const msg = String(verifyErr?.message || '');
        const isNotFound = msg.includes('HTTP_404') || msg.toLowerCase().includes('not found');
        if (!isNotFound) {
          metrics.recordPaymentEvent('checkout_init', 'ambiguous_verify_failed');
          const err = new Error('Previous checkout attempt has an unresolved provider status; retry later or use a new Idempotency-Key');
          // @ts-ignore
          err.status = 503;
          // @ts-ignore
          err.code = 'CHECKOUT_AMBIGUOUS_RETRY_LATER';
          // @ts-ignore
          err.retryable = true;
          throw err;
        }
      }
    } else {
      const err = new Error('Previous checkout attempt has an unresolved provider status');
      // @ts-ignore
      err.status = 503;
      // @ts-ignore
      err.code = 'CHECKOUT_AMBIGUOUS_RETRY_LATER';
      throw err;
    }

    // Confirmed absent at provider -> re-claim session to INITIALIZING with fresh reference
    const freshRef = `hdl_${accountId}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const reclaimRes = await pool.query(
      `UPDATE checkout_sessions
       SET status = 'INITIALIZING',
           reference = $2,
           provider_reference = $2,
           ambiguous_at = NULL,
           updated_at = now()
       WHERE session_id = $1 AND status IN ('INIT_AMBIGUOUS', 'INITIALIZING')
       RETURNING *`,
      [activeSession.session_id, freshRef]
    );
    if (reclaimRes.rows.length === 0) {
      const err = new Error('Checkout recovery raced with another worker');
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'CHECKOUT_IN_PROGRESS';
      throw err;
    }
    activeSession = reclaimRes.rows[0];
  }

  // Step 2: Call payment provider outside PostgreSQL transaction
  let checkoutUrl;
  try {
    checkoutUrl = await provider.createCheckoutSession(
      accountId,
      plan.plan_id,
      returnUrl,
      interval,
      {
        reference: activeSession.reference,
        amountMinor: expectedAmountMinor,
        currency,
        customerEmail: claimOutcome.customerEmail
      }
    );
  } catch (provErr) {
    const safeMsg = String(provErr?.message || 'Provider checkout error').replace(/<[^>]*>/g, ' ').slice(0, 400);
    const isTimeoutOrAmbiguous = Boolean(
      provErr?.name === 'TimeoutError' ||
      provErr?.name === 'AbortError' ||
      provErr?.isTimeout ||
      provErr?.retryable ||
      safeMsg.toLowerCase().includes('timeout')
    );

    if (isTimeoutOrAmbiguous) {
      metrics.recordPaymentEvent('checkout_init', 'ambiguous_timeout');
      await pool.query(
        `UPDATE checkout_sessions
         SET status = 'INIT_AMBIGUOUS',
             ambiguous_at = now(),
             last_error_code = 'PROVIDER_TIMEOUT',
             last_error_message = $2,
             updated_at = now()
         WHERE session_id = $1`,
        [activeSession.session_id, safeMsg]
      ).catch(() => {});
      checkoutLogger.warn({
        event: 'checkout_init_ambiguous_timeout',
        checkoutSessionId: activeSession.session_id,
        accountId,
        provider: effectiveProvider,
        reference: activeSession.reference
      }, safeMsg);
      const err = new Error('Checkout creation timed out with payment provider');
      // @ts-ignore
      err.status = 504;
      // @ts-ignore
      err.code = 'CHECKOUT_INIT_TIMEOUT';
      // @ts-ignore
      err.retryable = true;
      throw err;
    }

    metrics.recordPaymentEvent('checkout_init', 'provider_rejected');
    await pool.query(
      `UPDATE checkout_sessions
       SET status = 'INIT_FAILED',
           last_error_code = 'PROVIDER_REJECTED',
           last_error_message = $2,
           updated_at = now()
       WHERE session_id = $1`,
      [activeSession.session_id, safeMsg]
    ).catch(() => {});
    throw provErr;
  }

  // Extract authoritative provider reference ONLY from explicit tx_ref query parameter if Flutterwave set it;
  // never scrape /pay/<access_code> from Paystack URLs.
  const txRefMatch = typeof checkoutUrl === 'string' ? checkoutUrl.match(/[?&]tx_ref=([^&#]+)/) : null;
  const resolvedRef = txRefMatch ? decodeURIComponent(txRefMatch[1]) : activeSession.reference;
  const actionPayload = { kind: 'redirect', url: checkoutUrl };

  try {
    const updRes = await pool.query(
      `UPDATE checkout_sessions
       SET status = 'REQUIRES_ACTION',
           provider_reference = $2,
           reference = $2,
           action = $3,
           updated_at = now()
       WHERE session_id = $1
       RETURNING *`,
      [activeSession.session_id, resolvedRef, JSON.stringify(actionPayload)]
    );
    const saved = updRes.rows[0] || activeSession;
    metrics.recordPaymentEvent('checkout_init', 'succeeded');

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
  } catch (persistErr) {
    // DB persistence failed after provider responded: mark metric & preserve INITIALIZING claim in DB
    metrics.recordPaymentEvent('checkout_init', 'db_persist_failed');
    checkoutLogger.error({
      event: 'checkout_post_provider_persist_failed',
      checkoutSessionId: activeSession.session_id,
      accountId,
      reference: resolvedRef,
      err: persistErr.message
    }, 'Failed to persist REQUIRES_ACTION after provider checkout creation');
    throw persistErr;
  }
}

/**
 * Backward-compatible checkout initiation wrapper returning the hosted checkout URL.
 * Delegates strictly to the single authoritative `createCheckoutSnapshot` service.
 *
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
