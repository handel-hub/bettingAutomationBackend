// @ts-check
import { upsertPaymentReviewCase, updateCheckoutSessionState } from './transaction-repository.mjs';

/**
 * Emit post-commit WebSocket notifications. Must only be called AFTER database COMMIT succeeds.
 * @param {Array<{ topic: string, payload: Record<string, any>, accountId: string }>} events
 */
export async function emitPostCommitEntitlementEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return;
  try {
    const { broadcast } = await import('../../websocket/server.mjs');
    for (const evt of events) {
      broadcast(evt.topic, evt.payload, evt.accountId);
    }
  } catch {
    // Non-critical if WebSocket server is not active in isolated/CLI context
  }
}

/**
 * Idempotently redeem an independently verified, eligible payment transaction into
 * subscription period + license + invoice inside the caller's database transaction.
 *
 * Guarantees:
 * - Only SUCCESSFUL + VERIFIED + eligible payments with paid_amount_minor >= expected_amount_minor can redeem.
 * - Serializes on account row (`FOR UPDATE`) and `payment_transactions` row (`FOR UPDATE`).
 * - A payment can grant at most one `subscription_periods` row and one `invoices` row.
 * - Active/unexpired subscriptions are extended from `current_period_end` rather than reset to `now()`.
 * - Outbox `ENTITLEMENT_GRANTED` event is inserted inside the transaction (never published before COMMIT).
 * - WebSocket broadcasts are returned in `postCommitEvents` so caller emits only after COMMIT.
 *
 * @param {import('pg').PoolClient} client
 * @param {{ paymentId: string, providerSubId?: string | null, receiptUrl?: string | null, taxRate?: number, expectedAccountId?: string | null, expectedCheckoutSessionId?: string | null }} params
 */
