// @ts-check
import {
  findSubscriptionByAccount,
  findInvoicesByAccount,
  findLatestPaymentAuth,
  cancelSubscriptionInDb,
  resumeSubscriptionInDb,
  upsertInvoice
} from './repository.mjs';

/**
 * Fetch BillingSnapshot for the operator.
 * Aggregates active subscription, payment method, notices, and persisted invoices.
 * @param {string} accountId 
 * @returns {Promise<Object>}
 */
export async function getBillingSnapshot(accountId) {
  // 1. Fetch Subscription, Entitlements & Subscription Plan catalog metadata
  const sub = await findSubscriptionByAccount(undefined, accountId);

  const rawInterval = sub?.billing_interval ? String(sub.billing_interval).toLowerCase() : null;
  const billingInterval = sub
    ? (rawInterval === 'annual' ? 'Annual' : (rawInterval === 'monthly' ? 'Monthly' : (sub?.limits?.interval || null)))
    : null;
  const planPrice = sub
    ? (rawInterval === 'annual'
        ? (sub.annual_price !== null && sub.annual_price !== undefined ? Number(sub.annual_price) : null)
        : (sub.monthly_price !== null && sub.monthly_price !== undefined ? Number(sub.monthly_price) : (sub?.limits?.price !== undefined ? Number(sub.limits.price) : null)))
    : null;
  const planName = sub
    ? (sub.sp_name || (sub.plan_id ? (sub.plan_id.charAt(0).toUpperCase() + sub.plan_id.slice(1).toLowerCase()) : null))
    : null;
  const currentPlanId = sub?.plan_id ? sub.plan_id.toLowerCase() : null;
  const currency = sub?.sp_currency || 'NGN';

  // 2. Fetch Invoices with persisted tax and fiscal breakdown (never fabricate 7.5% VAT)
  const invRows = await findInvoicesByAccount(undefined, accountId, 20);

  const invoices = invRows.map(r => {
    const gross = Number(r.amount);
    const taxRate = r.tax_rate !== null && r.tax_rate !== undefined ? Number(r.tax_rate) : 0;
    const subtotal = r.subtotal !== null && r.subtotal !== undefined
      ? Number(r.subtotal)
      : Math.round((gross / (1 + taxRate)) * 100) / 100;
    const taxAmount = r.tax_amount !== null && r.tax_amount !== undefined
      ? Number(r.tax_amount)
      : Math.round((gross - subtotal) * 100) / 100;
    return {
      id: r.id,
      reference: r.reference,
      date: r.paid_at || r.created_at,
      amount: gross,
      subtotal,
      taxAmount,
      taxRate,
      planName: r.plan_name || planName,
      billingInterval: r.billing_interval || billingInterval,
      currency: r.currency || currency,
      currencySymbol: r.currency_symbol || '₦',
      status: r.status,
      receiptUrl: r.receipt_url
    };
  });

  // 3. Fetch latest verified payment method metadata without fabricating card details
  const latestPayEvent = await findLatestPaymentAuth(undefined, accountId);

  let paymentMethod = null;
  const summary = latestPayEvent?.summary;
  if (summary && (summary.brand || summary.last4)) {
    paymentMethod = {
      cardBrand: summary.brand || null,
      last4: summary.last4 || null,
      expMonth: summary.expMonth || null,
      expYear: summary.expYear || null
    };
  }

  // Determine available actions
  /** @type {('UPDATE_PAYMENT' | 'CANCEL_SUBSCRIPTION' | 'RESUME_SUBSCRIPTION' | 'CONTACT_SUPPORT')[]} */
  const availableActions = ['UPDATE_PAYMENT', 'CONTACT_SUPPORT'];
  if (sub?.status === 'ACTIVE') {
    availableActions.push('CANCEL_SUBSCRIPTION');
  } else if (sub?.status === 'CANCELLED' && sub.current_period_end && new Date(sub.current_period_end) > new Date()) {
    availableActions.push('RESUME_SUBSCRIPTION');
  }

  const notices = [];
  if (sub?.sp_notices && Array.isArray(sub.sp_notices)) {
    notices.push(...sub.sp_notices);
  }
  if (sub?.status === 'PAST_DUE') {
    notices.push('Your latest subscription charge failed. Please update your payment method.');
  }

  return {
    currentPlan: planName,
    currentPlanId,
    price: planPrice,
    currency,
    currencySymbol: '₦',
    status: sub
      ? (sub.status === 'ACTIVE'
          ? 'Active'
          : (sub.status === 'PAST_DUE'
              ? 'Past_Due'
              : (sub.status === 'EXPIRED' ? 'Payment_Required' : 'Cancelled')))
      : 'Payment_Required',

    billingInterval,
    renewalDate: sub?.status === 'ACTIVE' ? sub.current_period_end : null,
    expirationDate: sub?.current_period_end || null,
    availableActions,
    notices,
    paymentMethod,
    invoices,
    invoiceSummary: {
      totalCount: invoices.length,
      paidCount: invoices.filter(i => i.status === 'Paid').length
    }
  };
}

