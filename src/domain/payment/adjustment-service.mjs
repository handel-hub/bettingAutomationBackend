// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { withTransaction } from '../../persistence/transaction.mjs';
import { getProvider } from './provider.mjs';
import { logEvent } from '../audit/service.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { upsertPaymentReviewCase } from './transaction-repository.mjs';
import { emitPostCommitEntitlementEvents } from './redemption-service.mjs';

const adjLogger = rootLogger.child({ component: 'PaymentAdjustment' });

const REFUNDABLE_FINANCIAL_STATUSES = new Set([
  'SUCCESSFUL',
  'CONFIRMED',
  'PARTIALLY_REFUNDED',
  'DISPUTED',
  'DISPUTE_LOST'
]);

const DISPUTE_STATUS_RANK = {
  OPEN: 1,
  EVIDENCE_SUBMITTED: 2,
  CLOSED: 3,
  WON: 4,
  LOST: 4
};

/**
 * Strip HTML, bearer tokens, and secrets before persisting error strings.
 * @param {unknown} err
 * @returns {string}
 */
function sanitizeAdjustmentError(err) {
  const msg = typeof err === 'string' ? err : (/** @type {any} */ (err)?.message || String(err || 'Unknown error'));
  return msg
    .replace(/<[^>]*>/g, ' ')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk_(live|test)_[A-Za-z0-9]+|FLWSECK_[A-Za-z0-9-]+)\b/g, '[REDACTED_KEY]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

/**
 * Resolve explicit entitlement adjustment when a full refund, reversal, or lost dispute is confirmed.
 * Never revokes an active subscription that is funded by a newer, unrelated valid payment period.
 * Partial adjustments never automatically revoke an entire subscription.
 *
 * @param {import('pg').PoolClient} client
 * @param {{ payment: any, reasonCode: 'FULL_REFUND' | 'PARTIAL_REFUND' | 'REVERSAL' | 'DISPUTE_LOST' }} params
 * @returns {Promise<{ adjusted: boolean, action: string, postCommitEvents: Array<{ topic: string, payload: Record<string, any>, accountId: string }> }>}
 */
