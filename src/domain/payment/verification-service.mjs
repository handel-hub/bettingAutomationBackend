// @ts-check
import crypto from 'crypto';
import { withTransaction } from '../../persistence/transaction.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { getProvider } from './provider.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import {
  findCheckoutSessionByReference,
  findRedeemedPaymentForCheckout,
  findSubscriptionForRenewal,
  upsertPaymentTransaction,
  upsertPaymentReviewCase,
  updateCheckoutSessionState,
  PaymentTransactionCollisionError,
  detectPaymentCollisionReasons
} from './transaction-repository.mjs';
import { redeemPayment, emitPostCommitEntitlementEvents } from './redemption-service.mjs';
import { logEvent } from '../audit/service.mjs';

const verifyLogger = rootLogger.child({ component: 'PaymentVerification' });

const UUID_EXTRACT_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/**
 * Strip sensitive credential/token fields before persisting provider payloads.
 * @param {any} raw
 * @returns {Record<string, any>}
 */
function sanitizeProviderPayload(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const clone = JSON.parse(JSON.stringify(raw));
  const data = clone.data && typeof clone.data === 'object' ? clone.data : clone;
  if (data.authorization && typeof data.authorization === 'object') {
    delete data.authorization.authorization_code;
    delete data.authorization.signature;
  }
  delete data.token;
  delete data.secret;
  return clone;
}

/**
 * Extract safe non-sensitive card/payment display metadata.
 * @param {any} data
 */
function extractPaymentMethodSummary(data) {
  const auth = data?.authorization || data?.card;
  if (!auth || typeof auth !== 'object') return null;
  return {
    brand: auth.brand || auth.card_type || auth.type || null,
    last4: auth.last4 || auth.last_4digits || null,
    expMonth: auth.exp_month || null,
    expYear: auth.exp_year || null,
    bank: auth.bank || null
  };
}

/**
 * Convert major decimal amount (e.g. Flutterwave 10000.50) to exact integer minor units without float drift.
 * @param {number | string} val
 * @returns {number}
 */
function majorToMinorUnits(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return NaN;
  return Math.round(num * 100);
}

/**
 * Extract a genuine per-subscription recurring provider identifier.
 * Transaction charge references (e.g. Flutterwave `flw_ref`, `tx_ref`, `reference`)
 * and shared plan templates (`plan.plan_code`, `payment_plan`) must never be stored
 * in the unique `subscriptions.provider_subscription_id` column.
 *
 * @param {any} data
 * @returns {string | null}
 */
export function extractRecurringSubscriptionId(data) {
  if (!data || typeof data !== 'object') return null;
  const candidate =
    data.subscription_code ||
    data.subscription?.subscription_code ||
    data.subscription_id ||
    data.subscription?.id ||
    null;
  if (candidate === null || candidate === undefined) return null;
  const normalized = String(candidate).trim();
  if (!normalized) return null;

  const txRefCandidates = [data.flw_ref, data.tx_ref, data.reference]
    .filter((v) => v !== null && v !== undefined)
    .map((v) => String(v).trim());
  if (txRefCandidates.includes(normalized)) return null;

  return normalized;
}

/**
 * Normalize Paystack, Flutterwave, or test-stub verification response into a canonical DTO.
 *
 * @param {'paystack' | 'flutterwave' | 'stub'} providerName
 * @param {any} rawTx
 * @param {string} fallbackReference
 */
export function normalizeProviderTransaction(providerName, rawTx, fallbackReference) {
  const data = rawTx?.data && typeof rawTx.data === 'object' ? rawTx.data : rawTx;
  if (!data || typeof data !== 'object') {
    throw new Error('Malformed provider verification response: missing data object');
  }

  const rawStatus = String(data.status || '').trim().toLowerCase();
  let financialStatus = 'PENDING';
  if (rawStatus === 'success' || rawStatus === 'successful') {
    financialStatus = 'SUCCESSFUL';
  } else if (rawStatus === 'pending' || rawStatus === 'ongoing' || rawStatus === 'processing') {
    financialStatus = 'PENDING';
  } else if (rawStatus === 'failed' || rawStatus === 'abandoned' || rawStatus === 'cancelled') {
    financialStatus = 'FAILED';
  } else if (rawStatus === 'reversed') {
    financialStatus = 'REVERSED';
  } else if (rawStatus === 'refunded') {
    financialStatus = 'REFUNDED';
  }

  const providerReference = String(data.tx_ref || data.reference || fallbackReference || '').trim();
  const rawTxId = data.id !== undefined && data.id !== null && String(data.id).trim() !== ''
    ? String(data.id).trim()
    : null;

  // Deterministic fallback when provider omits numeric/string tx id (never Date.now())
  const providerTxId = rawTxId || (
    providerReference
      ? `ref:${providerReference}`
      : `hash:${crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 24)}`
  );

  const currency = String(data.currency || '').trim().toUpperCase();
  const isPaystack = providerName === 'paystack' || (
    providerName !== 'flutterwave' &&
    Boolean(data.authorization || data.domain || (!data.flw_ref && !data.charged_amount && rawStatus === 'success'))
  );

  let paidAmountMinor;
  let providerFeeMinor = 0;

  if (isPaystack) {
    const rawMinor = Number(data.amount);
    paidAmountMinor = Number.isFinite(rawMinor) && rawMinor >= 0 ? Math.round(rawMinor) : NaN;
    if (data.fees !== undefined && data.fees !== null && Number.isFinite(Number(data.fees))) {
      providerFeeMinor = Math.max(0, Math.round(Number(data.fees)));
    }
  } else {
    // Flutterwave (and test stub): data.amount is major units; charged_amount may include customer-borne fees
    const baseMajor = data.amount ?? data.charged_amount;
    paidAmountMinor = majorToMinorUnits(baseMajor);
    if (
      data.charged_amount !== undefined &&
      data.amount !== undefined &&
      Number.isFinite(Number(data.charged_amount)) &&
      Number.isFinite(Number(data.amount))
    ) {
      const diff = majorToMinorUnits(data.charged_amount) - majorToMinorUnits(data.amount);
      if (diff > 0) providerFeeMinor = diff;
    }
  }

  const metadata = data.meta || data.metadata || {};
  const customerEmail = data.customer?.email ? String(data.customer.email).trim().toLowerCase() : null;
  const providerSubId = extractRecurringSubscriptionId(data);
  const flwRef = data.flw_ref ? String(data.flw_ref).trim() : null;

  return {
    provider: providerName,
    providerTxId,
    rawTxIdPresent: Boolean(rawTxId),
    providerReference,
    flwRef,
    rawStatus,
    financialStatus,
    paidAmountMinor,
    providerFeeMinor,
    currency,
    paidAt: data.paid_at || data.created_at || null,
    channel: data.channel || data.payment_type || null,
    paymentMethodSummary: extractPaymentMethodSummary(data),
    customerEmail,
    metadata,
    providerSubId,
    receiptUrl: data.receipt_url || null,
    sanitizedPayload: sanitizeProviderPayload(rawTx)
  };
}