/**
 * Cancel auto-renewal of subscription at period end.
 * Distinguishes local prepaid subscriptions from provider-managed recurring subscriptions
 * and never fabricates provider cancellation or expiration dates.
 *
 * @param {string} accountId
 * @param {{ provider?: any }} [deps]
 * @returns {Promise<Object>}
 */
export async function cancelSubscription(accountId, deps = {}) {
  const existing = await findSubscriptionByAccount(undefined, accountId);
  if (!existing) {
    const err = new Error('No subscription found to cancel');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'SUBSCRIPTION_NOT_FOUND';
    throw err;
  }

  if (existing.status === 'CANCELLED') {
    return {
      status: 'Cancelled',
      expirationDate: existing.current_period_end || null,
      providerCancelled: false,
      billingModel: existing.provider_subscription_id ? 'provider_recurring' : 'local_prepaid',
      alreadyCancelled: true
    };
  }

  if (existing.status !== 'ACTIVE') {
    const err = new Error(`Cannot cancel subscription in status: ${existing.status}`);
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'SUBSCRIPTION_NOT_ACTIVE';
    throw err;
  }

  let providerCancelled = false;
  if (existing.provider_subscription_id) {
    const provider = deps.provider;
    if (provider && typeof provider.cancelSubscription === 'function') {
      const res = await provider.cancelSubscription(existing.provider_subscription_id);
      if (!res || (res.status && String(res.status).toLowerCase() !== 'cancelled' && String(res.status).toLowerCase() !== 'disabled')) {
        const err = new Error('Payment provider rejected subscription cancellation');
        // @ts-ignore
        err.status = 502;
        // @ts-ignore
        err.code = 'PROVIDER_CANCELLATION_FAILED';
        throw err;
      }
      providerCancelled = true;
    } else {
      const err = new Error('Provider-side recurring cancellation is not supported for this subscription');
      // @ts-ignore
      err.status = 501;
      // @ts-ignore
      err.code = 'PROVIDER_CANCELLATION_UNSUPPORTED';
      throw err;
    }
  }

  const row = await cancelSubscriptionInDb(undefined, accountId);
  if (!row) {
    const err = new Error('Subscription could not be cancelled');
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'SUBSCRIPTION_NOT_ACTIVE';
    throw err;
  }

  return {
    status: 'Cancelled',
    expirationDate: row.current_period_end || null,
    providerCancelled,
    billingModel: existing.provider_subscription_id ? 'provider_recurring' : 'local_prepaid'
  };
}

/**
 * Resume auto-renewal of cancelled subscription.
 * Validates eligibility and requires provider confirmation for provider-managed subscriptions
 * before clearing `cancelled_at` or changing status.
 *
 * @param {string} accountId
 * @param {{ provider?: any }} [deps]
 * @returns {Promise<Object>}
 */