async function applyEntitlementAdjustmentPolicyTx(client, { payment, reasonCode }) {
  if (!payment || !payment.account_id) {
    return { adjusted: false, action: 'NO_ACCOUNT', postCommitEvents: [] };
  }

  if (reasonCode === 'PARTIAL_REFUND') {
    return { adjusted: false, action: 'PARTIAL_NO_AUTO_REVOKE', postCommitEvents: [] };
  }

  // Check subscription period funded by this payment
  const periodRes = await client.query(
    `SELECT period_id, subscription_id, period_end
     FROM subscription_periods
     WHERE payment_id = $1
     LIMIT 1`,
    [payment.payment_id]
  );

  if (periodRes.rows.length === 0) {
    return { adjusted: false, action: 'NO_GRANTED_PERIOD', postCommitEvents: [] };
  }

  const fundedPeriod = periodRes.rows[0];
  const subId = fundedPeriod.subscription_id;

  // Check if a newer paid period from a DIFFERENT payment already supersedes this payment's period
  const newerPeriodRes = await client.query(
    `SELECT period_id
     FROM subscription_periods
     WHERE account_id = $1
       AND payment_id IS NOT NULL
       AND payment_id != $2
       AND (period_end > $3 OR created_at > (SELECT created_at FROM subscription_periods WHERE period_id = $4))
       AND change_type IN ('INITIAL', 'RENEWAL', 'EXTENSION', 'UPGRADE', 'REACTIVATION')
     LIMIT 1`,
    [payment.account_id, payment.payment_id, fundedPeriod.period_end, fundedPeriod.period_id]
  );

  if (newerPeriodRes.rows.length > 0) {
    return { adjusted: false, action: 'SUPERSEDED_BY_NEWER_PERIOD', postCommitEvents: [] };
  }

  const subRes = await client.query(
    `SELECT subscription_id, plan_id, billing_interval, status, current_period_end, latest_payment_id
     FROM subscriptions
     WHERE subscription_id = $1
     FOR UPDATE`,
    [subId]
  );

  if (subRes.rows.length === 0) {
    return { adjusted: false, action: 'SUBSCRIPTION_NOT_FOUND', postCommitEvents: [] };
  }

  const sub = subRes.rows[0];
  const now = new Date();
  if (sub.status === 'EXPIRED' || (sub.current_period_end && new Date(sub.current_period_end) <= now)) {
    return { adjusted: false, action: 'PRIOR_PERIOD_ALREADY_EXPIRED', postCommitEvents: [] };
  }

  if (sub.latest_payment_id && sub.latest_payment_id !== payment.payment_id) {
    return { adjusted: false, action: 'SUPERSEDED_BY_NEWER_PAYMENT', postCommitEvents: [] };
  }

  // This payment funded the current active/cancelled period with no newer payment: expire subscription & license
  await client.query(
    `UPDATE subscriptions
     SET status = 'EXPIRED',
         current_period_end = LEAST(current_period_end, now()),
         updated_at = now()
     WHERE subscription_id = $1 AND status IN ('ACTIVE', 'CANCELLED', 'PAST_DUE')`,
    [sub.subscription_id]
  );

  await client.query(
    `UPDATE licenses
     SET status = 'EXPIRED',
         expires_at = LEAST(expires_at, now()),
         updated_at = now()
     WHERE account_id = $1 AND status = 'VALID'`,
    [payment.account_id]
  );

  await client.query(
    `INSERT INTO subscription_periods (
       subscription_id, account_id, payment_id, plan_id, billing_interval,
       change_type, period_start, period_end
     )
     VALUES ($1, $2, NULL, $3, $4, 'REVOCATION', now(), now())`,
    [sub.subscription_id, payment.account_id, sub.plan_id, sub.billing_interval]
  );

  await client.query(
    `INSERT INTO outbox_events (event_type, payload, idempotency_key)
     VALUES ('SUBSCRIPTION_EXPIRED', $1, $2)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [
      JSON.stringify({
        subscriptionId: sub.subscription_id,
        accountId: payment.account_id,
        reason: reasonCode,
        paymentId: payment.payment_id
      }),
      `adj-expire-${reasonCode}-${payment.payment_id}`
    ]
  );

  return {
    adjusted: true,
    action: 'SUBSCRIPTION_EXPIRED',
    postCommitEvents: [
      {
        topic: 'SUBSCRIPTION_STATUS_CHANGED',
        accountId: payment.account_id,
        payload: {
          subscriptionId: sub.subscription_id,
          accountId: payment.account_id,
          subscription: { planId: String(sub.plan_id).toLowerCase(), status: 'EXPIRED' },
          reason: reasonCode,
          timestamp: new Date().toISOString()
        }
      }
    ]
  };
}

/**
 * Apply confirmed refund totals to `refunds`, `payment_transactions`, `invoices`, and entitlements
 * inside an active DB transaction. Safe against repeated or stale calls.
 *
 * @param {import('pg').PoolClient} client
 * @param {any} refundRow - Locked refund row (`FOR UPDATE`)
 * @param {{ providerRefundId?: string | null, amountMinor?: number | null, currency?: string, raw?: any }} confirmation
 * @param {{ actorType: 'ADMIN' | 'PROVIDER' | 'SYSTEM', actorId: string }} actor
 */
async function applyConfirmedRefundTx(client, refundRow, confirmation, actor) {
  const payRes = await client.query(
    `SELECT * FROM payment_transactions WHERE payment_id = $1 FOR UPDATE`,
    [refundRow.payment_id]
  );
  if (payRes.rows.length === 0) {
    throw new Error(`Payment not found for refund ${refundRow.refund_id}`);
  }
  const payment = payRes.rows[0];

  if (payment.account_id) {
    await client.query(`SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE`, [payment.account_id]);
  }

  // Idempotent return if this specific refund is already SUCCEEDED
  if (refundRow.status === 'SUCCEEDED') {
    return {
      refund: refundRow,
      payment,
      alreadyConfirmed: true,
      postCommitEvents: []
    };
  }

  const confirmedMinor = confirmation.amountMinor !== undefined && confirmation.amountMinor !== null
    ? Math.min(Number(refundRow.amount_minor), Math.round(Number(confirmation.amountMinor)))
    : Number(refundRow.amount_minor);

  if (!Number.isInteger(confirmedMinor) || confirmedMinor <= 0) {
    throw new Error('Confirmed refund amount must be a positive integer in minor units');
  }

  // Verify confirmed sum would not exceed paid_amount_minor
  const sumOtherRes = await client.query(
    `SELECT COALESCE(SUM(COALESCE(confirmed_amount_minor, amount_minor)), 0) AS total
     FROM refunds
     WHERE payment_id = $1 AND status = 'SUCCEEDED' AND refund_id != $2`,
    [payment.payment_id, refundRow.refund_id]
  );
  const priorConfirmedMinor = Number(sumOtherRes.rows[0].total);
  const paidMinor = Number(payment.paid_amount_minor);
  if (priorConfirmedMinor + confirmedMinor > paidMinor) {
    const err = new Error('Confirmed refund total would exceed original payment amount');
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'REFUND_EXCEEDS_BALANCE';
    throw err;
  }

  const newTotalRefundedMinor = priorConfirmedMinor + confirmedMinor;
  const isFullRefund = newTotalRefundedMinor >= paidMinor;
  const oldFinStatus = payment.financial_status;
  const newFinStatus = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

  const entPolicy = await applyEntitlementAdjustmentPolicyTx(client, {
    payment,
    reasonCode: isFullRefund ? 'FULL_REFUND' : 'PARTIAL_REFUND'
  });

  const updRefundRes = await client.query(
    `UPDATE refunds
     SET status = 'SUCCEEDED',
         confirmed_amount_minor = $2,
         provider_refund_id = COALESCE($3, provider_refund_id),
         provider_payload = COALESCE($4::jsonb, provider_payload),
         entitlement_adjusted = $5,
         entitlement_adjustment_action = $6,
         completed_at = COALESCE(completed_at, now()),
         last_error = NULL,
         updated_at = now()
     WHERE refund_id = $1
     RETURNING *`,
    [
      refundRow.refund_id,
      confirmedMinor,
      confirmation.providerRefundId || null,
      confirmation.raw ? JSON.stringify(confirmation.raw) : null,
      entPolicy.adjusted,
      entPolicy.action
    ]
  );

  // Never overwrite paid_amount_minor!
  const updPayRes = await client.query(
    `UPDATE payment_transactions
     SET refunded_amount_minor = $2,
         financial_status = $3,
         updated_at = now()
     WHERE payment_id = $1
     RETURNING *`,
    [payment.payment_id, newTotalRefundedMinor, newFinStatus]
  );

  // Update invoice using cumulative confirmed refund total
  const invRes = await client.query(`SELECT id, amount_minor, amount FROM invoices WHERE payment_id = $1 FOR UPDATE`, [payment.payment_id]);
  if (invRes.rows.length > 0) {
    const inv = invRes.rows[0];
    const invTotalMinor = inv.amount_minor !== null && inv.amount_minor !== undefined
      ? Number(inv.amount_minor)
      : Math.round(Number(inv.amount) * 100);
    const invStatus = newTotalRefundedMinor >= invTotalMinor ? 'Refunded' : 'PartiallyRefunded';
    await client.query(
      `UPDATE invoices
       SET refunded_amount_minor = $2,
           status = $3
       WHERE id = $1`,
      [inv.id, newTotalRefundedMinor, invStatus]
    );
  }

  await logEvent(client, {
    ...(payment.account_id ? { accountId: payment.account_id } : {}),
    eventType: 'PAYMENT_REFUNDED',
    severity: 'HIGH',
    actorType: actor.actorType,
    actorId: actor.actorId,
    oldState: oldFinStatus,
    newState: newFinStatus,
    result: 'SUCCESS',
    reason: refundRow.reason || 'Refund confirmed',
    metadata: {
      refundId: refundRow.refund_id,
      providerRefundId: confirmation.providerRefundId || refundRow.provider_refund_id,
      paymentId: payment.payment_id,
      paymentReference: payment.provider_reference || payment.provider_tx_id,
      confirmedAmountMinor: confirmedMinor,
      cumulativeRefundedMinor: newTotalRefundedMinor,
      currency: payment.currency,
      entitlementAction: entPolicy.action
    }
  });

  return {
    refund: updRefundRes.rows[0],
    payment: updPayRes.rows[0],
    alreadyConfirmed: false,
    entitlementAction: entPolicy.action,
    postCommitEvents: entPolicy.postCommitEvents
  };
}

/**
 * Authorized administrator initiates a full or partial refund.
 * Enforces RBAC (caller route enforces SUPER_ADMIN), idempotency, balance reservation against
 * concurrent requests, recoverable pre-provider persistence, and never assumes HTTP 200 alone means SUCCEEDED.
 *
 * @param {Object} params
 * @param {string} params.paymentId
 * @param {number} [params.amountMinor] - Optional; defaults to full remaining refundable balance
 * @param {string} [params.currency]
 * @param {string} params.reason
 * @param {string} params.idempotencyKey
 * @param {{ adminId: string, email?: string }} params.adminActor
 * @param {{ provider?: any }} [deps]
 */
export async function initiateAdminRefund({
  paymentId,
  amountMinor = undefined,
  currency = undefined,
  reason,
  idempotencyKey,
  adminActor
}, deps = {}) {
  if (!reason || String(reason).trim().length < 3) {
    const err = new Error('A meaningful refund reason (minimum 3 characters) is required');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_REFUND_REASON';
    throw err;
  }
  if (!idempotencyKey || String(idempotencyKey).trim() === '') {
    const err = new Error('Missing Idempotency-Key for refund request');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'MISSING_IDEMPOTENCY_KEY';
    throw err;
  }
  if (!adminActor?.adminId) {
    const err = new Error('Administrator identity is required to initiate a refund');
    // @ts-ignore
    err.status = 401;
    // @ts-ignore
    err.code = 'ADMIN_AUTH_REQUIRED';
    throw err;
  }

  const normalizedReason = String(reason).trim();
  const normalizedKey = String(idempotencyKey).trim();

  // Phase 1: Validate, reserve balance atomically, and persist durable refund row in PROCESSING
  const prep = await withTransaction('READ COMMITTED', async (client) => {
    const existingByKey = await client.query(
      `SELECT * FROM refunds WHERE idempotency_key = $1 FOR UPDATE`,
      [normalizedKey]
    );
    if (existingByKey.rows.length > 0) {
      const existing = existingByKey.rows[0];
      if (existing.payment_id !== paymentId || (amountMinor !== undefined && Number(existing.amount_minor) !== Number(amountMinor))) {
        const err = new Error('Idempotency-Key already used for a different refund amount or payment');
        // @ts-ignore
        err.status = 409;
        // @ts-ignore
        err.code = 'IDEMPOTENCY_KEY_CONFLICT';
        throw err;
      }
      const payRes = await client.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [existing.payment_id]);
      return { idempotentHit: true, refund: existing, payment: payRes.rows[0] };
    }

    const payRes = await client.query(
      `SELECT * FROM payment_transactions WHERE payment_id = $1 FOR UPDATE`,
      [paymentId]
    );
    if (payRes.rows.length === 0) {
      const err = new Error('Payment transaction not found');
      // @ts-ignore
      err.status = 404;
      // @ts-ignore
      err.code = 'PAYMENT_NOT_FOUND';
      throw err;
    }
    const payment = payRes.rows[0];

    if (payment.account_id) {
      await client.query(`SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE`, [payment.account_id]);
    }

    if (!REFUNDABLE_FINANCIAL_STATUSES.has(payment.financial_status)) {
      const err = new Error(`Payment in financial status ${payment.financial_status} is not eligible for refund`);
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'PAYMENT_NOT_REFUNDABLE';
      throw err;
    }

    if (currency && String(currency).trim().toUpperCase() !== String(payment.currency).toUpperCase()) {
      const err = new Error(`Refund currency ${currency} does not match payment currency ${payment.currency}`);
      // @ts-ignore
      err.status = 400;
      // @ts-ignore
      err.code = 'CURRENCY_MISMATCH';
      throw err;
    }

    // Reserve against both SUCCEEDED and active in-flight (REQUESTED/APPROVED/PROCESSING/PENDING) refunds.
    // FAILED and CANCELLED refunds do NOT consume refundable balance.
    const activeRes = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'SUCCEEDED' THEN COALESCE(confirmed_amount_minor, amount_minor) ELSE 0 END), 0) AS confirmed_minor,
         COALESCE(SUM(CASE WHEN status IN ('REQUESTED', 'APPROVED', 'PROCESSING', 'PENDING') THEN amount_minor ELSE 0 END), 0) AS in_flight_minor
       FROM refunds
       WHERE payment_id = $1`,
      [paymentId]
    );
    const paidMinor = Number(payment.paid_amount_minor);
    const confirmedMinor = Number(activeRes.rows[0].confirmed_minor);
    const inFlightMinor = Number(activeRes.rows[0].in_flight_minor);
    const remainingMinor = paidMinor - confirmedMinor - inFlightMinor;

    const targetMinor = amountMinor !== undefined && amountMinor !== null
      ? Number(amountMinor)
      : remainingMinor;

    if (!Number.isInteger(targetMinor) || targetMinor <= 0) {
      const err = new Error('Refund amount must be a positive integer in minor units');
      // @ts-ignore
      err.status = 400;
      // @ts-ignore
      err.code = 'INVALID_REFUND_AMOUNT';
      throw err;
    }

    if (targetMinor > remainingMinor) {
      const err = new Error(`Requested refund (${targetMinor}) exceeds remaining refundable balance (${Math.max(0, remainingMinor)})`);
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'REFUND_EXCEEDS_BALANCE';
      throw err;
    }

    const invRes = await client.query(`SELECT id FROM invoices WHERE payment_id = $1 LIMIT 1`, [paymentId]);
    const invoiceId = invRes.rows[0]?.id || null;

    const insRes = await client.query(
      `INSERT INTO refunds (
         payment_id, invoice_id, account_id, provider, idempotency_key,
         amount_minor, currency, status, reason,
         initiated_by_type, initiated_by_id, approved_by, approved_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'PROCESSING', $8, 'ADMIN', $9::varchar, $10::uuid, now())
       RETURNING *`,
      [
        payment.payment_id,
        invoiceId,
        payment.account_id || null,
        payment.provider,
        normalizedKey,
        targetMinor,
        payment.currency,
        normalizedReason,
        String(adminActor.adminId),
        adminActor.adminId
      ]
    );
    const refund = insRes.rows[0];

    await logEvent(client, {
      ...(payment.account_id ? { accountId: payment.account_id } : {}),
      eventType: 'ADMIN_ACTION',
      severity: 'HIGH',
      actorType: 'ADMIN',
      actorId: adminActor.adminId,
      oldState: payment.financial_status,
      newState: 'PROCESSING',
      result: 'SUCCESS',
      reason: `initiate_refund: ${normalizedReason}`,
      metadata: {
        refundId: refund.refund_id,
        paymentId: payment.payment_id,
        paymentReference: payment.provider_reference || payment.provider_tx_id,
        amountMinor: targetMinor,
        currency: payment.currency
      }
    });

    return { idempotentHit: false, refund, payment };
  });

  if (prep.idempotentHit) {
    // If still pending/processing and we have a provider_refund_id, try reconciling authoritatively
    if ((prep.refund.status === 'PENDING' || prep.refund.status === 'PROCESSING') && prep.refund.provider_refund_id) {
      return reconcileRefundStatus(prep.refund.refund_id, deps);
    }
    return {
      refund: prep.refund,
      payment: prep.payment,
      idempotentReplay: true,
      postCommitEvents: []
    };
  }

  // Phase 2: Call provider outside DB transaction
  const provider = deps.provider || getProvider();
  if (typeof provider?.createRefund !== 'function') {
    await withTransaction('READ COMMITTED', async (client) => {
      await client.query(
        `UPDATE refunds SET status = 'FAILED', last_error = 'PROVIDER_REFUND_UNSUPPORTED', updated_at = now() WHERE refund_id = $1`,
        [prep.refund.refund_id]
      );
    });
    const err = new Error(`Provider ${prep.payment.provider} does not support refund execution`);
    // @ts-ignore
    err.status = 501;
    // @ts-ignore
    err.code = 'UNSUPPORTED_PROVIDER_OPERATION';
    throw err;
  }

  let providerRes;
  try {
    providerRes = await provider.createRefund({
      providerTxId: prep.payment.provider_tx_id,
      providerReference: prep.payment.provider_reference,
      amountMinor: Number(prep.refund.amount_minor),
      currency: prep.refund.currency,
      customerNote: normalizedReason,
      merchantNote: `Admin ${adminActor.adminId}: ${normalizedReason}`,
      idempotencyKey: normalizedKey
    });
  } catch (provErr) {
    const safeMsg = sanitizeAdjustmentError(provErr);
    const isRetryableOrTimeout = Boolean(provErr?.isTimeout || provErr?.retryable || provErr?.code === 'PROVIDER_TIMEOUT');

    if (isRetryableOrTimeout) {
      // Preserve PROCESSING state so duplicate createRefund is NOT sent blindly; must reconcile/verify first.
      const pendingState = await withTransaction('READ COMMITTED', async (client) => {
        const upd = await client.query(
          `UPDATE refunds SET status = 'PENDING', last_error = $2, updated_at = now() WHERE refund_id = $1 RETURNING *`,
          [prep.refund.refund_id, safeMsg]
        );
        return upd.rows[0];
      });
      return {
        refund: pendingState,
        payment: prep.payment,
        ambiguousTimeout: true,
        reconcileRequired: true,
        error: safeMsg,
        postCommitEvents: []
      };
    }

    // Provider cleanly rejected the refund (e.g., 4xx business error): mark FAILED so balance is released
    const failedState = await withTransaction('READ COMMITTED', async (client) => {
      const upd = await client.query(
        `UPDATE refunds SET status = 'FAILED', last_error = $2, updated_at = now() WHERE refund_id = $1 RETURNING *`,
        [prep.refund.refund_id, safeMsg]
      );
      await logEvent(client, {
        ...(prep.payment.account_id ? { accountId: prep.payment.account_id } : {}),
        eventType: 'ADMIN_ACTION',
        severity: 'MEDIUM',
        actorType: 'PROVIDER',
        actorId: prep.payment.provider,
        oldState: 'PROCESSING',
        newState: 'FAILED',
        result: 'FAILURE',
        reason: safeMsg,
        metadata: { refundId: prep.refund.refund_id, paymentId: prep.payment.payment_id }
      });
      return upd.rows[0];
    });

    const err = new Error(safeMsg);
    // @ts-ignore
    err.status = provErr?.statusCode && provErr.statusCode >= 400 && provErr.statusCode < 500 ? 400 : 502;
    // @ts-ignore
    err.code = 'PROVIDER_REFUND_REJECTED';
    // @ts-ignore
    err.refund = failedState;
    throw err;
  }

  // Phase 3: Persist provider response inside DB transaction
  const outcome = await withTransaction('READ COMMITTED', async (client) => {
    const refRes = await client.query(`SELECT * FROM refunds WHERE refund_id = $1 FOR UPDATE`, [prep.refund.refund_id]);
    const lockedRefund = refRes.rows[0];

    if (lockedRefund.status === 'SUCCEEDED') {
      const payRes = await client.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [lockedRefund.payment_id]);
      return { refund: lockedRefund, payment: payRes.rows[0], postCommitEvents: [] };
    }

    if (providerRes.status === 'SUCCEEDED') {
      return applyConfirmedRefundTx(
        client,
        lockedRefund,
        providerRes,
        { actorType: 'ADMIN', actorId: adminActor.adminId }
      );
    }

    if (providerRes.status === 'FAILED') {
      const upd = await client.query(
        `UPDATE refunds
         SET status = 'FAILED',
             provider_refund_id = COALESCE($2, provider_refund_id),
             provider_payload = COALESCE($3::jsonb, provider_payload),
             last_error = $4,
             updated_at = now()
         WHERE refund_id = $1
         RETURNING *`,
        [
          lockedRefund.refund_id,
          providerRes.providerRefundId || null,
          providerRes.raw ? JSON.stringify(providerRes.raw) : null,
          `Provider status: ${providerRes.rawStatus || 'failed'}`
        ]
      );
      return { refund: upd.rows[0], payment: prep.payment, postCommitEvents: [] };
    }

    // Pending / Processing: record provider_refund_id and wait for independent verification or webhook
    const upd = await client.query(
      `UPDATE refunds
       SET status = 'PENDING',
           provider_refund_id = COALESCE($2, provider_refund_id),
           provider_payload = COALESCE($3::jsonb, provider_payload),
           updated_at = now()
       WHERE refund_id = $1
       RETURNING *`,
      [
        lockedRefund.refund_id,
        providerRes.providerRefundId || null,
        providerRes.raw ? JSON.stringify(providerRes.raw) : null
      ]
    );
    return { refund: upd.rows[0], payment: prep.payment, pendingConfirmation: true, postCommitEvents: [] };
  });

  if (outcome.postCommitEvents?.length > 0) {
    await emitPostCommitEntitlementEvents(outcome.postCommitEvents);
  }

  return outcome;
}

