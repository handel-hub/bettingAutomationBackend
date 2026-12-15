// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { getProvider } from './provider.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { metrics } from '../../utils/metrics.mjs';
import { verifyAndRecordPayment } from './verification-service.mjs';
import { reconcileRefundStatus } from './adjustment-service.mjs';

const reconLogger = rootLogger.child({ component: 'PaymentReconciliation' });

/**
 * Record a reconciliation discrepancy idempotently without creating duplicates on repeated runs.
 * @param {import('pg').Pool | import('pg').PoolClient} runner
 * @param {Object} params
 */
export async function recordDiscrepancy(runner, {
  runId = null,
  provider,
  discrepancyType,
  providerTxId = null,
  reference = null,
  paymentId = null,
  checkoutSessionId = null,
  status = 'OPEN',
  details = {}
}) {
  const res = await runner.query(
    `INSERT INTO reconciliation_discrepancies (
       run_id, provider, discrepancy_type, provider_tx_id, reference,
       payment_id, checkout_session_id, status, details
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (provider, discrepancy_type, COALESCE(provider_tx_id, reference, ''))
     WHERE status IN ('OPEN', 'ACKNOWLEDGED')
     DO UPDATE SET
       run_id = COALESCE(EXCLUDED.run_id, reconciliation_discrepancies.run_id),
       payment_id = COALESCE(reconciliation_discrepancies.payment_id, EXCLUDED.payment_id),
       checkout_session_id = COALESCE(reconciliation_discrepancies.checkout_session_id, EXCLUDED.checkout_session_id),
       details = reconciliation_discrepancies.details || EXCLUDED.details,
       updated_at = now()
     RETURNING *`,
    [
      runId,
      provider,
      discrepancyType,
      providerTxId ? String(providerTxId) : null,
      reference ? String(reference) : null,
      paymentId,
      checkoutSessionId,
      status,
      JSON.stringify(details || {})
    ]
  );
  metrics.recordPaymentEvent('reconciliation_discrepancy', discrepancyType);
  return res.rows[0];
}

/**
 * Mark stale interrupted RUNNING reconciliation runs as FAILED on startup/next run so run history stays accurate.
 * @param {import('pg').Pool | import('pg').PoolClient} [runner]
 */
export async function recoverInterruptedReconciliationRuns(runner) {
  const db = runner || getPool();
  const res = await db.query(
    `UPDATE reconciliation_runs
     SET status = 'FAILED',
         error_message = COALESCE(error_message, 'Run interrupted before completion'),
         completed_at = now()
     WHERE status = 'RUNNING'
       AND started_at < now() - interval '15 minutes'
     RETURNING run_id`
  );
  return res.rowCount || 0;
}

/**
 * Sweep unresolved checkout sessions (INITIALIZING, INIT_AMBIGUOUS, REQUIRES_ACTION, PROCESSING),
 * verify pending payments with the provider, expire stale sessions, and recover unredeemed checkouts.
 *
 * @param {{ limit?: number, providerInstance?: any }} [options]
 */