export async function resumeSubscription(accountId, deps = {}) {
  const existing = await findSubscriptionByAccount(undefined, accountId);
  if (!existing) {
    const err = new Error('Cannot resume a non-existent subscription');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'SUBSCRIPTION_NOT_FOUND';
    throw err;
  }

  if (existing.status === 'ACTIVE' && !existing.cancelled_at) {
    return {
      status: 'Active',
      renewalDate: existing.current_period_end || null,
      providerResumed: false,
      billingModel: existing.provider_subscription_id ? 'provider_recurring' : 'local_prepaid',
      alreadyActive: true
    };
  }

  const periodEnd = existing.current_period_end ? new Date(existing.current_period_end) : null;
  if (existing.status !== 'CANCELLED' || !periodEnd || periodEnd <= new Date()) {
    const err = new Error('Cannot resume an expired or non-cancelled subscription without payment');
    // @ts-ignore
    err.status = 402;
    // @ts-ignore
    err.code = 'SUBSCRIPTION_PERIOD_EXPIRED';
    throw err;
  }

  let providerResumed = false;
  if (existing.provider_subscription_id) {
    const provider = deps.provider;
    if (!provider || typeof provider.resumeSubscription !== 'function') {
      const err = new Error('Provider-side recurring resumption is not supported; please complete a new checkout');
      // @ts-ignore
      err.status = 501;
      // @ts-ignore
      err.code = 'PROVIDER_RESUME_UNSUPPORTED';
      throw err;
    }
    const res = await provider.resumeSubscription(existing.provider_subscription_id);
    if (!res || (res.status && String(res.status).toLowerCase() !== 'active' && String(res.status).toLowerCase() !== 'resumed')) {
      const err = new Error('Payment provider rejected subscription resumption');
      // @ts-ignore
      err.status = 502;
      // @ts-ignore
      err.code = 'PROVIDER_RESUME_FAILED';
      throw err;
    }
    providerResumed = true;
  }

  const row = await resumeSubscriptionInDb(undefined, accountId);
  if (!row) {
    const err = new Error('Cannot resume an expired or non-existent subscription without payment');
    // @ts-ignore
    err.status = 402;
    // @ts-ignore
    err.code = 'SUBSCRIPTION_PERIOD_EXPIRED';
    throw err;
  }

  return {
    status: 'Active',
    renewalDate: row.current_period_end || null,
    providerResumed,
    billingModel: existing.provider_subscription_id ? 'provider_recurring' : 'local_prepaid'
  };
}

/**
 * Preview a subscription plan change without fabricating proration rules.
 * @param {string} accountId
 * @param {string} rawPlanId
 */