/**
 * Independently verify a transaction with the configured payment provider, durably record it in
 * `payment_transactions`, enforce the financial discrepancy policy (underpayment/overpayment/duplicate),
 * and redeem entitlement when eligible.
 *
 * @param {Object} params
 * @param {string} params.reference - Checkout or provider reference
 * @param {string | number} [params.providerTxId] - Optional provider transaction ID (preferred for FLW webhook)
 * @param {'paystack' | 'flutterwave' | 'stub'} [params.providerName]
 * @param {string} [params.callerAccountId] - Authenticated operator account ID (for HTTP verify tenant checks)
 * @param {string} [params.requestedPlanId] - Fallback plan hint for legacy/unbound flows
 * @param {string} [params.requestedBillingInterval]
 * @param {'verify_endpoint' | 'webhook_worker' | 'reconciliation'} [params.source='verify_endpoint']
 * @param {boolean} [params.requireCheckoutSession=false] - Reject unknown/expired/foreign local checkout sessions before contacting provider
 * @param {any} [params.providerInstance] - Optional DI override for tests
 */
export async function verifyAndRecordPayment({
  reference,
  providerTxId = undefined,
  providerName = undefined,
  callerAccountId = undefined,
  requestedPlanId = undefined,
  requestedBillingInterval = undefined,
  source = 'verify_endpoint',
  requireCheckoutSession = false,
  providerInstance = undefined
}) {
  const provider = providerInstance || getProvider();
  const trimmedRef = reference ? String(reference).trim() : '';
  const pool = getPool();

  let preSess = null;
  if (trimmedRef) {
    if (requireCheckoutSession) {
      preSess = await findCheckoutSessionByReference(pool, trimmedRef);
    } else {
      try {
        preSess = await findCheckoutSessionByReference(pool, trimmedRef);
      } catch {
        preSess = null;
      }
    }
  }

  // Always enforce local tenant ownership BEFORE calling the provider whenever the checkout exists
  if (callerAccountId && preSess?.account_id && preSess.account_id !== callerAccountId) {
    const err = new Error('Transaction reference was initiated by a different account');
    // @ts-ignore
    err.status = 403;
    // @ts-ignore
    err.code = 'CROSS_TENANT_REFERENCE_DENIED';
    throw err;
  }

  // Strict pre-provider validation for HTTP checkout verification requests
  if (requireCheckoutSession) {
    if (!preSess) {
      const err = new Error('Checkout session not found');
      // @ts-ignore
      err.status = 404;
      // @ts-ignore
      err.code = 'CHECKOUT_SESSION_NOT_FOUND';
      throw err;
    }

    if (preSess.status === 'SUCCEEDED' && !providerTxId) {
      const redeemedPay = await findRedeemedPaymentForCheckout(pool, preSess.session_id, null);
      if (redeemedPay) {
        const settledOutcome = await withTransaction('READ COMMITTED', async (client) => {
          const redemption = await redeemPayment(client, {
            paymentId: redeemedPay.payment_id,
            expectedAccountId: preSess.account_id,
            expectedCheckoutSessionId: preSess.session_id
          });
          const reviewRes = await client.query(
            `SELECT 1 FROM payment_review_cases WHERE payment_id = $1 LIMIT 1`,
            [redeemedPay.payment_id]
          );
          const txRowRes = await client.query(
            `SELECT * FROM payment_transactions WHERE payment_id = $1 LIMIT 1`,
            [redeemedPay.payment_id]
          );
          return {
            verified: redemption.redeemed,
            requiresReview: reviewRes.rows.length > 0,
            code: null,
            error: null,
            payment: txRowRes.rows[0] || redeemedPay,
            redemption,
            postCommitEvents: []
          };
        });
        return settledOutcome;
      }
    }

    const expiresAt = preSess.expires_at ? new Date(preSess.expires_at) : null;
    const isPastExpiry = Boolean(expiresAt && Number.isFinite(expiresAt.getTime()) && expiresAt <= new Date());
    if (preSess.status === 'EXPIRED' || (isPastExpiry && !['SUCCEEDED', 'PROCESSING'].includes(preSess.status))) {
      if (preSess.status !== 'EXPIRED') {
        try {
          await updateCheckoutSessionState(pool, preSess.session_id, {
            status: 'EXPIRED',
            last_error_code: 'CHECKOUT_SESSION_EXPIRED',
            last_error_message: 'Checkout session expired'
          });
        } catch {
          // Best-effort status persistence
        }
      }
      const err = new Error('Checkout session has expired');
      // @ts-ignore
      err.status = 410;
      // @ts-ignore
      err.code = 'CHECKOUT_SESSION_EXPIRED';
      throw err;
    }

    if (preSess.status === 'CANCELLED') {
      const err = new Error('Checkout session was cancelled');
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'CHECKOUT_SESSION_CANCELLED';
      throw err;
    }

    if (preSess.status === 'FAILED' || preSess.status === 'ABANDONED') {
      const err = new Error('Checkout session is no longer eligible for verification');
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'CHECKOUT_SESSION_INVALID_STATE';
      throw err;
    }
  }

  const checkoutProvider = !providerName && preSess?.provider
    ? String(preSess.provider).trim().toLowerCase()
    : null;
  const effectiveProviderName = /** @type {'paystack' | 'flutterwave' | 'stub'} */ (
    providerName || checkoutProvider || process.env.PAYMENT_PROVIDER || 'paystack'
  );

  if (typeof provider.verifyTransaction !== 'function') {
    const err = new Error('Configured payment provider does not support transaction verification');
    // @ts-ignore
    err.status = 502;
    // @ts-ignore
    err.code = 'PROVIDER_VERIFICATION_UNSUPPORTED';
    throw err;
  }

  // 1. Independent provider API verification
  const lookupKey = providerTxId !== undefined && providerTxId !== null && String(providerTxId).trim() !== ''
    ? providerTxId
    : reference;

  let rawTx;
  try {
    rawTx = await provider.verifyTransaction(lookupKey);
  } catch (providerErr) {
    const msgStr = String(providerErr?.message || '');
    const httpStatus = Number(providerErr?.httpStatus || 0);
    const isExplicitNotFound = Boolean(
      providerErr?.providerNotFound === true ||
      (
        (httpStatus === 400 || httpStatus === 404 || /HTTP_(?:400|404)\b/i.test(msgStr)) &&
        /no transaction was found|transaction not found|transaction reference not found|tx_ref not found|reference not found|no matching transaction/i.test(msgStr) &&
        !/<html|firewall|edge gateway|authorization key|invalid secret/i.test(msgStr)
      )
    );

    if (
      isExplicitNotFound &&
      preSess &&
      ['INITIALIZING', 'INIT_AMBIGUOUS', 'REQUIRES_ACTION'].includes(preSess.status)
    ) {
      verifyLogger.info({
        event: 'checkout_verification_no_provider_transaction',
        provider: effectiveProviderName,
        checkoutSessionId: preSess.session_id,
        reference: preSess.reference
      }, 'Provider reported no transaction found for uncompleted checkout session');
      return {
        verified: false,
        pending: false,
        checkoutNotCompleted: true,
        code: 'CHECKOUT_NOT_COMPLETED',
        error: 'No completed payment transaction was found at the provider yet. If you closed checkout before paying, no charge has been confirmed.',
        payment: null,
        redemption: null,
        postCommitEvents: []
      };
    }

    if (isExplicitNotFound && !preSess) {
      const notFoundErr = new Error(msgStr || 'Transaction not found at payment provider');
      // @ts-ignore
      notFoundErr.status = 404;
      // @ts-ignore
      notFoundErr.code = 'PROVIDER_TRANSACTION_NOT_FOUND';
      // @ts-ignore
      notFoundErr.retryable = false;
      throw notFoundErr;
    }

    const err = new Error(providerErr?.message || 'Payment provider verification failed');
    // @ts-ignore
    err.status = 502;
    // @ts-ignore
    err.code = 'PROVIDER_VERIFICATION_FAILED';
    // @ts-ignore
    err.retryable = true;
    throw err;
  }

  const normalized = normalizeProviderTransaction(effectiveProviderName, rawTx, String(reference || ''));

  // Validate essential fields from provider
  if (!normalized.currency || normalized.currency.length !== 3) {
    const err = new Error('Provider verification response is missing a valid 3-letter currency');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'CURRENCY_MISMATCH';
    throw err;
  }

  if (!Number.isFinite(normalized.paidAmountMinor) || normalized.paidAmountMinor <= 0) {
    const err = new Error('Verified transaction is missing a valid positive payment amount');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'MISSING_PAYMENT_AMOUNT';
    throw err;
  }

  // 2. Persist & evaluate inside database transaction
  let txOutcome;
  try {
    txOutcome = await withTransaction('READ COMMITTED', async (client) => {
    const checkoutSession =
      (await findCheckoutSessionByReference(client, normalized.providerReference)) ||
      (reference && reference !== normalized.providerReference
        ? await findCheckoutSessionByReference(client, String(reference))
        : null);

    // Resolve account attribution
    const metaAccountId = normalized.metadata?.account_id ? String(normalized.metadata.account_id) : null;
    const refUuidMatch = normalized.providerReference.match(UUID_EXTRACT_RE) || String(reference || '').match(UUID_EXTRACT_RE);
    const embeddedAccountId = refUuidMatch ? refUuidMatch[1] : null;

    let renewalSub = null;
    if (!checkoutSession && normalized.providerSubId) {
      renewalSub = await findSubscriptionForRenewal(client, {
        accountId: metaAccountId || embeddedAccountId || callerAccountId || null,
        providerSubscriptionId: normalized.providerSubId
      });
    } else if (!checkoutSession && !metaAccountId && callerAccountId) {
      // Check if caller has an existing subscription only for renewal lookup if explicitly recurring
      renewalSub = null;
    }

    // Require a trustworthy persisted HANDEL checkout or verified recurring subscription association
    // for automated entitlement redemption. Email equality or caller-supplied accountId alone is insufficient.
    const hasTrustedAssociation = Boolean(checkoutSession?.account_id || renewalSub?.account_id);
    const resolvedAccountId =
      checkoutSession?.account_id ||
      renewalSub?.account_id ||
      null;

    // Tenant isolation checks for authenticated caller
    if (callerAccountId) {
      if (checkoutSession?.account_id && checkoutSession.account_id !== callerAccountId) {
        const err = new Error('Transaction reference was initiated by a different account');
        // @ts-ignore
        err.status = 403;
        // @ts-ignore
        err.code = 'CROSS_TENANT_REFERENCE_DENIED';
        throw err;
      }
      if (metaAccountId && metaAccountId !== callerAccountId) {
        const err = new Error('Transaction belongs to a different account');
        // @ts-ignore
        err.status = 403;
        // @ts-ignore
        err.code = 'CROSS_TENANT_REFERENCE_DENIED';
        throw err;
      }
      if (embeddedAccountId && embeddedAccountId.toLowerCase() !== String(callerAccountId).toLowerCase()) {
        const err = new Error('Transaction reference is bound to a different account');
        // @ts-ignore
        err.status = 403;
        // @ts-ignore
        err.code = 'CROSS_TENANT_REFERENCE_DENIED';
        throw err;
      }
      const hasStrongBinding = Boolean(
        checkoutSession?.account_id === callerAccountId ||
        metaAccountId === callerAccountId ||
        (embeddedAccountId && embeddedAccountId.toLowerCase() === String(callerAccountId).toLowerCase())
      );
      if (!hasStrongBinding && normalized.customerEmail) {
        const accRes = await client.query('SELECT email FROM accounts WHERE account_id = $1', [callerAccountId]);
        const callerEmail = accRes.rows[0]?.email ? String(accRes.rows[0].email).trim().toLowerCase() : null;
        if (callerEmail && normalized.customerEmail !== callerEmail) {
          const err = new Error('Transaction customer email does not match authenticated account');
          // @ts-ignore
          err.status = 403;
          // @ts-ignore
          err.code = 'CUSTOMER_EMAIL_MISMATCH';
          throw err;
        }
      }
    }

    // Lock account row early if resolved to prevent races
    if (resolvedAccountId) {
      await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [resolvedAccountId]);
    }

    // Enforce cross-account and cross-checkout provider_tx_id isolation BEFORE any write
    if (normalized.providerTxId) {
      const existingTxRes = await client.query(
        `SELECT payment_id, provider, provider_tx_id, provider_reference, checkout_session_id, account_id
         FROM payment_transactions
         WHERE provider = $1 AND provider_tx_id = $2
         FOR UPDATE`,
        [normalized.provider, String(normalized.providerTxId)]
      );
      if (existingTxRes.rows.length > 0) {
        const existingTx = existingTxRes.rows[0];
        const collisionReasons = detectPaymentCollisionReasons(existingTx, {
          accountId: resolvedAccountId,
          checkoutSessionId: checkoutSession?.session_id || null,
          providerReference: normalized.providerReference
        });
        if (callerAccountId && existingTx.account_id && existingTx.account_id !== callerAccountId) {
          if (!collisionReasons.includes('CALLER_ACCOUNT_MISMATCH')) {
            collisionReasons.push('CALLER_ACCOUNT_MISMATCH');
          }
        }
        if (collisionReasons.length > 0) {
          throw new PaymentTransactionCollisionError(
            'Provider transaction ID is already associated with a different account or checkout session',
            {
              provider: normalized.provider,
              providerTxId: String(normalized.providerTxId),
              existingPaymentId: existingTx.payment_id,
              existingAccountId: existingTx.account_id,
              existingCheckoutSessionId: existingTx.checkout_session_id,
              existingProviderReference: existingTx.provider_reference,
              incomingAccountId: callerAccountId || resolvedAccountId || null,
              incomingCheckoutSessionId: checkoutSession?.session_id || null,
              incomingProviderReference: normalized.providerReference || null,
              conflictReasons: collisionReasons
            }
          );
        }
      }
    }

    // Check transaction identity mismatch against checkout session
    const hasIdentityMismatch = Boolean(
      checkoutSession && (
        (checkoutSession.provider && checkoutSession.provider !== normalized.provider && normalized.provider !== 'stub') ||
        (
          normalized.providerReference &&
          checkoutSession.reference !== normalized.providerReference &&
          checkoutSession.provider_reference !== normalized.providerReference
        )
      )
    );

    if (hasIdentityMismatch) {
      const paymentRow = await upsertPaymentTransaction(client, {
        provider: normalized.provider,
        providerTxId: normalized.providerTxId,
        providerReference: normalized.providerReference,
        checkoutSessionId: checkoutSession.session_id,
        accountId: resolvedAccountId,
        subscriptionId: renewalSub?.subscription_id || null,
        planId: checkoutSession.plan_id,
        billingInterval: checkoutSession.billing_interval,
        expectedAmountMinor: checkoutSession.expected_amount_minor !== null ? Number(checkoutSession.expected_amount_minor) : null,
        paidAmountMinor: normalized.paidAmountMinor,
        providerFeeMinor: normalized.providerFeeMinor,
        currency: normalized.currency,
        financialStatus: normalized.financialStatus,
        verificationStatus: 'REQUIRES_REVIEW',
        redemptionStatus: 'REQUIRES_REVIEW',
        redemptionFailureReason: 'PROVIDER_TX_ID_MISMATCH',
        paymentChannel: normalized.channel,
        paymentMethodSummary: normalized.paymentMethodSummary,
        customerEmail: normalized.customerEmail,
        paidAt: normalized.paidAt,
        providerPayload: normalized.sanitizedPayload,
        verificationMetadata: { source, mismatch: true, expectedProvider: checkoutSession.provider, expectedReference: checkoutSession.reference }
      });

      await upsertPaymentReviewCase(client, {
        paymentId: paymentRow.payment_id,
        accountId: resolvedAccountId,
        checkoutSessionId: checkoutSession.session_id,
        caseType: 'PROVIDER_TX_ID_MISMATCH',
        expectedAmountMinor: checkoutSession.expected_amount_minor !== null ? Number(checkoutSession.expected_amount_minor) : null,
        actualAmountMinor: normalized.paidAmountMinor,
        currency: normalized.currency,
        details: {
          checkoutProvider: checkoutSession.provider,
          verifiedProvider: normalized.provider,
          checkoutReference: checkoutSession.reference,
          verifiedReference: normalized.providerReference
        }
      });

      return {
        verified: false,
        requiresReview: true,
        code: 'PROVIDER_TX_ID_MISMATCH',
        error: 'Verified transaction identity does not match checkout session',
        payment: paymentRow,
        redemption: null,
        postCommitEvents: []
      };
    }

    // Determine authoritative commercial terms: checkout snapshot first, then renewal subscription.
    // Never allow a caller-supplied planId to override a checkout or grant entitlement without checkout/renewal.
    const planId = String(
      checkoutSession?.plan_id ||
      renewalSub?.plan_id ||
      normalized.metadata?.plan_id ||
      ''
    ).trim().toLowerCase() || null;

    const billingInterval = String(
      checkoutSession?.billing_interval ||
      renewalSub?.billing_interval ||
      normalized.metadata?.billing_interval ||
      'monthly'
    ).trim().toLowerCase();

    const expectedCurrency = String(checkoutSession?.currency || 'NGN').trim().toUpperCase();
    let expectedAmountMinor = checkoutSession?.expected_amount_minor !== null && checkoutSession?.expected_amount_minor !== undefined
      ? Number(checkoutSession.expected_amount_minor)
      : null;
    let taxRate = checkoutSession?.tax_rate !== null && checkoutSession?.tax_rate !== undefined
      ? Number(checkoutSession.tax_rate)
      : 0;
    let planMissingOrInactive = false;

    if (expectedAmountMinor === null && planId) {
      const planRes = await client.query(
        'SELECT plan_id, monthly_price, annual_price, currency, tax_rate, is_active FROM subscription_plans WHERE LOWER(plan_id) = $1',
        [planId]
      );
      const plan = planRes.rows[0];
      if (!plan || (!checkoutSession && !plan.is_active)) {
        planMissingOrInactive = true;
      } else {
        const majorPrice = billingInterval === 'annual' ? Number(plan.annual_price) : Number(plan.monthly_price);
        if (Number.isFinite(majorPrice) && majorPrice > 0) {
          expectedAmountMinor = Math.round(majorPrice * 100);
        }
        if (plan.tax_rate !== null && plan.tax_rate !== undefined) {
          taxRate = Number(plan.tax_rate);
        }
      }
    }

    // 3. Handle non-successful provider states (PENDING / FAILED / REVERSED / REFUNDED)
    if (normalized.financialStatus !== 'SUCCESSFUL') {
      const paymentRow = await upsertPaymentTransaction(client, {
        provider: normalized.provider,
        providerTxId: normalized.providerTxId,
        providerReference: normalized.providerReference,
        checkoutSessionId: checkoutSession?.session_id || null,
        accountId: resolvedAccountId,
        subscriptionId: renewalSub?.subscription_id || null,
        planId,
        billingInterval,
        expectedAmountMinor,
        paidAmountMinor: normalized.paidAmountMinor,
        providerFeeMinor: normalized.providerFeeMinor,
        currency: normalized.currency,
        financialStatus: normalized.financialStatus,
        verificationStatus: 'VERIFIED',
        redemptionStatus: 'NOT_ELIGIBLE',
        redemptionFailureReason: `PROVIDER_STATUS_${normalized.financialStatus}`,
        paymentChannel: normalized.channel,
        paymentMethodSummary: normalized.paymentMethodSummary,
        customerEmail: normalized.customerEmail,
        paidAt: normalized.paidAt,
        providerPayload: normalized.sanitizedPayload,
        verificationMetadata: { source, providerStatus: normalized.rawStatus }
      });

      if (checkoutSession) {
        if (normalized.financialStatus === 'PENDING') {
          await updateCheckoutSessionState(client, checkoutSession.session_id, { status: 'PROCESSING' });
        } else if (normalized.financialStatus === 'FAILED') {
          await updateCheckoutSessionState(client, checkoutSession.session_id, {
            last_error_code: 'PAYMENT_DECLINED',
            last_error_message: normalized.rawStatus || 'Payment failed'
          });
        }
      }

      // Only transition a subscription to PAST_DUE if this was an actual verified recurring renewal failure
      // for that subscription (never for an initial/manual checkout or unrelated failed attempt).
      if (
        normalized.financialStatus === 'FAILED' &&
        !checkoutSession &&
        renewalSub &&
        renewalSub.status === 'ACTIVE' &&
        renewalSub.provider_subscription_id &&
        normalized.providerSubId &&
        renewalSub.provider_subscription_id === normalized.providerSubId
      ) {
        await client.query(
          `UPDATE subscriptions SET status = 'PAST_DUE', updated_at = now() WHERE subscription_id = $1 AND status = 'ACTIVE'`,
          [renewalSub.subscription_id]
        );
      }

      return {
        verified: false,
        pending: normalized.financialStatus === 'PENDING',
        code: normalized.financialStatus === 'PENDING' ? 'PAYMENT_PENDING' : 'PAYMENT_NOT_SUCCESSFUL',
        error: 'Payment transaction was not successful or has not been completed',
        payment: paymentRow,
        redemption: null,
        postCommitEvents: []
      };
    }

    // 4. Successful provider transaction: validate currency, attribution, and plan
    if (normalized.currency !== expectedCurrency) {
      const paymentRow = await upsertPaymentTransaction(client, {
        provider: normalized.provider,
        providerTxId: normalized.providerTxId,
        providerReference: normalized.providerReference,
        checkoutSessionId: checkoutSession?.session_id || null,
        accountId: resolvedAccountId,
        subscriptionId: renewalSub?.subscription_id || null,
        planId,
        billingInterval,
        expectedAmountMinor,
        paidAmountMinor: normalized.paidAmountMinor,
        providerFeeMinor: normalized.providerFeeMinor,
        currency: normalized.currency,
        financialStatus: 'SUCCESSFUL',
        verificationStatus: 'REQUIRES_REVIEW',
        redemptionStatus: 'REQUIRES_REVIEW',
        redemptionFailureReason: 'CURRENCY_MISMATCH',
        paymentChannel: normalized.channel,
        paymentMethodSummary: normalized.paymentMethodSummary,
        customerEmail: normalized.customerEmail,
        paidAt: normalized.paidAt,
        providerPayload: normalized.sanitizedPayload,
        verificationMetadata: { source, expectedCurrency, actualCurrency: normalized.currency }
      });

      await upsertPaymentReviewCase(client, {
        paymentId: paymentRow.payment_id,
        accountId: resolvedAccountId,
        checkoutSessionId: checkoutSession?.session_id || null,
        caseType: 'CURRENCY_MISMATCH',
        expectedAmountMinor,
        actualAmountMinor: normalized.paidAmountMinor,
        currency: normalized.currency,
        details: { expectedCurrency, actualCurrency: normalized.currency }
      });

      return {
        verified: false,
        requiresReview: true,
        code: 'CURRENCY_MISMATCH',
        error: `Unsupported transaction currency: expected ${expectedCurrency}, received ${normalized.currency}`,
        payment: paymentRow,
        redemption: null,
        postCommitEvents: []
      };
    }

    if (!hasTrustedAssociation || !resolvedAccountId || planMissingOrInactive || expectedAmountMinor === null) {
      const caseType = (!hasTrustedAssociation || !resolvedAccountId) ? 'UNATTRIBUTED_PAYMENT' : 'INACTIVE_PLAN';
      const failureCode = (!hasTrustedAssociation || !resolvedAccountId) ? 'NO_CHECKOUT_ASSOCIATION' : 'INACTIVE_PLAN';
      const paymentRow = await upsertPaymentTransaction(client, {
        provider: normalized.provider,
        providerTxId: normalized.providerTxId,
        providerReference: normalized.providerReference,
        checkoutSessionId: checkoutSession?.session_id || null,
        accountId: resolvedAccountId,
        subscriptionId: renewalSub?.subscription_id || null,
        planId,
        billingInterval,
        expectedAmountMinor,
        paidAmountMinor: normalized.paidAmountMinor,
        providerFeeMinor: normalized.providerFeeMinor,
        currency: normalized.currency,
        financialStatus: 'SUCCESSFUL',
        verificationStatus: 'REQUIRES_REVIEW',
        redemptionStatus: 'REQUIRES_REVIEW',
        redemptionFailureReason: caseType,
        paymentChannel: normalized.channel,
        paymentMethodSummary: normalized.paymentMethodSummary,
        customerEmail: normalized.customerEmail,
        paidAt: normalized.paidAt,
        providerPayload: normalized.sanitizedPayload,
        verificationMetadata: { source, planId, billingInterval }
      });

      await upsertPaymentReviewCase(client, {
        paymentId: paymentRow.payment_id,
        accountId: resolvedAccountId,
        checkoutSessionId: checkoutSession?.session_id || null,
        caseType,
        expectedAmountMinor,
        actualAmountMinor: normalized.paidAmountMinor,
        currency: normalized.currency,
        details: { planId, billingInterval, customerEmail: normalized.customerEmail }
      });

      return {
        verified: false,
        requiresReview: true,
        code: failureCode,
        error: `Payment requires manual review (${caseType})`,
        payment: paymentRow,
        redemption: null,
        postCommitEvents: []
      };
    }

    // 5. Upsert confirmed payment transaction
    const paymentRow = await upsertPaymentTransaction(client, {
      provider: normalized.provider,
      providerTxId: normalized.providerTxId,
      providerReference: normalized.providerReference,
      checkoutSessionId: checkoutSession?.session_id || null,
      accountId: resolvedAccountId,
      subscriptionId: renewalSub?.subscription_id || null,
      planId,
      billingInterval,
      expectedAmountMinor,
      paidAmountMinor: normalized.paidAmountMinor,
      providerFeeMinor: normalized.providerFeeMinor,
      currency: normalized.currency,
      financialStatus: 'SUCCESSFUL',
      verificationStatus: 'VERIFIED',
      redemptionStatus: 'PENDING',
      paymentChannel: normalized.channel,
      paymentMethodSummary: normalized.paymentMethodSummary,
      customerEmail: normalized.customerEmail,
      paidAt: normalized.paidAt,
      providerPayload: normalized.sanitizedPayload,
      verificationMetadata: {
        source,
        expectedAmountMinor,
        paidAmountMinor: normalized.paidAmountMinor,
        ...(normalized.flwRef ? { flwRef: normalized.flwRef } : {})
      }
    });

    // 6. Check duplicate successful payment on the same checkout session
    if (checkoutSession) {
      const priorRedeemed = await findRedeemedPaymentForCheckout(
        client,
        checkoutSession.session_id,
        paymentRow.payment_id
      );
      if (priorRedeemed) {
        const updatedDup = await client.query(
          `UPDATE payment_transactions
           SET redemption_status = 'REQUIRES_REVIEW',
               redemption_failure_reason = 'DUPLICATE_CHECKOUT_PAYMENT',
               updated_at = now()
           WHERE payment_id = $1 AND redemption_status != 'REDEEMED'
           RETURNING *`,
          [paymentRow.payment_id]
        );
        await upsertPaymentReviewCase(client, {
          paymentId: paymentRow.payment_id,
          accountId: resolvedAccountId,
          checkoutSessionId: checkoutSession.session_id,
          caseType: 'DUPLICATE_CHECKOUT_PAYMENT',
          expectedAmountMinor,
          actualAmountMinor: normalized.paidAmountMinor,
          currency: normalized.currency,
          details: {
            originalRedeemedPaymentId: priorRedeemed.payment_id,
            originalProviderTxId: priorRedeemed.provider_tx_id
          }
        });
        return {
          verified: true,
          duplicatePaymentRecorded: true,
          requiresReview: true,
          code: 'DUPLICATE_CHECKOUT_PAYMENT',
          error: 'Duplicate successful payment recorded for manual review; original entitlement preserved',
          payment: updatedDup.rows[0] || paymentRow,
          redemption: null,
          postCommitEvents: []
        };
      }
    }

    // 7. Discrepancy Policy: Underpayment vs Overpayment vs Exact
    if (normalized.paidAmountMinor < expectedAmountMinor) {
      const updatedUnder = await client.query(
        `UPDATE payment_transactions
         SET redemption_status = 'REQUIRES_REVIEW',
             redemption_failure_reason = 'UNDERPAID',
             updated_at = now()
         WHERE payment_id = $1 AND redemption_status != 'REDEEMED'
         RETURNING *`,
        [paymentRow.payment_id]
      );
      await upsertPaymentReviewCase(client, {
        paymentId: paymentRow.payment_id,
        accountId: resolvedAccountId,
        checkoutSessionId: checkoutSession?.session_id || null,
        caseType: 'UNDERPAID',
        expectedAmountMinor,
        actualAmountMinor: normalized.paidAmountMinor,
        currency: normalized.currency,
        details: {
          shortfallMinor: expectedAmountMinor - normalized.paidAmountMinor,
          planId,
          billingInterval
        }
      });

      verifyLogger.warn({
        event: 'payment_underpaid_held_for_review',
        paymentId: paymentRow.payment_id,
        accountId: resolvedAccountId,
        expectedAmountMinor,
        paidAmountMinor: normalized.paidAmountMinor,
        currency: normalized.currency
      }, 'Underpaid transaction recorded and held for manual review');

      return {
        verified: false,
        requiresReview: true,
        code: 'PAYMENT_AMOUNT_MISMATCH',
        error: `Payment amount (${normalized.paidAmountMinor / 100}) is insufficient for requested plan (${planId}: ${expectedAmountMinor / 100})`,
        payment: updatedUnder.rows[0] || paymentRow,
        redemption: null,
        postCommitEvents: []
      };
    }

    if (normalized.paidAmountMinor > expectedAmountMinor) {
      await upsertPaymentReviewCase(client, {
        paymentId: paymentRow.payment_id,
        accountId: resolvedAccountId,
        checkoutSessionId: checkoutSession?.session_id || null,
        caseType: 'OVERPAID',
        expectedAmountMinor,
        actualAmountMinor: normalized.paidAmountMinor,
        currency: normalized.currency,
        details: {
          excessMinor: normalized.paidAmountMinor - expectedAmountMinor,
          planId,
          billingInterval
        }
      });
    }

    // 8. Eligible (exact or overpaid): redeem entitlement atomically
    const redemption = await redeemPayment(client, {
      paymentId: paymentRow.payment_id,
      providerSubId: normalized.providerSubId,
      receiptUrl: normalized.receiptUrl,
      taxRate,
      expectedAccountId: checkoutSession?.account_id || resolvedAccountId || callerAccountId || null,
      expectedCheckoutSessionId: checkoutSession?.session_id || null
    });

    const refreshedPay = await client.query('SELECT * FROM payment_transactions WHERE payment_id = $1', [paymentRow.payment_id]);
    return {
      verified: redemption.redeemed,
      requiresReview: normalized.paidAmountMinor > expectedAmountMinor || !redemption.redeemed,
      code: redemption.redeemed ? null : (redemption.reason || 'REDEMPTION_FAILED'),
      error: redemption.redeemed ? null : (redemption.reason || 'Entitlement redemption failed'),
      payment: refreshedPay.rows[0] || paymentRow,
      redemption,
      postCommitEvents: redemption.postCommitEvents || []
    };
  });
  } catch (txErr) {
    if (txErr instanceof PaymentTransactionCollisionError || txErr?.code === 'PROVIDER_TX_COLLISION') {
      // @ts-ignore
      const col = txErr.collision || {};
      const auditAccountId = callerAccountId || col.incomingAccountId || col.existingAccountId || null;

      try {
        await withTransaction('READ COMMITTED', async (auditClient) => {
          await upsertPaymentReviewCase(auditClient, {
            paymentId: null,
            accountId: auditAccountId,
            checkoutSessionId: col.incomingCheckoutSessionId || null,
            caseType: 'PROVIDER_TX_COLLISION',
            expectedAmountMinor: null,
            actualAmountMinor: normalized.paidAmountMinor,
            currency: normalized.currency,
            details: {
              source,
              reason: 'Rejected colliding provider_tx_id across accounts or checkout sessions',
              provider: normalized.provider,
              providerTxId: normalized.providerTxId,
              existingPaymentId: col.existingPaymentId || null,
              existingAccountId: col.existingAccountId || null,
              existingCheckoutSessionId: col.existingCheckoutSessionId || null,
              existingProviderReference: col.existingProviderReference || null,
              collidingAccountId: col.incomingAccountId || callerAccountId || null,
              collidingCheckoutSessionId: col.incomingCheckoutSessionId || null,
              collidingReference: col.incomingProviderReference || String(reference || ''),
              conflictReasons: col.conflictReasons || []
            }
          });
          await logEvent(auditClient, {
            accountId: auditAccountId || undefined,
            eventType: 'PROVIDER_TX_COLLISION',
            severity: 'HIGH',
            actorType: callerAccountId ? 'USER' : 'SYSTEM',
            actorId: callerAccountId || source,
            result: 'DENIED',
            reason: 'Cross-account or cross-checkout provider transaction ID collision detected',
            metadata: {
              provider: normalized.provider,
              providerTxId: normalized.providerTxId,
              existingPaymentId: col.existingPaymentId || null,
              existingAccountId: col.existingAccountId || null,
              existingCheckoutSessionId: col.existingCheckoutSessionId || null,
              collidingAccountId: col.incomingAccountId || callerAccountId || null,
              collidingCheckoutSessionId: col.incomingCheckoutSessionId || null,
              conflictReasons: col.conflictReasons || []
            }
          });
        });
      } catch (auditErr) {
        verifyLogger.error({
          event: 'provider_tx_collision_audit_failed',
          errMessage: auditErr?.message
        }, 'Failed to persist PROVIDER_TX_COLLISION review case or security event');
      }

      verifyLogger.warn({
        event: 'provider_tx_collision_rejected',
        provider: normalized.provider,
        providerTxId: normalized.providerTxId,
        existingPaymentId: col.existingPaymentId || null,
        existingAccountId: col.existingAccountId || null,
        collidingAccountId: col.incomingAccountId || callerAccountId || null,
        collidingCheckoutSessionId: col.incomingCheckoutSessionId || null,
        conflictReasons: col.conflictReasons || []
      }, 'Rejected cross-account or cross-checkout provider transaction ID collision');

      return {
        verified: false,
        requiresReview: true,
        collision: true,
        code: 'PROVIDER_TX_COLLISION',
        error: 'Provider transaction ID is already associated with a different account or checkout session',
        payment: null,
        redemption: null,
        postCommitEvents: []
      };
    }
    throw txErr;
  }

  // Publish WebSocket notifications strictly AFTER database COMMIT
  if (txOutcome.postCommitEvents && txOutcome.postCommitEvents.length > 0) {
    await emitPostCommitEntitlementEvents(txOutcome.postCommitEvents);
  }

  return txOutcome;
}
