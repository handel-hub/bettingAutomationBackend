// @ts-check

/**
 * Pure PostgreSQL persistence helpers for durable payment transactions,
 * checkout commercial snapshots, and manual review cases.
 */

/**
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {string} reference
 */
export async function findCheckoutSessionByReference(runner, reference) {
  if (!reference) return null;
  const refStr = String(reference).trim();
  const res = await runner.query(
    `SELECT *
     FROM checkout_sessions
     WHERE reference = $1 OR provider_reference = $1
     ORDER BY created_at DESC
     LIMIT 1`,
    [refStr]
  );
  return res.rows[0] || null;
}

/**
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {string} accountId
 * @param {string} idempotencyKey
 */
export async function findCheckoutSessionByIdempotency(runner, accountId, idempotencyKey) {
  const res = await runner.query(
    `SELECT *
     FROM checkout_sessions
     WHERE account_id = $1 AND idempotency_key = $2
     LIMIT 1`,
    [accountId, String(idempotencyKey)]
  );
  return res.rows[0] || null;
}

/**
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {string} sessionId
 * @param {Record<string, any>} updates
 */
export async function updateCheckoutSessionState(runner, sessionId, updates) {
  const fields = [];
  const values = [];
  let idx = 1;

  const allowed = [
    'status',
    'provider_reference',
    'provider_access_code',
    'receipt_id',
    'failure_code',
    'failure_message',
    'last_error_code',
    'last_error_message',
    'charged'
  ];

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(updates, key) && updates[key] !== undefined) {
      fields.push(`${key} = $${idx++}`);
      values.push(updates[key]);
    }
  }

  if (fields.length === 0) return null;
  fields.push('updated_at = now()');
  values.push(sessionId);

  const res = await runner.query(
    `UPDATE checkout_sessions
     SET ${fields.join(', ')}
     WHERE session_id = $${idx}
       AND (status NOT IN ('SUCCEEDED', 'EXPIRED', 'CANCELLED') OR $${idx} IS NULL)
     RETURNING *`,
    values
  );
  return res.rows[0] || null;
}

/**
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {string} provider
 * @param {string} providerTxId
 */
export async function findPaymentTransactionByProviderTx(runner, provider, providerTxId) {
  const res = await runner.query(
    `SELECT * FROM payment_transactions WHERE provider = $1 AND provider_tx_id = $2 LIMIT 1`,
    [provider, String(providerTxId)]
  );
  return res.rows[0] || null;
}

/**
 * Check if a different provider transaction has already redeemed this checkout session.
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {string} checkoutSessionId
 * @param {string} [excludePaymentId]
 */
export async function findRedeemedPaymentForCheckout(runner, checkoutSessionId, excludePaymentId) {
  const res = await runner.query(
    `SELECT payment_id, provider, provider_tx_id, paid_amount_minor, redeemed_at
     FROM payment_transactions
     WHERE checkout_session_id = $1
       AND redemption_status = 'REDEEMED'
       AND ($2::uuid IS NULL OR payment_id != $2::uuid)
     LIMIT 1`,
    [checkoutSessionId, excludePaymentId || null]
  );
  return res.rows[0] || null;
}

/**
 * Error thrown when a provider transaction ID collides with an existing ledger record
 * bound to a different account, checkout session, or provider reference.
 */
export class PaymentTransactionCollisionError extends Error {
  /**
   * @param {string} message
   * @param {Record<string, any>} [collision]
   */
  constructor(message, collision = {}) {
    super(message);
    this.name = 'PaymentTransactionCollisionError';
    // @ts-ignore
    this.status = 409;
    // @ts-ignore
    this.code = 'PROVIDER_TX_COLLISION';
    this.collision = collision;
  }
}

/**
 * Evaluate whether an existing payment_transactions row conflicts with an incoming upsert.
 * @param {Record<string, any>} existing
 * @param {Record<string, any>} incoming
 * @returns {string[]}
 */