/**
 * Reconcile a pending/processing refund by calling the provider's authoritative verifyRefund endpoint.
 *
 * @param {string} refundId
 * @param {{ provider?: any }} [deps]
 */
export async function reconcileRefundStatus(refundId, deps = {}) {
  const pool = getPool();
  const res = await pool.query(`SELECT * FROM refunds WHERE refund_id = $1`, [refundId]);
  if (res.rows.length === 0) {
    const err = new Error('Refund not found');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'NOT_FOUND';
    throw err;
  }
  const refund = res.rows[0];
  if (refund.status === 'SUCCEEDED' || refund.status === 'CANCELLED') {
    const payRes = await pool.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [refund.payment_id]);
    return { refund, payment: payRes.rows[0], postCommitEvents: [] };
  }

  const provider = deps.provider || getProvider();
  if (!refund.provider_refund_id || typeof provider?.verifyRefund !== 'function') {
    const payRes = await pool.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [refund.payment_id]);
    return { refund, payment: payRes.rows[0], pendingConfirmation: true, postCommitEvents: [] };
  }

  const verified = await provider.verifyRefund(refund.provider_refund_id);
  const outcome = await withTransaction('READ COMMITTED', async (client) => {
    const lockRes = await client.query(`SELECT * FROM refunds WHERE refund_id = $1 FOR UPDATE`, [refundId]);
    const locked = lockRes.rows[0];
    if (locked.status === 'SUCCEEDED') {
      const payRes = await client.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [locked.payment_id]);
      return { refund: locked, payment: payRes.rows[0], postCommitEvents: [] };
    }
    if (verified.status === 'SUCCEEDED') {
      return applyConfirmedRefundTx(client, locked, verified, { actorType: 'PROVIDER', actorId: locked.provider });
    }
    if (verified.status === 'FAILED') {
      const upd = await client.query(
        `UPDATE refunds SET status = 'FAILED', last_error = $2, provider_payload = COALESCE($3::jsonb, provider_payload), updated_at = now()
         WHERE refund_id = $1 RETURNING *`,
        [refundId, `Provider verifyRefund status: ${verified.rawStatus || 'failed'}`, verified.raw ? JSON.stringify(verified.raw) : null]
      );
      const payRes = await client.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [locked.payment_id]);
      return { refund: upd.rows[0], payment: payRes.rows[0], postCommitEvents: [] };
    }
    const payRes = await pool.query(`SELECT * FROM payment_transactions WHERE payment_id = $1`, [locked.payment_id]);
    return { refund: locked, payment: payRes.rows[0], pendingConfirmation: true, postCommitEvents: [] };
  });

  if (outcome.postCommitEvents?.length > 0) {
    await emitPostCommitEntitlementEvents(outcome.postCommitEvents);
  }
  return outcome;
}