export async function runPendingCheckoutSweep({ limit = 50, providerInstance = undefined } = {}) {
  const pool = getPool();
  await recoverInterruptedReconciliationRuns(pool);

  const windowEnd = new Date();
  const windowStart = new Date(windowEnd.getTime() - 24 * 60 * 60 * 1000);
  const effectiveProvider = String(process.env.PAYMENT_PROVIDER || 'paystack').trim().toLowerCase();

  const runRes = await pool.query(
    `INSERT INTO reconciliation_runs (provider, run_type, window_start, window_end, status)
     VALUES ($1, 'PENDING_CHECKOUT_SWEEP', $2, $3, 'RUNNING')
     RETURNING *`,
    [effectiveProvider, windowStart, windowEnd]
  );
  const runId = runRes.rows[0].run_id;

  const summary = {
    scanned: 0,
    recoveredSucceeded: 0,
    heldForReview: 0,
    expired: 0,
    failed: 0,
    stillPending: 0,
    errors: 0
  };

  try {
    const provider = providerInstance || getProvider();
    const canVerify = typeof provider?.verifyTransaction === 'function';

    const sessionsRes = await pool.query(
      `SELECT *
       FROM checkout_sessions
       WHERE status IN ('INITIALIZING', 'INIT_AMBIGUOUS', 'REQUIRES_ACTION', 'PROCESSING')
       ORDER BY created_at ASC
       LIMIT $1`,
      [Math.min(200, Math.max(1, Number(limit) || 50))]
    );

    for (const sess of sessionsRes.rows) {
      summary.scanned++;
      const isExpired = Boolean(sess.expires_at && new Date(sess.expires_at) <= windowEnd);

      try {
        if (canVerify) {
          let verifiedOutcome = null;
          try {
            verifiedOutcome = await verifyAndRecordPayment({
              reference: sess.reference,
              providerName: sess.provider,
              source: 'reconciliation',
              providerInstance: provider
            });
          } catch (vErr) {
            const msg = String(vErr?.message || '');
            const isNotFound = msg.includes('HTTP_404') || msg.toLowerCase().includes('not found');
            if (!isNotFound) {
              summary.errors++;
              metrics.recordPaymentEvent('reconciliation', 'verify_error');
              continue;
            }
          }

          if (verifiedOutcome?.verified) {
            summary.recoveredSucceeded++;
            continue;
          }
          if (verifiedOutcome?.requiresReview) {
            summary.heldForReview++;
            continue;
          }
          if (verifiedOutcome?.code === 'PAYMENT_NOT_SUCCESSFUL') {
            await pool.query(
              `UPDATE checkout_sessions SET status = 'FAILED', updated_at = now()
               WHERE session_id = $1 AND status IN ('INITIALIZING', 'INIT_AMBIGUOUS', 'REQUIRES_ACTION', 'PROCESSING')`,
              [sess.session_id]
            );
            summary.failed++;
            continue;
          }
          if (verifiedOutcome?.pending && !isExpired) {
            summary.stillPending++;
            continue;
          }
        }

        // Not verified at provider: expire past-TTL checkouts or clean up old stuck INITIALIZING rows
        if (isExpired) {
          await pool.query(
            `UPDATE checkout_sessions SET status = 'EXPIRED', updated_at = now()
             WHERE session_id = $1 AND status IN ('INITIALIZING', 'INIT_AMBIGUOUS', 'REQUIRES_ACTION', 'PROCESSING')`,
            [sess.session_id]
          );
          await recordDiscrepancy(pool, {
            runId,
            provider: sess.provider,
            discrepancyType: 'STALE_CHECKOUT',
            reference: sess.reference,
            checkoutSessionId: sess.session_id,
            status: 'AUTO_RESOLVED',
            details: { priorStatus: sess.status, resolvedTo: 'EXPIRED' }
          });
          summary.expired++;
        } else if ((sess.status === 'INITIALIZING' || sess.status === 'INIT_AMBIGUOUS') &&
          (windowEnd.getTime() - new Date(sess.updated_at).getTime() > 5 * 60 * 1000)) {
          await pool.query(
            `UPDATE checkout_sessions SET status = 'INIT_FAILED', last_error_code = COALESCE(last_error_code, 'INIT_ABANDONED'), updated_at = now()
             WHERE session_id = $1 AND status IN ('INITIALIZING', 'INIT_AMBIGUOUS')`,
            [sess.session_id]
          );
          summary.failed++;
        } else {
          summary.stillPending++;
        }
      } catch (rowErr) {
        summary.errors++;
        reconLogger.error({ event: 'checkout_sweep_item_error', runId, checkoutSessionId: sess.session_id, err: rowErr.message }, rowErr.message);
      }
    }

    await pool.query(
      `UPDATE reconciliation_runs SET status = 'COMPLETED', summary = $2, completed_at = now() WHERE run_id = $1`,
      [runId, JSON.stringify(summary)]
    );
    metrics.recordPaymentEvent('reconciliation_sweep', 'completed');
    return { runId, status: 'COMPLETED', summary };
  } catch (fatalErr) {
    await pool.query(
      `UPDATE reconciliation_runs SET status = 'FAILED', error_message = $2, summary = $3, completed_at = now() WHERE run_id = $1`,
      [runId, String(fatalErr?.message || 'Sweep failed').slice(0, 400), JSON.stringify(summary)]
    );
    metrics.recordPaymentEvent('reconciliation_sweep', 'failed');
    throw fatalErr;
  }
}

/**
 * Reconcile pending/processing refunds that have a provider_refund_id.
 * @param {{ limit?: number, providerInstance?: any }} [options]
 */
export async function runPendingRefundSweep({ limit = 50, providerInstance = undefined } = {}) {
  const pool = getPool();
  const res = await pool.query(
    `SELECT refund_id, provider, provider_refund_id, created_at
     FROM refunds
     WHERE status IN ('PENDING', 'PROCESSING')
     ORDER BY created_at ASC
     LIMIT $1`,
    [Math.min(100, Math.max(1, Number(limit) || 50))]
  );

  let reconciled = 0;
  let stillPending = 0;
  let errors = 0;

  for (const row of res.rows) {
    if (!row.provider_refund_id) {
      stillPending++;
      continue;
    }
    try {
      const outcome = await reconcileRefundStatus(row.refund_id, { provider: providerInstance });
      if (outcome.refund.status === 'SUCCEEDED' || outcome.refund.status === 'FAILED') {
        reconciled++;
      } else {
        stillPending++;
      }
    } catch {
      errors++;
      metrics.recordPaymentEvent('refund_reconcile', 'error');
    }
  }

  return { scanned: res.rowCount || 0, reconciled, stillPending, errors };
}