export async function previewSubscriptionChange(accountId, rawPlanId) {
  const { getPool } = await import('../../persistence/connection.mjs');
  const pool = getPool();
  const [rawBase, rawInterval] = String(rawPlanId || '').trim().split(':');
  const basePlanId = String(rawBase || '').trim().toLowerCase();
  const interval = rawInterval ? String(rawInterval).trim().toLowerCase() : null;

  if (!basePlanId) {
    const err = new Error('planId is required');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'VALIDATION';
    throw err;
  }
  if (interval && interval !== 'monthly' && interval !== 'annual') {
    const err = new Error(`Invalid billing interval: ${interval}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_BILLING_INTERVAL';
    throw err;
  }

  const planRes = await pool.query(
    `SELECT plan_id, monthly_price, annual_price, currency FROM subscription_plans WHERE LOWER(plan_id) = LOWER($1) AND is_active = true`,
    [basePlanId]
  );
  if (planRes.rows.length === 0) {
    const err = new Error('Target plan not found or inactive');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'NOT_FOUND';
    throw err;
  }
  const target = planRes.rows[0];
  const sub = await findSubscriptionByAccount(pool, accountId);
  const effectiveInterval = interval || (sub?.billing_interval ? String(sub.billing_interval).toLowerCase() : 'monthly');
  const targetPrice = effectiveInterval === 'annual' ? Number(target.annual_price) : Number(target.monthly_price);

  return {
    fromPlanId: sub?.plan_id || 'none',
    toPlanId: target.plan_id,
    billingInterval: effectiveInterval,
    currency: target.currency || 'NGN',
    prorationSupported: false,
    requiresPayment: true,
    nextCharge: targetPrice,
    effectiveAt: new Date().toISOString()
  };
}

/**
 * Validate and handle a subscription plan change request.
 * Prevents arbitrary plan relabelling without payment/proration and is idempotent per Idempotency-Key.
 *
 * @param {string} accountId
 * @param {string} rawPlanId
 * @param {string} idempotencyKey
 */
export async function changeSubscriptionPlan(accountId, rawPlanId, idempotencyKey) {
  const { withTransaction } = await import('../../persistence/transaction.mjs');
  const [rawBase, rawInterval] = String(rawPlanId || '').trim().split(':');
  const basePlanId = String(rawBase || '').trim().toLowerCase();
  const normalizedInterval = rawInterval
    ? (rawInterval.toLowerCase() === 'month' ? 'monthly' : rawInterval.toLowerCase())
    : null;

  if (!basePlanId) {
    const err = new Error('plan_id is required');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'VALIDATION';
    throw err;
  }

  if (normalizedInterval && normalizedInterval !== 'monthly' && normalizedInterval !== 'annual') {
    const err = new Error(`Unsupported billing interval: ${normalizedInterval}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_BILLING_INTERVAL';
    throw err;
  }

  return withTransaction('READ COMMITTED', async (client) => {
    await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);

    const planRes = await client.query(
      `SELECT plan_id, monthly_price, annual_price, is_active FROM subscription_plans WHERE LOWER(plan_id) = LOWER($1) AND is_active = true`,
      [basePlanId]
    );
    if (planRes.rows.length === 0) {
      const err = new Error('Target subscription plan not found or inactive');
      // @ts-ignore
      err.status = 400;
      // @ts-ignore
      err.code = 'INVALID_PLAN';
      throw err;
    }
    const targetPlan = planRes.rows[0];

    const subRes = await client.query(
      `SELECT subscription_id, plan_id, billing_interval, status, current_period_end, cancel_at_period_end
       FROM subscriptions
       WHERE account_id = $1 AND status = 'ACTIVE'
       ORDER BY current_period_end DESC NULLS LAST, created_at DESC
       LIMIT 1 FOR UPDATE`,
      [accountId]
    );
    if (subRes.rows.length === 0) {
      const err = new Error('No active subscription found');
      // @ts-ignore
      err.status = 404;
      // @ts-ignore
      err.code = 'NOT_FOUND';
      throw err;
    }
    const current = subRes.rows[0];
    const currentInterval = String(current.billing_interval || 'monthly').toLowerCase();
    const targetInterval = normalizedInterval || currentInterval;

    // Idempotent no-op if already on the exact target plan & billing interval
    if (
      String(current.plan_id).toLowerCase() === String(targetPlan.plan_id).toLowerCase() &&
      currentInterval === targetInterval
    ) {
      return {
        id: current.subscription_id,
        planId: current.plan_id,
        billingInterval: currentInterval,
        status: current.status.toLowerCase(),
        currentPeriodEnd: current.current_period_end,
        cancelAtPeriodEnd: Boolean(current.cancel_at_period_end)
      };
    }

    // Paid plan or interval switches require a verified payment checkout (no unbilled relabelling or invented proration)
    const err = new Error('Plan or billing interval changes require completing a payment checkout; unbilled relabelling is not permitted');
    // @ts-ignore
    err.status = 402;
    // @ts-ignore
    err.code = 'PLAN_CHANGE_REQUIRES_PAYMENT';
    throw err;
  });
}

/**
 * Create a persistent invoice record in database with statutory VAT fields
 * @param {string} accountId 
 * @param {Object} invoiceData 
 * @returns {Promise<Object>}
 */