/**
 * Process an incoming provider refund webhook event (`refund.*`) after verifying against the provider API
 * when supported, ensuring out-of-order stale events never regress confirmed refunds.
 *
 * @param {'paystack' | 'flutterwave'} providerName
 * @param {string} eventType
 * @param {Record<string, any>} payload
 * @param {{ provider?: any }} [deps]
 */
export async function processRefundWebhookEvent(providerName, eventType, payload, deps = {}) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const providerRefundId = data.id !== undefined && data.id !== null ? String(data.id).trim() : null;
  const rawTx = data.transaction;
  const providerTxId = typeof rawTx === 'object' && rawTx?.id !== undefined
    ? String(rawTx.id).trim()
    : (data.tx_id !== undefined && data.tx_id !== null ? String(data.tx_id).trim() : (typeof rawTx === 'number' || (typeof rawTx === 'string' && /^\d+$/.test(rawTx)) ? String(rawTx) : null));
  const providerReference = String(data.transaction_reference || rawTx?.reference || data.tx_ref || data.flw_ref || '').trim() || null;

  const provider = deps.provider || getProvider();
  let authoritative = null;

  // Authoritative lookup via verifyRefund when provider exposes it
  if (providerRefundId && typeof provider?.verifyRefund === 'function') {
    try {
      authoritative = await provider.verifyRefund(providerRefundId);
    } catch (err) {
      if (err?.retryable) throw err;
    }
  }

  const resolvedRefundId = authoritative?.providerRefundId || providerRefundId;
  const resolvedTxId = authoritative?.providerTxId || providerTxId;
  const resolvedRef = authoritative?.providerReference || providerReference;
  const resolvedStatus = authoritative?.status || (
    eventType.includes('processed') || String(data.status || '').toLowerCase() === 'completed' || String(data.status || '').toLowerCase() === 'processed'
      ? 'SUCCEEDED'
      : (eventType.includes('fail') || String(data.status || '').toLowerCase() === 'failed' ? 'FAILED' : 'PENDING')
  );

  let amountMinor = authoritative?.amountMinor ?? null;
  if (amountMinor === null) {
    const rawAmt = data.amount_refunded ?? data.amount;
    if (rawAmt !== undefined && rawAmt !== null && Number.isFinite(Number(rawAmt))) {
      amountMinor = providerName === 'flutterwave' ? Math.round(Number(rawAmt) * 100) : Math.round(Number(rawAmt));
    }
  }
  const currency = String(authoritative?.currency || data.currency || 'NGN').trim().toUpperCase();

  const outcome = await withTransaction('READ COMMITTED', async (client) => {
    // 1. Find existing refund by (provider, provider_refund_id)
    let refundRow = null;
    if (resolvedRefundId) {
      const byProv = await client.query(
        `SELECT * FROM refunds WHERE provider = $1 AND provider_refund_id = $2 FOR UPDATE`,
        [providerName, resolvedRefundId]
      );
      refundRow = byProv.rows[0] || null;
    }

    // 2. Find original payment transaction
    let payment = null;
    if (refundRow) {
      const pRes = await client.query(`SELECT * FROM payment_transactions WHERE payment_id = $1 FOR UPDATE`, [refundRow.payment_id]);
      payment = pRes.rows[0] || null;
    } else {
      if (resolvedTxId) {
        const pRes = await client.query(`SELECT * FROM payment_transactions WHERE provider = $1 AND provider_tx_id = $2 FOR UPDATE`, [providerName, resolvedTxId]);
        payment = pRes.rows[0] || null;
      }
      if (!payment && resolvedRef) {
        const pRes = await client.query(`SELECT * FROM payment_transactions WHERE provider = $1 AND provider_reference = $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [providerName, resolvedRef]);
        payment = pRes.rows[0] || null;
      }
    }

    if (!payment) {
      // Unmatched provider refund webhook: preserve for investigation without discarding
      await upsertPaymentReviewCase(client, {
        paymentId: null,
        accountId: null,
        caseType: 'UNMATCHED_REFUND',
        actualAmountMinor: amountMinor,
        currency,
        details: {
          provider: providerName,
          providerRefundId: resolvedRefundId,
          providerTxId: resolvedTxId,
          providerReference: resolvedRef,
          status: resolvedStatus,
          eventType
        }
      });
      return { matched: false, postCommitEvents: [] };
    }

    // Also match a pre-created PENDING/PROCESSING admin refund waiting on this payment (if providerRefundId was not yet stamped due to timeout)
    if (!refundRow && amountMinor) {
      const waitingRes = await client.query(
        `SELECT * FROM refunds
         WHERE payment_id = $1 AND amount_minor = $2 AND status IN ('PENDING', 'PROCESSING') AND provider_refund_id IS NULL
         ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [payment.payment_id, amountMinor]
      );
      refundRow = waitingRes.rows[0] || null;
    }

    if (!refundRow) {
      // External dashboard-initiated refund arriving via webhook before local admin initiation
      const refundAmt = amountMinor && amountMinor > 0 ? amountMinor : Number(payment.paid_amount_minor);
      const invRes = await client.query(`SELECT id FROM invoices WHERE payment_id = $1 LIMIT 1`, [payment.payment_id]);
      const idemp = `wh-refund-${providerName}-${resolvedRefundId || `${payment.payment_id}-${refundAmt}`}`;
      const ins = await client.query(
        `INSERT INTO refunds (
           payment_id, invoice_id, account_id, provider, provider_refund_id, idempotency_key,
           amount_minor, currency, status, reason, initiated_by_type, initiated_by_id, provider_payload
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9, 'PROVIDER', $4, $10)
         ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now()
         RETURNING *`,
        [
          payment.payment_id,
          invRes.rows[0]?.id || null,
          payment.account_id || null,
          providerName,
          resolvedRefundId,
          idemp,
          refundAmt,
          currency,
          `Provider webhook: ${eventType}`,
          JSON.stringify(authoritative?.raw || data)
        ]
      );
      refundRow = ins.rows[0];
    }

    // Guard against stale regression of already SUCCEEDED refund
    if (refundRow.status === 'SUCCEEDED') {
      return { matched: true, refund: refundRow, payment, staleIgnored: true, postCommitEvents: [] };
    }

    if (resolvedStatus === 'SUCCEEDED') {
      return {
        matched: true,
        ...(await applyConfirmedRefundTx(
          client,
          refundRow,
          {
            providerRefundId: resolvedRefundId,
            amountMinor,
            currency,
            raw: authoritative?.raw || data
          },
          { actorType: 'PROVIDER', actorId: providerName }
        ))
      };
    }

    if (resolvedStatus === 'FAILED') {
      const upd = await client.query(
        `UPDATE refunds
         SET status = 'FAILED',
             provider_refund_id = COALESCE($2, provider_refund_id),
             last_error = $3,
             provider_payload = COALESCE($4::jsonb, provider_payload),
             updated_at = now()
         WHERE refund_id = $1 AND status != 'SUCCEEDED'
         RETURNING *`,
        [refundRow.refund_id, resolvedRefundId, `Provider webhook failure: ${eventType}`, JSON.stringify(authoritative?.raw || data)]
      );
      return { matched: true, refund: upd.rows[0] || refundRow, payment, postCommitEvents: [] };
    }

    // Pending / processing update
    const upd = await client.query(
      `UPDATE refunds
       SET status = CASE WHEN status = 'SUCCEEDED' THEN 'SUCCEEDED' ELSE 'PENDING' END,
           provider_refund_id = COALESCE($2, provider_refund_id),
           provider_payload = COALESCE($3::jsonb, provider_payload),
           updated_at = now()
       WHERE refund_id = $1
       RETURNING *`,
      [refundRow.refund_id, resolvedRefundId, JSON.stringify(authoritative?.raw || data)]
    );
    return { matched: true, refund: upd.rows[0], payment, postCommitEvents: [] };
  });

  if (outcome.postCommitEvents?.length > 0) {
    await emitPostCommitEntitlementEvents(outcome.postCommitEvents);
  }
  return outcome;
}