export function detectPaymentCollisionReasons(existing, incoming) {
  const reasons = [];
  const incomingAccountId = incoming.accountId || null;
  const incomingCheckoutSessionId = incoming.checkoutSessionId || null;
  const incomingProviderRef = incoming.providerReference ? String(incoming.providerReference).trim() : null;

  if (existing.account_id && incomingAccountId && existing.account_id !== incomingAccountId) {
    reasons.push('ACCOUNT_MISMATCH');
  }
  if (
    existing.checkout_session_id &&
    incomingCheckoutSessionId &&
    existing.checkout_session_id !== incomingCheckoutSessionId
  ) {
    reasons.push('CHECKOUT_SESSION_MISMATCH');
  }
  if (
    existing.provider_reference &&
    incomingProviderRef &&
    existing.provider_reference !== incomingProviderRef
  ) {
    reasons.push('PROVIDER_REFERENCE_MISMATCH');
  }
  return reasons;
}

/**
 * Upsert a verified or observed payment transaction keyed by (provider, provider_tx_id).
 * Never regresses terminal redemption/financial states on repeated calls, and NEVER
 * overwrites or returns an existing record belonging to a different account, checkout
 * session, or incompatible provider reference.
 *
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {Object} tx
 */
export async function upsertPaymentTransaction(runner, tx) {
  const runAtomic = async (client) => {
    const provider = String(tx.provider || '').trim().toLowerCase();
    const providerTxId = tx.providerTxId !== undefined && tx.providerTxId !== null && String(tx.providerTxId).trim() !== ''
      ? String(tx.providerTxId).trim()
      : null;
    const providerReference = tx.providerReference ? String(tx.providerReference).trim() : null;
    const checkoutSessionId = tx.checkoutSessionId || null;
    const accountId = tx.accountId || null;
    const verifiedAt = tx.verifiedAt || new Date().toISOString();
    const payloadJson = JSON.stringify(tx.providerPayload || {});
    const verifyMetaJson = JSON.stringify(tx.verificationMetadata || {});
    const methodSummaryJson = tx.paymentMethodSummary ? JSON.stringify(tx.paymentMethodSummary) : null;

    const insertRow = async () => {
      const sql = providerTxId
        ? `INSERT INTO payment_transactions (
             provider, provider_tx_id, provider_reference, checkout_session_id,
             account_id, subscription_id, plan_id, billing_interval,
             expected_amount_minor, paid_amount_minor, provider_fee_minor, currency,
             financial_status, verification_status, redemption_status,
             redemption_failure_reason, payment_channel, payment_method_summary,
             customer_email, paid_at, verified_at, provider_payload, verification_metadata
           )
           VALUES (
             $1, $2, $3, $4,
             $5, $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15,
             $16, $17, $18,
             $19, $20, $21, $22, $23
           )
           ON CONFLICT (provider, provider_tx_id) DO NOTHING
           RETURNING *`
        : `INSERT INTO payment_transactions (
             provider, provider_tx_id, provider_reference, checkout_session_id,
             account_id, subscription_id, plan_id, billing_interval,
             expected_amount_minor, paid_amount_minor, provider_fee_minor, currency,
             financial_status, verification_status, redemption_status,
             redemption_failure_reason, payment_channel, payment_method_summary,
             customer_email, paid_at, verified_at, provider_payload, verification_metadata
           )
           VALUES (
             $1, $2, $3, $4,
             $5, $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15,
             $16, $17, $18,
             $19, $20, $21, $22, $23
           )
           RETURNING *`;

      return client.query(sql, [
        provider,
        providerTxId,
        providerReference,
        checkoutSessionId,
        accountId,
        tx.subscriptionId || null,
        tx.planId || null,
        tx.billingInterval || null,
        tx.expectedAmountMinor ?? null,
        tx.paidAmountMinor,
        tx.providerFeeMinor ?? 0,
        tx.currency,
        tx.financialStatus,
        tx.verificationStatus,
        tx.redemptionStatus,
        tx.redemptionFailureReason || null,
        tx.paymentChannel || null,
        methodSummaryJson,
        tx.customerEmail || null,
        tx.paidAt || null,
        verifiedAt,
        payloadJson,
        verifyMetaJson
      ]);
    };

    if (!providerTxId) {
      const ins = await insertRow();
      return ins.rows[0];
    }

    let lockRes = await client.query(
      `SELECT * FROM payment_transactions WHERE provider = $1 AND provider_tx_id = $2 FOR UPDATE`,
      [provider, providerTxId]
    );

    if (lockRes.rows.length === 0) {
      const ins = await insertRow();
      if (ins.rows.length > 0) {
        return ins.rows[0];
      }
      // Concurrent writer inserted between SELECT and INSERT: lock the committed row
      lockRes = await client.query(
        `SELECT * FROM payment_transactions WHERE provider = $1 AND provider_tx_id = $2 FOR UPDATE`,
        [provider, providerTxId]
      );
    }

    const existing = lockRes.rows[0];
    if (!existing) {
      throw new Error(`Failed to lock or insert payment transaction (${provider}:${providerTxId})`);
    }

    const collisionReasons = detectPaymentCollisionReasons(existing, {
      accountId,
      checkoutSessionId,
      providerReference
    });
    if (collisionReasons.length > 0) {
      throw new PaymentTransactionCollisionError(
        `Provider transaction ID (${provider}:${providerTxId}) collides with an existing transaction (${collisionReasons.join(', ')})`,
        {
          provider,
          providerTxId,
          existingPaymentId: existing.payment_id,
          existingAccountId: existing.account_id,
          existingCheckoutSessionId: existing.checkout_session_id,
          existingProviderReference: existing.provider_reference,
          incomingAccountId: accountId,
          incomingCheckoutSessionId: checkoutSessionId,
          incomingProviderReference: providerReference,
          conflictReasons: collisionReasons
        }
      );
    }

    const upd = await client.query(
      `UPDATE payment_transactions
       SET provider_reference = COALESCE(payment_transactions.provider_reference, $2),
           checkout_session_id = COALESCE(payment_transactions.checkout_session_id, $3),
           account_id = COALESCE(payment_transactions.account_id, $4),
           subscription_id = COALESCE(payment_transactions.subscription_id, $5),
           plan_id = COALESCE(payment_transactions.plan_id, $6),
           billing_interval = COALESCE(payment_transactions.billing_interval, $7),
           expected_amount_minor = COALESCE(payment_transactions.expected_amount_minor, $8),
           paid_amount_minor = CASE
             WHEN payment_transactions.redemption_status = 'REDEEMED' THEN payment_transactions.paid_amount_minor
             ELSE $9
           END,
           provider_fee_minor = COALESCE($10, payment_transactions.provider_fee_minor),
           financial_status = CASE
             WHEN payment_transactions.financial_status IN ('REFUNDED', 'PARTIALLY_REFUNDED', 'REVERSED', 'DISPUTED', 'DISPUTE_LOST')
               THEN payment_transactions.financial_status
             ELSE $11
           END,
           verification_status = CASE
             WHEN payment_transactions.redemption_status = 'REDEEMED' OR payment_transactions.verification_status = 'REQUIRES_REVIEW'
               THEN payment_transactions.verification_status
             ELSE $12
           END,
           redemption_status = CASE
             WHEN payment_transactions.redemption_status IN ('REDEEMED', 'REQUIRES_REVIEW', 'MANUAL_REVIEW', 'UNREDEEMABLE_REVOKED')
               THEN payment_transactions.redemption_status
             ELSE $13
           END,
           redemption_failure_reason = COALESCE(payment_transactions.redemption_failure_reason, $14),
           payment_channel = COALESCE(payment_transactions.payment_channel, $15),
           payment_method_summary = COALESCE(payment_transactions.payment_method_summary, $16),
           customer_email = COALESCE(payment_transactions.customer_email, $17),
           paid_at = COALESCE(payment_transactions.paid_at, $18),
           verified_at = COALESCE($19, payment_transactions.verified_at),
           provider_payload = $20,
           verification_metadata = $21,
           updated_at = now()
       WHERE payment_id = $1
         AND (account_id IS NULL OR $4::uuid IS NULL OR account_id = $4::uuid)
         AND (checkout_session_id IS NULL OR $3::uuid IS NULL OR checkout_session_id = $3::uuid)
         AND (provider_reference IS NULL OR $2::text IS NULL OR provider_reference = $2::text)
       RETURNING *`,
      [
        existing.payment_id,
        providerReference,
        checkoutSessionId,
        accountId,
        tx.subscriptionId || null,
        tx.planId || null,
        tx.billingInterval || null,
        tx.expectedAmountMinor ?? null,
        tx.paidAmountMinor,
        tx.providerFeeMinor ?? 0,
        tx.financialStatus,
        tx.verificationStatus,
        tx.redemptionStatus,
        tx.redemptionFailureReason || null,
        tx.paymentChannel || null,
        methodSummaryJson,
        tx.customerEmail || null,
        tx.paidAt || null,
        verifiedAt,
        payloadJson,
        verifyMetaJson
      ]
    );

    if (upd.rows.length === 0) {
      throw new PaymentTransactionCollisionError(
        `Provider transaction ownership changed concurrently for (${provider}:${providerTxId})`,
        {
          provider,
          providerTxId,
          existingPaymentId: existing.payment_id,
          existingAccountId: existing.account_id,
          existingCheckoutSessionId: existing.checkout_session_id,
          existingProviderReference: existing.provider_reference,
          incomingAccountId: accountId,
          incomingCheckoutSessionId: checkoutSessionId,
          incomingProviderReference: providerReference,
          conflictReasons: ['CONCURRENT_OWNERSHIP_CONFLICT']
        }
      );
    }

    return upd.rows[0];
  };

  // @ts-ignore
  if (typeof runner?.connect === 'function' && typeof runner?.release !== 'function') {
    // @ts-ignore
    const client = await runner.connect();
    try {
      await client.query('BEGIN');
      const row = await runAtomic(client);
      await client.query('COMMIT');
      return row;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return runAtomic(runner);
}

/**
 * Create or update a durable manual review case.
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {Object} params
 */
export async function upsertPaymentReviewCase(runner, {
  paymentId = null,
  accountId = null,
  checkoutSessionId = null,
  caseType,
  expectedAmountMinor = null,
  actualAmountMinor = null,
  currency = null,
  details = {}
}) {
  if (paymentId) {
    const res = await runner.query(
      `INSERT INTO payment_review_cases (
         payment_id, account_id, checkout_session_id, case_type,
         expected_amount_minor, actual_amount_minor, currency, details, status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OPEN')
       ON CONFLICT (payment_id) DO UPDATE SET
         account_id = COALESCE(payment_review_cases.account_id, EXCLUDED.account_id),
         checkout_session_id = COALESCE(payment_review_cases.checkout_session_id, EXCLUDED.checkout_session_id),
         expected_amount_minor = COALESCE(payment_review_cases.expected_amount_minor, EXCLUDED.expected_amount_minor),
         actual_amount_minor = COALESCE(payment_review_cases.actual_amount_minor, EXCLUDED.actual_amount_minor),
         currency = COALESCE(payment_review_cases.currency, EXCLUDED.currency),
         details = payment_review_cases.details || EXCLUDED.details,
         updated_at = now()
       RETURNING *`,
      [
        paymentId,
        accountId,
        checkoutSessionId,
        caseType,
        expectedAmountMinor,
        actualAmountMinor,
        currency,
        JSON.stringify(details || {})
      ]
    );
    return res.rows[0];
  }

  const res = await runner.query(
    `INSERT INTO payment_review_cases (
       payment_id, account_id, checkout_session_id, case_type,
       expected_amount_minor, actual_amount_minor, currency, details, status
     )
     VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, 'OPEN')
     RETURNING *`,
    [
      accountId,
      checkoutSessionId,
      caseType,
      expectedAmountMinor,
      actualAmountMinor,
      currency,
      JSON.stringify(details || {})
    ]
  );
  return res.rows[0];
}

/**
 * Resolve an existing subscription for a recurring renewal by provider_subscription_id or account_id.
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {{ accountId?: string | null, providerSubscriptionId?: string | null }} params
 */
export async function findSubscriptionForRenewal(runner, { accountId = null, providerSubscriptionId = null }) {
  if (providerSubscriptionId) {
    const byProv = await runner.query(
      `SELECT * FROM subscriptions WHERE provider_subscription_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [String(providerSubscriptionId)]
    );
    if (byProv.rows.length > 0) {
      return byProv.rows[0];
    }
  }
  if (accountId) {
    const byAcc = await runner.query(
      `SELECT * FROM subscriptions WHERE account_id = $1 ORDER BY current_period_end DESC, created_at DESC LIMIT 1`,
      [accountId]
    );
    return byAcc.rows[0] || null;
  }
  return null;
}