export async function redeemPayment(
  client,
  {
    paymentId,
    providerSubId = null,
    receiptUrl = null,
    taxRate = 0,
    expectedAccountId = null,
    expectedCheckoutSessionId = null
  }
) {
  const payRes = await client.query(
    `SELECT * FROM payment_transactions WHERE payment_id = $1 FOR UPDATE`,
    [paymentId]
  );
  if (payRes.rows.length === 0) {
    const err = new Error(`Payment transaction not found: ${paymentId}`);
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'PAYMENT_NOT_FOUND';
    throw err;
  }

  const payment = payRes.rows[0];

  if (expectedAccountId && payment.account_id !== expectedAccountId) {
    const err = new Error('Refusing redemption: payment transaction belongs to a different account');
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'PROVIDER_TX_COLLISION';
    throw err;
  }

  if (expectedCheckoutSessionId && payment.checkout_session_id && payment.checkout_session_id !== expectedCheckoutSessionId) {
    const err = new Error('Refusing redemption: payment transaction belongs to a different checkout session');
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'PROVIDER_TX_COLLISION';
    throw err;
  }

  // Idempotent return if already redeemed
  if (payment.redemption_status === 'REDEEMED') {
    const subRes = await client.query(
      `SELECT subscription_id, plan_id, status, current_period_end FROM subscriptions WHERE account_id = $1 ORDER BY current_period_end DESC, created_at DESC LIMIT 1`,
      [payment.account_id]
    );
    const licRes = await client.query(
      `SELECT license_id, status, capabilities, limits, expires_at FROM licenses WHERE account_id = $1 ORDER BY expires_at DESC NULLS LAST, created_at DESC LIMIT 1`,
      [payment.account_id]
    );
    return {
      redeemed: true,
      alreadyRedeemed: true,
      paymentId: payment.payment_id,
      subscriptionId: subRes.rows[0]?.subscription_id || payment.subscription_id,
      status: subRes.rows[0]?.status || 'ACTIVE',
      planId: (subRes.rows[0]?.plan_id || payment.plan_id || 'pro').toLowerCase(),
      licenseId: licRes.rows[0]?.license_id || null,
      licenseStatus: licRes.rows[0]?.status || 'VALID',
      expiresAt: licRes.rows[0]?.expires_at || subRes.rows[0]?.current_period_end || null,
      capabilities: licRes.rows[0]?.capabilities || [],
      limits: licRes.rows[0]?.limits || {},
      postCommitEvents: []
    };
  }

  // Enforce state-machine eligibility before any entitlement grant
  const isFinanciallySuccessful = payment.financial_status === 'SUCCESSFUL' || payment.financial_status === 'CONFIRMED';
  const isVerified = payment.verification_status === 'VERIFIED';
  const isRedemptionEligible = ['PENDING', 'PENDING_REDEMPTION', 'PROCESSING'].includes(payment.redemption_status);

  if (!isFinanciallySuccessful || !isVerified || !isRedemptionEligible || !payment.account_id) {
    return {
      redeemed: false,
      alreadyRedeemed: false,
      paymentId: payment.payment_id,
      reason: payment.redemption_failure_reason || `Payment not eligible for redemption (financial=${payment.financial_status}, verification=${payment.verification_status}, redemption=${payment.redemption_status})`,
      postCommitEvents: []
    };
  }

  // Defense-in-depth: never allow underpayment to redeem even on manual retry
  if (payment.expected_amount_minor !== null && payment.expected_amount_minor !== undefined) {
    const expectedMinor = BigInt(payment.expected_amount_minor);
    const paidMinor = BigInt(payment.paid_amount_minor);
    if (paidMinor < expectedMinor) {
      await client.query(
        `UPDATE payment_transactions
         SET redemption_status = 'REQUIRES_REVIEW',
             redemption_failure_reason = 'UNDERPAID',
             updated_at = now()
         WHERE payment_id = $1`,
        [payment.payment_id]
      );
      await upsertPaymentReviewCase(client, {
        paymentId: payment.payment_id,
        accountId: payment.account_id,
        checkoutSessionId: payment.checkout_session_id,
        caseType: 'UNDERPAID',
        expectedAmountMinor: Number(expectedMinor),
        actualAmountMinor: Number(paidMinor),
        currency: payment.currency,
        details: { reason: 'Blocked underpayment in redemption guard' }
      });
      return {
        redeemed: false,
        alreadyRedeemed: false,
        paymentId: payment.payment_id,
        reason: 'UNDERPAID',
        postCommitEvents: []
      };
    }
  }

  // Lock account row to serialize concurrent redemptions for this tenant
  await client.query(
    'SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE',
    [payment.account_id]
  );

  // Check if another payment already redeemed this checkout session
  if (payment.checkout_session_id) {
    const priorRes = await client.query(
      `SELECT payment_id FROM payment_transactions
       WHERE checkout_session_id = $1 AND redemption_status = 'REDEEMED' AND payment_id != $2
       LIMIT 1`,
      [payment.checkout_session_id, payment.payment_id]
    );
    if (priorRes.rows.length > 0) {
      await client.query(
        `UPDATE payment_transactions
         SET redemption_status = 'REQUIRES_REVIEW',
             redemption_failure_reason = 'DUPLICATE_CHECKOUT_PAYMENT',
             updated_at = now()
         WHERE payment_id = $1`,
        [payment.payment_id]
      );
      await upsertPaymentReviewCase(client, {
        paymentId: payment.payment_id,
        accountId: payment.account_id,
        checkoutSessionId: payment.checkout_session_id,
        caseType: 'DUPLICATE_CHECKOUT_PAYMENT',
        expectedAmountMinor: payment.expected_amount_minor !== null ? Number(payment.expected_amount_minor) : null,
        actualAmountMinor: Number(payment.paid_amount_minor),
        currency: payment.currency,
        details: { originalRedeemedPaymentId: priorRes.rows[0].payment_id }
      });
      return {
        redeemed: false,
        alreadyRedeemed: false,
        paymentId: payment.payment_id,
        reason: 'DUPLICATE_CHECKOUT_PAYMENT',
        postCommitEvents: []
      };
    }
  }

  // Check if license has been administratively REVOKED (CRITICAL-03 / REM-04)
  const licCheck = await client.query(
    `SELECT license_id, status FROM licenses
     WHERE account_id = $1
     ORDER BY expires_at DESC NULLS LAST, created_at DESC
     LIMIT 1 FOR UPDATE`,
    [payment.account_id]
  );
  if (licCheck.rows.length > 0 && licCheck.rows[0].status === 'REVOKED') {
    await client.query(
      `UPDATE payment_transactions
       SET redemption_status = 'REQUIRES_REVIEW',
           redemption_failure_reason = 'LICENSE_REVOKED',
           updated_at = now()
       WHERE payment_id = $1`,
      [payment.payment_id]
    );
    await upsertPaymentReviewCase(client, {
      paymentId: payment.payment_id,
      accountId: payment.account_id,
      checkoutSessionId: payment.checkout_session_id,
      caseType: 'REVOKED_LICENSE',
      expectedAmountMinor: payment.expected_amount_minor !== null ? Number(payment.expected_amount_minor) : null,
      actualAmountMinor: Number(payment.paid_amount_minor),
      currency: payment.currency,
      details: { licenseId: licCheck.rows[0].license_id }
    });
    return {
      redeemed: false,
      alreadyRedeemed: false,
      paymentId: payment.payment_id,
      reason: 'LICENSE_REVOKED',
      postCommitEvents: []
    };
  }

  // Resolve plan & entitlements (note: if checkout snapshot exists, we still allow inactive plan if snapshotted at checkout,
  // falling back to plan_entitlements)
  const effectivePlanId = (payment.plan_id || 'pro').toLowerCase();
  const interval = (payment.billing_interval || 'monthly').toLowerCase() === 'annual' ? 'annual' : 'monthly';
  const periodInterval = interval === 'annual' ? '365 days' : '30 days';

  const planCheckRes = await client.query(
    'SELECT plan_id, name, tax_rate, entitlements FROM subscription_plans WHERE LOWER(plan_id) = $1',
    [effectivePlanId]
  );
  const entRes = await client.query(
    'SELECT plan_id, capabilities, limits FROM plan_entitlements WHERE LOWER(plan_id) = $1',
    [effectivePlanId]
  );
  if (planCheckRes.rows.length === 0 && entRes.rows.length === 0) {
    await client.query(
      `UPDATE payment_transactions
       SET redemption_status = 'REQUIRES_REVIEW',
           redemption_failure_reason = 'INACTIVE_PLAN',
           updated_at = now()
       WHERE payment_id = $1`,
      [payment.payment_id]
    );
    await upsertPaymentReviewCase(client, {
      paymentId: payment.payment_id,
      accountId: payment.account_id,
      checkoutSessionId: payment.checkout_session_id,
      caseType: 'INACTIVE_PLAN',
      expectedAmountMinor: payment.expected_amount_minor !== null ? Number(payment.expected_amount_minor) : null,
      actualAmountMinor: Number(payment.paid_amount_minor),
      currency: payment.currency,
      details: { planId: effectivePlanId }
    });
    return {
      redeemed: false,
      alreadyRedeemed: false,
      paymentId: payment.payment_id,
      reason: 'INACTIVE_PLAN',
      postCommitEvents: []
    };
  }

  const canonicalPlanId = planCheckRes.rows[0]?.plan_id || entRes.rows[0]?.plan_id || effectivePlanId;
  const planNameResolved = planCheckRes.rows[0]?.name || (effectivePlanId.charAt(0).toUpperCase() + effectivePlanId.slice(1));
  const resolvedTaxRate = planCheckRes.rows[0]?.tax_rate !== undefined && planCheckRes.rows[0]?.tax_rate !== null
    ? Number(planCheckRes.rows[0].tax_rate)
    : Number(taxRate || 0);

  let capabilities = ['CAP_AUTOMATION_START', 'CAP_AUTOMATION_STOP', 'CAP_FILE_UPLOAD', 'CAP_TACTICAL_BET', 'CAP_CASH_OUT', 'CAP_CONFIG_MODIFY'];
  let limits = { max_machines: 5, max_concurrent_browsers: 5, risk_tier: 'LOW' };
  const subPlanEntitlements = (planCheckRes.rows[0]?.entitlements && typeof planCheckRes.rows[0].entitlements === 'object')
    ? planCheckRes.rows[0].entitlements
    : {};
  if (entRes.rows.length > 0) {
    const rawCaps = Array.isArray(entRes.rows[0].capabilities) ? entRes.rows[0].capabilities : capabilities;
    capabilities = Array.from(new Set([...rawCaps, 'CAP_AUTOMATION_START', 'CAP_AUTOMATION_STOP']));
    limits = { ...subPlanEntitlements, ...(entRes.rows[0].limits || limits) };
  } else {
    limits = { ...subPlanEntitlements, ...limits };
  }

  // Mark PROCESSING while applying
  await client.query(
    `UPDATE payment_transactions SET redemption_status = 'PROCESSING', updated_at = now() WHERE payment_id = $1`,
    [payment.payment_id]
  );

  // 1. Extend or activate subscription (preserving remaining active period time)
  const subCheck = payment.subscription_id
    ? await client.query('SELECT * FROM subscriptions WHERE subscription_id = $1 FOR UPDATE', [payment.subscription_id])
    : await client.query('SELECT * FROM subscriptions WHERE account_id = $1 ORDER BY current_period_end DESC, created_at DESC LIMIT 1 FOR UPDATE', [payment.account_id]);

  let subId;
  let periodStart;
  let periodEnd;
  let changeType = 'INITIAL';

  if (subCheck.rows.length > 0) {
    const existingSub = subCheck.rows[0];
    subId = existingSub.subscription_id;

    const existingEnd = existingSub.current_period_end ? new Date(existingSub.current_period_end) : null;
    const nowDate = new Date();
    const hasUnexpiredTime = Boolean(
      existingEnd &&
      existingEnd > nowDate &&
      (existingSub.status === 'ACTIVE' || existingSub.status === 'CANCELLED')
    );

    if (hasUnexpiredTime) {
      changeType = existingSub.status === 'CANCELLED' ? 'REACTIVATION' : (payment.subscription_id ? 'RENEWAL' : 'EXTENSION');
    } else {
      changeType = 'RENEWAL';
    }

    // Expire any other ACTIVE rows to satisfy partial unique index
    await client.query(
      `UPDATE subscriptions SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'ACTIVE' AND subscription_id != $2`,
      [payment.account_id, subId]
    );

    const updSubRes = await client.query(
      `UPDATE subscriptions
       SET status = 'ACTIVE',
           plan_id = $1,
           billing_interval = $2,
           cancelled_at = NULL,
           cancel_at_period_end = false,
           latest_payment_id = $3,
           provider_subscription_id = COALESCE($4, provider_subscription_id),
           current_period_start = CASE
             WHEN $5::boolean THEN current_period_end
             ELSE now()
           END,
           current_period_end = CASE
             WHEN $5::boolean THEN current_period_end + interval '${periodInterval}'
             ELSE now() + interval '${periodInterval}'
           END,
           updated_at = now()
       WHERE subscription_id = $6
       RETURNING current_period_start, current_period_end`,
      [canonicalPlanId, interval, payment.payment_id, providerSubId || null, hasUnexpiredTime, subId]
    );
    periodStart = updSubRes.rows[0].current_period_start;
    periodEnd = updSubRes.rows[0].current_period_end;
  } else {
    await client.query(
      `UPDATE subscriptions SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'ACTIVE'`,
      [payment.account_id]
    );

    const insSubRes = await client.query(
      `INSERT INTO subscriptions (
         account_id, provider_subscription_id, plan_id, billing_interval,
         status, cancel_at_period_end, latest_payment_id,
         current_period_start, current_period_end
       )
       VALUES ($1, $2, $3, $4, 'ACTIVE', false, $5, now(), now() + interval '${periodInterval}')
       RETURNING subscription_id, current_period_start, current_period_end`,
      [payment.account_id, providerSubId || null, canonicalPlanId, interval, payment.payment_id]
    );
    subId = insSubRes.rows[0].subscription_id;
    periodStart = insSubRes.rows[0].current_period_start;
    periodEnd = insSubRes.rows[0].current_period_end;
  }

  // 2. Insert append-only subscription_periods record (enforces 1 period per payment_id)
  const periodRes = await client.query(
    `INSERT INTO subscription_periods (
       subscription_id, account_id, payment_id, plan_id, billing_interval,
       change_type, period_start, period_end
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING period_id`,
    [subId, payment.account_id, payment.payment_id, canonicalPlanId, interval, changeType, periodStart, periodEnd]
  );
  const subscriptionPeriodId = periodRes.rows[0].period_id;

  // 3. Upsert license (no Keygen CE participation)
  let licenseKey;
  let licenseExpiresAt;
  if (licCheck.rows.length > 0) {
    licenseKey = licCheck.rows[0].license_id;
    await client.query(
      `UPDATE licenses SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'VALID' AND license_id != $2`,
      [payment.account_id, licenseKey]
    );
    const updLicRes = await client.query(
      `UPDATE licenses
       SET status = 'VALID',
           plan_id = $1,
           capabilities = $2,
           limits = $3,
           expires_at = $4,
           license_revision = license_revision + 1,
           updated_at = now()
       WHERE license_id = $5 AND status != 'REVOKED'
       RETURNING expires_at`,
      [canonicalPlanId, JSON.stringify(capabilities), JSON.stringify(limits), periodEnd, licenseKey]
    );
    licenseExpiresAt = updLicRes.rows[0]?.expires_at || periodEnd;
  } else {
    await client.query(
      `UPDATE licenses SET status = 'EXPIRED', updated_at = now() WHERE account_id = $1 AND status = 'VALID'`,
      [payment.account_id]
    );
    const insLicRes = await client.query(
      `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, issued_at, expires_at, license_revision)
       VALUES ($1, $2, 'VALID', $3, $4, now(), $5, 1)
       RETURNING license_id, expires_at`,
      [payment.account_id, canonicalPlanId, JSON.stringify(capabilities), JSON.stringify(limits), periodEnd]
    );
    licenseKey = insLicRes.rows[0].license_id;
    licenseExpiresAt = insLicRes.rows[0].expires_at;
  }

  // 4. Persist invoice linked 1:1 to payment_id & subscription_period_id using integer minor math.
  // Invoice reflects the purchased commercial amount (expected_amount_minor); excess overpayment is
  // tracked separately on payment_transactions + payment_review_cases, and provider fees are never added.
  const paidMinor = Number(payment.paid_amount_minor);
  const expectedMinor = payment.expected_amount_minor !== null && payment.expected_amount_minor !== undefined
    ? Number(payment.expected_amount_minor)
    : null;
  const invoiceAmountMinor = expectedMinor !== null && expectedMinor > 0 ? expectedMinor : paidMinor;
  const subtotalMinor = Math.round(invoiceAmountMinor / (1 + resolvedTaxRate));
  const taxAmountMinor = invoiceAmountMinor - subtotalMinor;
  const invId = `inv-${payment.provider}-${payment.provider_tx_id}`.slice(0, 100);
  const invReference = String(payment.provider_reference || payment.provider_tx_id);

  await client.query(
    `INSERT INTO invoices (
       id, account_id, reference, amount, currency, status, paid_at, receipt_url,
       subtotal, tax_amount, tax_rate, plan_name, billing_interval, currency_symbol,
       payment_id, subscription_period_id, provider, amount_minor, subtotal_minor, tax_amount_minor
     )
     VALUES (
       $1, $2, $3, $4, $5, 'Paid', COALESCE($6, now()), $7,
       $8, $9, $10, $11, $12, '₦',
       $13, $14, $15, $16, $17, $18
     )`,
    [
      invId,
      payment.account_id,
      invReference,
      (invoiceAmountMinor / 100).toFixed(2),
      payment.currency,
      payment.paid_at,
      receiptUrl || null,
      (subtotalMinor / 100).toFixed(2),
      (taxAmountMinor / 100).toFixed(2),
      resolvedTaxRate,
      planNameResolved,
      interval === 'annual' ? 'Annual' : 'Monthly',
      payment.payment_id,
      subscriptionPeriodId,
      payment.provider,
      invoiceAmountMinor,
      subtotalMinor,
      taxAmountMinor
    ]
  );

  // 5. Mark payment transaction REDEEMED & link subscription
  await client.query(
    `UPDATE payment_transactions
     SET redemption_status = 'REDEEMED',
         redeemed_at = now(),
         subscription_id = $2,
         updated_at = now()
     WHERE payment_id = $1`,
    [payment.payment_id, subId]
  );

  // 6. Update checkout session if associated
  if (payment.checkout_session_id) {
    await updateCheckoutSessionState(client, payment.checkout_session_id, {
      status: 'SUCCEEDED',
      charged: true,
      receipt_id: invId
    });
  }

  // 7. Transactional outbox event (published only if COMMIT succeeds)
  const subPayload = {
    subscriptionId: subId,
    accountId: payment.account_id,
    paymentId: payment.payment_id,
    subscriptionPeriodId,
    subscription: {
      planId: effectivePlanId,
      billingInterval: interval,
      status: 'ACTIVE',
      capabilities
    },
    timestamp: new Date().toISOString()
  };
  const licPayload = {
    licenseKey,
    accountId: payment.account_id,
    paymentId: payment.payment_id,
    license: {
      licenseId: licenseKey,
      planId: effectivePlanId,
      status: 'VALID',
      capabilities,
      limits,
      expiresAt: licenseExpiresAt
    },
    capabilities,
    limits,
    timestamp: new Date().toISOString()
  };

  await client.query(
    `INSERT INTO outbox_events (event_type, payload, idempotency_key)
     VALUES ('ENTITLEMENT_GRANTED', $1, $2)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [JSON.stringify({ subPayload, licPayload }), `entitlement-granted-${payment.payment_id}`]
  );

  return {
    redeemed: true,
    alreadyRedeemed: false,
    paymentId: payment.payment_id,
    subscriptionId: subId,
    subscriptionPeriodId,
    invoiceId: invId,
    status: 'ACTIVE',
    planId: effectivePlanId,
    billingInterval: interval,
    licenseId: licenseKey,
    licenseStatus: 'VALID',
    expiresAt: licenseExpiresAt,
    capabilities,
    limits,
    postCommitEvents: [
      { topic: 'SUBSCRIPTION_STATUS_CHANGED', payload: subPayload, accountId: payment.account_id },
      { topic: 'LICENSE_UPDATED', payload: licPayload, accountId: payment.account_id }
    ]
  };
}