/**
 * Process a provider dispute / chargeback event cleanly, preserving unmatched disputes,
 * guarding against out-of-order regression, never labelling disputed invoices 'Refunded',
 * and applying the explicit LOST entitlement policy.
 *
 * @param {'paystack' | 'flutterwave'} providerName
 * @param {string} eventType
 * @param {Record<string, any>} payload
 * @param {{ provider?: any, skipProviderLookup?: boolean }} [deps]
 */
export async function processDisputeWebhookEvent(providerName, eventType, payload, deps = {}) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const providerDisputeId = data.id !== undefined && data.id !== null ? String(data.id).trim() : null;
  if (!providerDisputeId) {
    throw new Error('Dispute webhook missing provider dispute ID');
  }

  const provider = deps.provider || getProvider();
  let authoritative = null;
  if (!deps.skipProviderLookup && typeof provider?.verifyDispute === 'function') {
    try {
      authoritative = await provider.verifyDispute(providerDisputeId);
    } catch (err) {
      if (err?.retryable) throw err;
    }
  }

  const txObj = data.transaction && typeof data.transaction === 'object' ? data.transaction : {};
  const providerTxId = authoritative?.providerTxId || (txObj.id !== undefined && txObj.id !== null ? String(txObj.id).trim() : (data.tx_id !== undefined && data.tx_id !== null ? String(data.tx_id).trim() : null));
  const providerReference = authoritative?.providerReference || String(data.transaction_reference || txObj.reference || data.tx_ref || data.flw_ref || '').trim() || null;

  let nextStatus = authoritative?.status || null;
  const resolution = String(authoritative?.resolution || data.resolution || '').trim().toLowerCase() || null;
  if (!nextStatus) {
    const rawSt = String(data.status || '').trim().toLowerCase();
    if (resolution === 'declined' || resolution === 'won' || eventType.includes('won')) {
      nextStatus = 'WON';
    } else if (resolution === 'merchant-accepted' || resolution === 'lost' || eventType.includes('lost')) {
      nextStatus = 'LOST';
    } else if (rawSt === 'resolved' || eventType.includes('resolve') || eventType.includes('closed')) {
      nextStatus = 'CLOSED';
    } else if (rawSt === 'awaiting-bank-feedback' || rawSt === 'evidence_submitted') {
      nextStatus = 'EVIDENCE_SUBMITTED';
    } else {
      nextStatus = 'OPEN';
    }
  }

  let amountMinor = authoritative?.amountMinor ?? null;
  if (amountMinor === null) {
    const rawAmt = data.refund_amount ?? data.amount ?? txObj.amount;
    if (rawAmt !== undefined && rawAmt !== null && Number.isFinite(Number(rawAmt))) {
      amountMinor = providerName === 'flutterwave' ? Math.round(Number(rawAmt) * 100) : Math.round(Number(rawAmt));
    }
  }
  const currency = String(authoritative?.currency || data.currency || txObj.currency || 'NGN').trim().toUpperCase();
  const category = authoritative?.category || data.category || data.reason || null;
  const reason = data.reason || category || resolution || `Dispute event ${eventType}`;
  const dueAt = authoritative?.dueAt || data.dueAt || data.due_date || null;
  const resolvedAt = authoritative?.resolvedAt || data.resolvedAt || ((nextStatus === 'WON' || nextStatus === 'LOST' || nextStatus === 'CLOSED') ? new Date().toISOString() : null);

  const outcome = await withTransaction('READ COMMITTED', async (client) => {
    let payment = null;
    if (providerTxId) {
      const pRes = await client.query(`SELECT * FROM payment_transactions WHERE provider = $1 AND provider_tx_id = $2 FOR UPDATE`, [providerName, providerTxId]);
      payment = pRes.rows[0] || null;
    }
    if (!payment && providerReference) {
      const pRes = await client.query(`SELECT * FROM payment_transactions WHERE provider = $1 AND provider_reference = $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [providerName, providerReference]);
      payment = pRes.rows[0] || null;
    }

    if (payment?.account_id) {
      await client.query(`SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE`, [payment.account_id]);
    }

    const existingRes = await client.query(
      `SELECT * FROM payment_disputes WHERE provider = $1 AND provider_dispute_id = $2 FOR UPDATE`,
      [providerName, providerDisputeId]
    );
    const existing = existingRes.rows[0] || null;

    // Monotonic out-of-order guard: never regress WON/LOST/CLOSED to OPEN or overwrite terminal resolution
    const oldRank = existing ? (DISPUTE_STATUS_RANK[existing.status] || 0) : 0;
    const newRank = DISPUTE_STATUS_RANK[nextStatus] || 1;
    const isTerminalExisting = existing && (existing.status === 'WON' || existing.status === 'LOST');
    const isStaleEvent = Boolean(existing && (newRank < oldRank || (isTerminalExisting && nextStatus !== existing.status)));

    const effectiveStatus = isStaleEvent ? existing.status : nextStatus;
    const disputeAmtMinor = amountMinor && amountMinor > 0 ? amountMinor : (existing ? Number(existing.amount_minor) : (payment ? Number(payment.paid_amount_minor) : 1));

    const dispUpsert = await client.query(
      `INSERT INTO payment_disputes (
         payment_id, account_id, provider, provider_dispute_id, amount_minor, currency,
         status, reason, category, resolution, due_at, resolved_at, last_event_at, provider_payload
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13)
       ON CONFLICT (provider, provider_dispute_id) DO UPDATE SET
         payment_id = COALESCE(payment_disputes.payment_id, EXCLUDED.payment_id),
         account_id = COALESCE(payment_disputes.account_id, EXCLUDED.account_id),
         status = CASE
           WHEN payment_disputes.status IN ('WON', 'LOST') THEN payment_disputes.status
           WHEN $14::boolean THEN payment_disputes.status
           ELSE EXCLUDED.status
         END,
         resolution = COALESCE(payment_disputes.resolution, EXCLUDED.resolution),
         category = COALESCE(payment_disputes.category, EXCLUDED.category),
         reason = COALESCE(payment_disputes.reason, EXCLUDED.reason),
         due_at = COALESCE(EXCLUDED.due_at, payment_disputes.due_at),
         resolved_at = COALESCE(payment_disputes.resolved_at, EXCLUDED.resolved_at),
         last_event_at = now(),
         provider_payload = CASE
           WHEN $14::boolean THEN payment_disputes.provider_payload
           ELSE EXCLUDED.provider_payload
         END,
         updated_at = now()
       RETURNING *`,
      [
        payment?.payment_id || null,
        payment?.account_id || null,
        providerName,
        providerDisputeId,
        disputeAmtMinor,
        currency,
        effectiveStatus,
        reason,
        category,
        resolution,
        dueAt,
        resolvedAt,
        JSON.stringify(authoritative?.raw || data),
        isStaleEvent
      ]
    );
    const dispute = dispUpsert.rows[0];

    if (isStaleEvent) {
      return { dispute, payment, staleIgnored: true, postCommitEvents: [] };
    }

    if (!payment) {
      await upsertPaymentReviewCase(client, {
        paymentId: null,
        accountId: null,
        caseType: 'UNMATCHED_DISPUTE',
        actualAmountMinor: disputeAmtMinor,
        currency,
        details: {
          disputeId: dispute.dispute_id,
          provider: providerName,
          providerDisputeId,
          providerTxId,
          providerReference,
          status: effectiveStatus
        }
      });
      return { dispute, payment: null, matched: false, postCommitEvents: [] };
    }

    // Update payment_transactions & invoice dispute_status cleanly without labelling invoice Refunded
    const oldFin = payment.financial_status;
    let newFin = oldFin;
    if (effectiveStatus === 'WON') {
      newFin = 'DISPUTE_WON';
    } else if (effectiveStatus === 'LOST') {
      newFin = 'DISPUTE_LOST';
    } else if (!['REFUNDED', 'PARTIALLY_REFUNDED', 'REVERSED'].includes(oldFin)) {
      newFin = 'DISPUTED';
    }

    await client.query(
      `UPDATE payment_transactions SET financial_status = $2, updated_at = now() WHERE payment_id = $1`,
      [payment.payment_id, newFin]
    );

    await client.query(
      `UPDATE invoices SET dispute_status = $2 WHERE payment_id = $1`,
      [payment.payment_id, effectiveStatus]
    );

    let postCommitEvents = [];
    // Explicit entitlement policy:
    // - OPEN / EVIDENCE_SUBMITTED / CLOSED: reviewable risk state ONLY (do NOT revoke active subscription)
    // - WON: do NOT create duplicate entitlement or second payment
    // - LOST: apply explicit entitlement adjustment policy (expire only if funded current active period)
    if (effectiveStatus === 'LOST' && !dispute.entitlement_adjusted) {
      const adj = await applyEntitlementAdjustmentPolicyTx(client, { payment, reasonCode: 'DISPUTE_LOST' });
      await client.query(
        `UPDATE payment_disputes SET entitlement_adjusted = $2, entitlement_adjustment_action = $3, updated_at = now() WHERE dispute_id = $1`,
        [dispute.dispute_id, adj.adjusted, adj.action]
      );
      postCommitEvents = adj.postCommitEvents;
    }

    await logEvent(client, {
      ...(payment.account_id ? { accountId: payment.account_id } : {}),
      eventType: effectiveStatus === 'WON' || effectiveStatus === 'LOST' || effectiveStatus === 'CLOSED' ? 'DISPUTE_RESOLVED' : 'PAYMENT_DISPUTED',
      severity: effectiveStatus === 'LOST' ? 'CRITICAL' : 'HIGH',
      actorType: 'PROVIDER',
      actorId: providerName,
      oldState: existing?.status || 'NONE',
      newState: effectiveStatus,
      result: 'SUCCESS',
      reason,
      metadata: {
        disputeId: dispute.dispute_id,
        providerDisputeId,
        paymentId: payment.payment_id,
        paymentReference: payment.provider_reference || payment.provider_tx_id,
        amountMinor: disputeAmtMinor,
        currency,
        resolution
      }
    });

    return { dispute, payment, matched: true, postCommitEvents };
  });

  if (outcome.postCommitEvents?.length > 0) {
    await emitPostCommitEntitlementEvents(outcome.postCommitEvents);
  }
  return outcome;
}

/**
 * Process a payment reversal notification (`*.reversed`), distinguishing REVERSED from FAILED
 * and applying the explicit entitlement adjustment policy without creating automatic refunds.
 *
 * @param {'paystack' | 'flutterwave'} providerName
 * @param {string} eventType
 * @param {Record<string, any>} payload
 */
export async function processReversalWebhookEvent(providerName, eventType, payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const providerTxId = data.id !== undefined && data.id !== null ? String(data.id).trim() : (data.tx_id ? String(data.tx_id).trim() : null);
  const providerReference = String(data.reference || data.tx_ref || data.flw_ref || '').trim() || null;

  const outcome = await withTransaction('READ COMMITTED', async (client) => {
    let payment = null;
    if (providerTxId) {
      const pRes = await client.query(`SELECT * FROM payment_transactions WHERE provider = $1 AND provider_tx_id = $2 FOR UPDATE`, [providerName, providerTxId]);
      payment = pRes.rows[0] || null;
    }
    if (!payment && providerReference) {
      const pRes = await client.query(`SELECT * FROM payment_transactions WHERE provider = $1 AND provider_reference = $2 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [providerName, providerReference]);
      payment = pRes.rows[0] || null;
    }

    if (!payment) {
      await upsertPaymentReviewCase(client, {
        paymentId: null,
        accountId: null,
        caseType: 'REVERSAL_REVIEW',
        currency: String(data.currency || 'NGN').trim().toUpperCase(),
        details: { provider: providerName, providerTxId, providerReference, eventType }
      });
      return { matched: false, postCommitEvents: [] };
    }

    if (payment.account_id) {
      await client.query(`SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE`, [payment.account_id]);
    }

    const oldFin = payment.financial_status;
    if (oldFin === 'REVERSED') {
      return { matched: true, payment, staleIgnored: true, postCommitEvents: [] };
    }

    const updPay = await client.query(
      `UPDATE payment_transactions SET financial_status = 'REVERSED', updated_at = now() WHERE payment_id = $1 RETURNING *`,
      [payment.payment_id]
    );

    await client.query(
      `UPDATE invoices SET status = 'Void' WHERE payment_id = $1 AND status = 'Paid'`,
      [payment.payment_id]
    );

    const adj = await applyEntitlementAdjustmentPolicyTx(client, { payment, reasonCode: 'REVERSAL' });

    await logEvent(client, {
      ...(payment.account_id ? { accountId: payment.account_id } : {}),
      eventType: 'PAYMENT_REVERSED',
      severity: 'CRITICAL',
      actorType: 'PROVIDER',
      actorId: providerName,
      oldState: oldFin,
      newState: 'REVERSED',
      result: 'SUCCESS',
      reason: `Payment reversal (${eventType})`,
      metadata: {
        paymentId: payment.payment_id,
        paymentReference: payment.provider_reference || payment.provider_tx_id,
        entitlementAction: adj.action
      }
    });

    return { matched: true, payment: updPay.rows[0], entitlementAction: adj.action, postCommitEvents: adj.postCommitEvents };
  });

  if (outcome.postCommitEvents?.length > 0) {
    await emitPostCommitEntitlementEvents(outcome.postCommitEvents);
  }
  return outcome;
}