/**
 * Reconcile provider transaction ledger against HANDEL `payment_transactions`, `checkout_sessions`,
 * and `subscription_periods` using bounded pagination and idempotent discrepancy recording.
 * Never issues automatic refunds or auto-extends entitlements for unexplained excess payments.
 *
 * @param {{ providerName?: string, from?: Date | string, to?: Date | string, maxPages?: number, perPage?: number, providerInstance?: any }} [options]
 */
export async function runProviderTransactionReconciliation({
  providerName = undefined,
  from = undefined,
  to = undefined,
  maxPages = 3,
  perPage = 50,
  providerInstance = undefined
} = {}) {
  const pool = getPool();
  await recoverInterruptedReconciliationRuns(pool);

  const windowEnd = to ? new Date(to) : new Date();
  const windowStart = from ? new Date(from) : new Date(windowEnd.getTime() - 24 * 60 * 60 * 1000);
  const effectiveProvider = String(providerName || process.env.PAYMENT_PROVIDER || 'paystack').trim().toLowerCase();

  const runRes = await pool.query(
    `INSERT INTO reconciliation_runs (provider, run_type, window_start, window_end, status)
     VALUES ($1, 'TRANSACTION_SYNC', $2, $3, 'RUNNING')
     RETURNING *`,
    [effectiveProvider, windowStart, windowEnd]
  );
  const runId = runRes.rows[0].run_id;

  const summary = {
    scannedProviderTx: 0,
    alreadyMatched: 0,
    missingLocalRecovered: 0,
    discrepanciesOpened: 0,
    unbackedEntitlements: 0,
    errors: 0
  };

  try {
    const provider = providerInstance || getProvider();
    if (typeof provider?.listTransactions === 'function') {
      const safeMaxPages = Math.min(10, Math.max(1, Number(maxPages) || 3));
      const safePerPage = Math.min(100, Math.max(1, Number(perPage) || 50));

      for (let page = 1; page <= safeMaxPages; page++) {
        const listRes = await provider.listTransactions({ from: windowStart, to: windowEnd, page, perPage: safePerPage });
        const txs = Array.isArray(listRes?.transactions) ? listRes.transactions : [];
        if (txs.length === 0) break;

        for (const rawTx of txs) {
          summary.scannedProviderTx++;
          const provTxId = rawTx.id !== undefined && rawTx.id !== null ? String(rawTx.id).trim() : null;
          const ref = String(rawTx.reference || rawTx.tx_ref || provTxId || '').trim();
          const st = String(rawTx.status || '').trim().toLowerCase();
          const currency = String(rawTx.currency || 'NGN').trim().toUpperCase();
          const amountMinor = effectiveProvider === 'flutterwave'
            ? Math.round(Number(rawTx.amount || 0) * 100)
            : Math.round(Number(rawTx.amount || 0));

          if (!provTxId) continue;

          try {
            const localRes = await pool.query(
              `SELECT payment_id, paid_amount_minor, currency, financial_status, redemption_status, checkout_session_id
               FROM payment_transactions
               WHERE provider = $1 AND provider_tx_id = $2
               LIMIT 1`,
              [effectiveProvider, provTxId]
            );

            if (localRes.rows.length === 0) {
              if (st === 'success' || st === 'successful') {
                const rec = await verifyAndRecordPayment({
                  reference: ref,
                  providerTxId: provTxId,
                  providerName: effectiveProvider,
                  source: 'reconciliation',
                  providerInstance: provider
                });

                const discStatus = rec.verified ? 'AUTO_RESOLVED' : 'OPEN';
                await recordDiscrepancy(pool, {
                  runId,
                  provider: effectiveProvider,
                  discrepancyType: 'PROVIDER_TX_MISSING_LOCAL',
                  providerTxId: provTxId,
                  reference: ref,
                  paymentId: rec.payment?.payment_id || null,
                  checkoutSessionId: rec.payment?.checkout_session_id || null,
                  status: discStatus,
                  details: { amountMinor, currency, verified: rec.verified, code: rec.code || null }
                });
                if (rec.verified) summary.missingLocalRecovered++;
                else summary.discrepanciesOpened++;
              }
              continue;
            }

            const local = localRes.rows[0];
            let diverged = false;

            if (Number.isFinite(amountMinor) && amountMinor > 0 && Number(local.paid_amount_minor) !== amountMinor) {
              await recordDiscrepancy(pool, {
                runId,
                provider: effectiveProvider,
                discrepancyType: 'AMOUNT_MISMATCH',
                providerTxId: provTxId,
                reference: ref,
                paymentId: local.payment_id,
                checkoutSessionId: local.checkout_session_id,
                status: 'OPEN',
                details: { providerAmountMinor: amountMinor, localPaidMinor: Number(local.paid_amount_minor) }
              });
              summary.discrepanciesOpened++;
              diverged = true;
            }

            if (currency && currency !== local.currency) {
              await recordDiscrepancy(pool, {
                runId,
                provider: effectiveProvider,
                discrepancyType: 'CURRENCY_MISMATCH',
                providerTxId: provTxId,
                reference: ref,
                paymentId: local.payment_id,
                checkoutSessionId: local.checkout_session_id,
                status: 'OPEN',
                details: { providerCurrency: currency, localCurrency: local.currency }
              });
              summary.discrepanciesOpened++;
              diverged = true;
            }

            // Recover a confirmed local payment that somehow never redeemed (e.g. crash right before redemption)
            if ((st === 'success' || st === 'successful') && (local.redemption_status === 'PENDING' || local.redemption_status === 'PENDING_REDEMPTION')) {
              await verifyAndRecordPayment({
                reference: ref,
                providerTxId: provTxId,
                providerName: effectiveProvider,
                source: 'reconciliation',
                providerInstance: provider
              });
              summary.missingLocalRecovered++;
            } else if (!diverged) {
              summary.alreadyMatched++;
            }
          } catch (txErr) {
            summary.errors++;
            reconLogger.error({ event: 'recon_tx_error', runId, provider: effectiveProvider, providerTxId: provTxId, err: txErr.message }, txErr.message);
          }
        }

        if (txs.length < safePerPage) break;
      }
    }

    // Check for unbacked active subscriptions (ACTIVE subscription lacking any REDEEMED/SUCCESSFUL payment or period)
    const unbackedRes = await pool.query(
      `SELECT s.subscription_id, s.account_id
       FROM subscriptions s
       WHERE s.status = 'ACTIVE'
         AND s.latest_payment_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM subscription_periods sp
           WHERE sp.subscription_id = s.subscription_id AND sp.payment_id IS NOT NULL
         )
         AND s.created_at >= $1`,
      [windowStart]
    );
    for (const row of unbackedRes.rows) {
      await recordDiscrepancy(pool, {
        runId,
        provider: effectiveProvider,
        discrepancyType: 'UNBACKED_ENTITLEMENT',
        reference: `sub-${row.subscription_id}`,
        status: 'OPEN',
        details: { subscriptionId: row.subscription_id, accountId: row.account_id }
      });
      summary.unbackedEntitlements++;
    }

    await pool.query(
      `UPDATE reconciliation_runs SET status = 'COMPLETED', summary = $2, completed_at = now() WHERE run_id = $1`,
      [runId, JSON.stringify(summary)]
    );
    metrics.recordPaymentEvent('reconciliation_sync', 'completed');
    return { runId, status: 'COMPLETED', summary };
  } catch (fatalErr) {
    await pool.query(
      `UPDATE reconciliation_runs SET status = 'FAILED', error_message = $2, summary = $3, completed_at = now() WHERE run_id = $1`,
      [runId, String(fatalErr?.message || 'Reconciliation failed').slice(0, 400), JSON.stringify(summary)]
    );
    metrics.recordPaymentEvent('reconciliation_sync', 'failed');
    throw fatalErr;
  }
}

export async function listReconciliationRuns({ limit = 30 } = {}) {
  const pool = getPool();
  const res = await pool.query(
    `SELECT run_id, provider, run_type, window_start, window_end, status, summary, error_message, started_at, completed_at
     FROM reconciliation_runs ORDER BY started_at DESC LIMIT $1`,
    [Math.min(100, Math.max(1, Number(limit) || 30))]
  );
  return res.rows;
}

export async function listReconciliationDiscrepancies({ status = null, limit = 50 } = {}) {
  const pool = getPool();
  const res = await pool.query(
    `SELECT discrepancy_id, run_id, provider, discrepancy_type, provider_tx_id, reference,
            payment_id, checkout_session_id, status, details, resolved_at, created_at
     FROM reconciliation_discrepancies
     WHERE ($1::text IS NULL OR status = $1)
     ORDER BY created_at DESC
     LIMIT $2`,
    [status || null, Math.min(200, Math.max(1, Number(limit) || 50))]
  );
  return res.rows;
}