export async function createInvoice(accountId, invoiceData) {
  return upsertInvoice(undefined, accountId, invoiceData);
}

/**
 * Apply payment success state transition:
 * - Upserts subscription to ACTIVE
 * - Upserts license to VALID with entitlements
 * - Upserts invoice with VAT breakdown
 * - Emits canonical WebSocket events: SUBSCRIPTION_STATUS_CHANGED, LICENSE_UPDATED
 * @param {import('pg').PoolClient | import('pg').Pool} [client]
 * @param {Object} params
 * @param {string} params.accountId
 * @param {string} [params.planId]
 * @param {string} [params.billingInterval]
 * @param {number} [params.amount]
 * @param {string} [params.reference]
 * @param {string} [params.receiptUrl]
 * @param {string} [params.providerSubId]
 * @returns {Promise<Object>}
 */
export async function applyPaymentSuccess(client, {
  accountId,
  planId = 'pro',
  billingInterval = 'monthly',
  amount = 10000,
  reference,
  providerTxId = null,
  receiptUrl = null,
  providerSubId = null
}) {
  const { getPool } = await import('../../persistence/connection.mjs');
  const runner = client || getPool();
  const effectivePlanId = planId || 'pro';
  const normalizedPlanId = effectivePlanId.toLowerCase();
  const interval = (billingInterval || 'monthly').toLowerCase();
  const periodInterval = interval === 'annual' ? '365 days' : '30 days';
  const ref = String(reference || `ref-${Date.now()}`).trim();
  const txIdStr = providerTxId ? String(providerTxId).trim() : ref;

  // Serialize concurrent payment redemptions (/checkout/verify vs outbox webhook worker) for this account (F-04)
  await runner.query(
    'SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE',
    [accountId]
  );

  // Canonical multi-alias replay & cross-account theft check (USF-02 / ADR-03)
  const candidateRefs = Array.from(new Set([ref, txIdStr, `inv-${ref}`, `inv-${txIdStr}`]));
  const existingInvRes = await runner.query(
    `SELECT id, reference, account_id FROM invoices
     WHERE reference = ANY($1::text[]) OR id = ANY($1::text[])
     FOR UPDATE`,
    [candidateRefs]
  );
  if (existingInvRes.rows.length > 0) {
    const err = new Error('Payment transaction reference has already been redeemed');
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'PAYMENT_ALREADY_REDEEMED';
    throw err;
  }

  // Validate planId against subscription_plans / plan_entitlements (USF-02)
  const planCheckRes = await runner.query(
    'SELECT plan_id, entitlements FROM subscription_plans WHERE LOWER(plan_id) = $1',
    [normalizedPlanId]
  );
  const entRes = await runner.query(
    'SELECT plan_id, capabilities, limits FROM plan_entitlements WHERE LOWER(plan_id) = $1',
    [normalizedPlanId]
  );
  if (planCheckRes.rows.length === 0 && entRes.rows.length === 0) {
    const err = new Error(`Unknown subscription plan: ${effectivePlanId}`);
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_PLAN';
    throw err;
  }
  const canonicalPlanId = planCheckRes.rows[0]?.plan_id || entRes.rows[0]?.plan_id || effectivePlanId;

  // Fetch entitlements for capabilities & limits from authoritative plan_entitlements + subscription_plans.entitlements
  let capabilities = ['CAP_AUTOMATION_START', 'CAP_AUTOMATION_STOP', 'CAP_FILE_UPLOAD', 'CAP_TACTICAL_BET', 'CAP_CASH_OUT', 'CAP_CONFIG_MODIFY'];
  let limits = { max_machines: 5, max_concurrent_browsers: 5, risk_tier: 'LOW' };
  const subPlanEntitlements = (planCheckRes.rows[0]?.entitlements && typeof planCheckRes.rows[0].entitlements === 'object')
    ? planCheckRes.rows[0].entitlements
    : {};
  if (entRes.rows.length > 0) {
    const rawCaps = Array.isArray(entRes.rows[0].capabilities) ? entRes.rows[0].capabilities : capabilities;
    capabilities = Array.from(new Set([...rawCaps, 'CAP_AUTOMATION_START', 'CAP_AUTOMATION_STOP']));
    limits = {
      ...subPlanEntitlements,
      ...(entRes.rows[0].limits || limits)
    };
  } else {
    limits = {
      ...subPlanEntitlements,
      ...limits
    };
  }

  // Verify latest license has not been administratively REVOKED (CRITICAL-03 / REM-04)
  const licCheck = await runner.query(
    'SELECT license_id, status FROM licenses WHERE account_id = $1 ORDER BY expires_at DESC NULLS LAST, created_at DESC LIMIT 1 FOR UPDATE',
    [accountId]
  );
  if (licCheck.rows.length > 0 && licCheck.rows[0].status === 'REVOKED') {
    const err = new Error('License has been administratively revoked and cannot be reactivated without administrator clearance');
    // @ts-ignore
    err.status = 403;
    // @ts-ignore
    err.code = 'LICENSE_REVOKED';
    throw err;
  }

  // 1. Ensure subscription row exists and is ACTIVE (extend remaining unexpired period rather than resetting)
  const subCheck = await runner.query(
    'SELECT subscription_id, status, current_period_end FROM subscriptions WHERE account_id = $1 ORDER BY current_period_end DESC, created_at DESC LIMIT 1 FOR UPDATE',
    [accountId]
  );
  let subId;
  let effectivePeriodEnd = null;
  if (subCheck.rows.length > 0) {
    subId = subCheck.rows[0].subscription_id;
    const existingEnd = subCheck.rows[0].current_period_end ? new Date(subCheck.rows[0].current_period_end) : null;
    const hasUnexpiredTime = Boolean(
      existingEnd &&
      existingEnd > new Date() &&
      (subCheck.rows[0].status === 'ACTIVE' || subCheck.rows[0].status === 'CANCELLED')
    );

    // Expire any other active subscriptions for this account to preserve partial unique index
    await runner.query(
      `UPDATE subscriptions SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'ACTIVE' AND subscription_id != $2`,
      [accountId, subId]
    );
    const updSub = await runner.query(
      `UPDATE subscriptions
       SET status = 'ACTIVE',
           plan_id = $1,
           billing_interval = $2,
           cancelled_at = NULL,
           cancel_at_period_end = false,
           current_period_start = CASE WHEN $3::boolean THEN current_period_end ELSE now() END,
           current_period_end = CASE WHEN $3::boolean THEN current_period_end + interval '${periodInterval}' ELSE now() + interval '${periodInterval}' END,
           updated_at = now()
       WHERE subscription_id = $4
       RETURNING current_period_end`,
      [canonicalPlanId, interval, hasUnexpiredTime, subId]
    );
    effectivePeriodEnd = updSub.rows[0]?.current_period_end || null;
  } else {
    // Expire any existing active subscription before insert
    await runner.query(
      `UPDATE subscriptions SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'ACTIVE'`,
      [accountId]
    );
    const insSub = await runner.query(`
      INSERT INTO subscriptions (account_id, provider_subscription_id, plan_id, billing_interval, status, cancel_at_period_end, current_period_start, current_period_end)
      VALUES ($1, $2, $3, $4, 'ACTIVE', false, now(), now() + interval '${periodInterval}')
      RETURNING subscription_id, current_period_end
    `, [accountId, providerSubId || null, effectivePlanId, interval]);
    subId = insSub.rows[0].subscription_id;
    effectivePeriodEnd = insSub.rows[0]?.current_period_end || null;
  }

  // 2. Ensure license row exists and is VALID
  let licenseKey = `lic-${accountId}`;
  let licenseExpiresAt = null;
  if (licCheck.rows.length > 0) {
    licenseKey = licCheck.rows[0].license_id || licenseKey;
    // Expire any other valid licenses for this account to preserve partial unique index
    await runner.query(
      `UPDATE licenses SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'VALID' AND license_id != $2`,
      [accountId, licenseKey]
    );
    const updLicRes = await runner.query(`
      UPDATE licenses 
      SET status = 'VALID', plan_id = $1, capabilities = $2, limits = $3, expires_at = COALESCE($4, now() + interval '${periodInterval}'),
          license_revision = license_revision + 1, updated_at = now()
      WHERE license_id = $5 AND status != 'REVOKED'
      RETURNING expires_at
    `, [canonicalPlanId, JSON.stringify(capabilities), JSON.stringify(limits), effectivePeriodEnd, licenseKey]);
    licenseExpiresAt = updLicRes.rows[0]?.expires_at || null;
  } else {
    // Expire any existing valid license before insert
    await runner.query(
      `UPDATE licenses SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'VALID'`,
      [accountId]
    );
    const insLicRes = await runner.query(`
      INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, issued_at, expires_at, license_revision)
      VALUES ($1, $2, 'VALID', $3, $4, now(), COALESCE($5, now() + interval '${periodInterval}'), 1)
      RETURNING license_id, expires_at
    `, [accountId, canonicalPlanId, JSON.stringify(capabilities), JSON.stringify(limits), effectivePeriodEnd]);
    licenseKey = insLicRes.rows[0]?.license_id || licenseKey;
    licenseExpiresAt = insLicRes.rows[0]?.expires_at || null;
  }

  // 3. Persist invoice record in invoices table (canonical id = inv-${txIdStr}, reference = ${ref})
  const majorAmount = Number(amount);
  const invId = `inv-${txIdStr}`;
  const taxRate = 0.075;
  const subtotal = Math.round((majorAmount / (1 + taxRate)) * 100) / 100;
  const taxAmount = Math.round((majorAmount - subtotal) * 100) / 100;
  const planNameResolved = normalizedPlanId.charAt(0).toUpperCase() + normalizedPlanId.slice(1).toLowerCase();

  try {
    await runner.query(`
      INSERT INTO invoices (
        id, account_id, reference, amount, currency, status, paid_at, receipt_url,
        subtotal, tax_amount, tax_rate, plan_name, billing_interval, currency_symbol
      )
      VALUES ($1, $2, $3, $4, 'NGN', 'Paid', now(), $5, $6, $7, $8, $9, $10, '₦')
    `, [invId, accountId, ref, majorAmount, receiptUrl || null, subtotal, taxAmount, taxRate, planNameResolved, interval]);
  } catch (invErr) {
    if (invErr && invErr.code === '23505') {
      const dupErr = new Error('Payment transaction reference has already been redeemed');
      // @ts-ignore
      dupErr.status = 409;
      // @ts-ignore
      dupErr.code = 'PAYMENT_ALREADY_REDEEMED';
      throw dupErr;
    }
    throw invErr;
  }

  // Broadcast to connected ACP / UI instances
  try {
    const { broadcast } = await import('../../websocket/server.mjs');
    broadcast('SUBSCRIPTION_STATUS_CHANGED', {
      subscriptionId: subId,
      accountId,
      subscription: {
        planId: normalizedPlanId,
        status: 'ACTIVE',
        capabilities
      },
      timestamp: new Date().toISOString()
    }, accountId);

    broadcast('LICENSE_UPDATED', {
      licenseKey,
      accountId,
      license: {
        licenseId: licenseKey,
        planId: normalizedPlanId,
        status: 'VALID',
        capabilities,
        limits,
        expiresAt: licenseExpiresAt
      },
      capabilities,
      limits,
      timestamp: new Date().toISOString()
    }, accountId);
  } catch (wsErr) {
    // Non-critical if websocket is not active
  }

  return {
    subscriptionId: subId,
    status: 'ACTIVE',
    planId: normalizedPlanId,
    licenseId: licenseKey,
    licenseStatus: 'VALID',
    expiresAt: licenseExpiresAt,
    capabilities,
    limits
  };
}