/**
 * Admin: submit evidence or record manual dashboard evidence / resolution workflow for a dispute.
 * Does not pretend Flutterwave supports automated evidence upload when the adapter reports unsupported.
 *
 * @param {string} disputeId
 * @param {Record<string, any>} evidenceInput
 * @param {{ adminId: string }} adminActor
 * @param {{ provider?: any }} [deps]
 */
export async function adminSubmitDisputeEvidence(disputeId, evidenceInput, adminActor, deps = {}) {
  const pool = getPool();
  const dispRes = await pool.query(`SELECT * FROM payment_disputes WHERE dispute_id = $1`, [disputeId]);
  if (dispRes.rows.length === 0) {
    const err = new Error('Dispute not found');
    // @ts-ignore
    err.status = 404;
    // @ts-ignore
    err.code = 'DISPUTE_NOT_FOUND';
    throw err;
  }
  const dispute = dispRes.rows[0];
  if (dispute.status === 'WON' || dispute.status === 'LOST' || dispute.status === 'CLOSED') {
    const err = new Error(`Cannot submit evidence for dispute in status ${dispute.status}`);
    // @ts-ignore
    err.status = 409;
    // @ts-ignore
    err.code = 'DISPUTE_ALREADY_RESOLVED';
    throw err;
  }

  const provider = deps.provider || getProvider();
  let adapterRes = { supported: false, mode: 'MANUAL_DASHBOARD_REQUIRED' };
  if (typeof provider?.submitDisputeEvidence === 'function') {
    adapterRes = await provider.submitDisputeEvidence(dispute.provider_dispute_id, evidenceInput);
  }

  const newStatus = adapterRes?.supported ? 'EVIDENCE_SUBMITTED' : dispute.status;
  const evidenceStatus = adapterRes?.supported ? 'SUBMITTED' : 'MANUAL_DASHBOARD_REQUIRED';

  return withTransaction('READ COMMITTED', async (client) => {
    const upd = await client.query(
      `UPDATE payment_disputes
       SET status = $2,
           evidence_status = $3,
           evidence_details = evidence_details || $4::jsonb,
           updated_at = now()
       WHERE dispute_id = $1
       RETURNING *`,
      [
        disputeId,
        newStatus,
        evidenceStatus,
        JSON.stringify({
          submittedBy: adminActor.adminId,
          submittedAt: new Date().toISOString(),
          mode: evidenceStatus,
          note: evidenceInput?.serviceDetails || evidenceInput?.note || null
        })
      ]
    );

    if (dispute.payment_id) {
      await client.query(`UPDATE invoices SET dispute_status = $2 WHERE payment_id = $1`, [dispute.payment_id, newStatus]);
    }

    await logEvent(client, {
      ...(dispute.account_id ? { accountId: dispute.account_id } : {}),
      eventType: 'DISPUTE_UPDATED',
      severity: 'MEDIUM',
      actorType: 'ADMIN',
      actorId: adminActor.adminId,
      oldState: dispute.status,
      newState: newStatus,
      result: 'SUCCESS',
      reason: `dispute_evidence_${evidenceStatus.toLowerCase()}`,
      metadata: {
        disputeId: dispute.dispute_id,
        providerDisputeId: dispute.provider_dispute_id,
        evidenceStatus
      }
    });

    return { dispute: upd.rows[0], providerSupported: Boolean(adapterRes?.supported), evidenceStatus };
  });
}

/**
 * List refunds / disputes for authorized admin inspection (never exposes raw secrets).
 */
export async function listAdminRefunds({ limit = 50, offset = 0 } = {}) {
  const pool = getPool();
  const res = await pool.query(
    `SELECT r.refund_id, r.payment_id, r.invoice_id, r.account_id, r.provider, r.provider_refund_id,
            r.amount_minor, r.confirmed_amount_minor, r.currency, r.status, r.reason, r.last_error,
            r.initiated_by_type, r.initiated_by_id, r.entitlement_adjusted, r.entitlement_adjustment_action,
            r.created_at, r.completed_at
     FROM refunds r
     ORDER BY r.created_at DESC
     LIMIT $1 OFFSET $2`,
    [Math.min(200, Math.max(1, Number(limit) || 50)), Math.max(0, Number(offset) || 0)]
  );
  return res.rows;
}

export async function listAdminDisputes({ limit = 50, offset = 0 } = {}) {
  const pool = getPool();
  const res = await pool.query(
    `SELECT d.dispute_id, d.payment_id, d.account_id, d.provider, d.provider_dispute_id,
            d.amount_minor, d.currency, d.status, d.reason, d.category, d.resolution,
            d.evidence_status, d.due_at, d.resolved_at, d.entitlement_adjusted,
            d.entitlement_adjustment_action, d.created_at
     FROM payment_disputes d
     ORDER BY d.created_at DESC
     LIMIT $1 OFFSET $2`,
    [Math.min(200, Math.max(1, Number(limit) || 50)), Math.max(0, Number(offset) || 0)]
  );
  return res.rows;
}
