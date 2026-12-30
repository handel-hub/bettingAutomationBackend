// @ts-check
import { performance } from 'node:perf_hooks';
import { getPool } from '../persistence/connection.mjs';
import { withTransaction } from '../persistence/transaction.mjs';
import { randomUUID } from 'crypto';
import { runWithContext } from '../utils/context.mjs';
import { rootLogger } from '../utils/Logger.mjs';
import { metrics } from '../utils/metrics.mjs';

const outboxLogger = rootLogger.child({ component: 'OutboxWorker' });
const WORKER_ID = `worker-${randomUUID()}`;

let workerInterval = null;

export async function claimNextEvent() {
  const pool = getPool();
  const res = await pool.query(`
    UPDATE outbox_events
    SET status = 'PROCESSING', 
        claimed_at = now(), 
        lease_expires_at = now() + interval '2 minutes', 
        worker_id = $1
    WHERE event_id = (
      SELECT event_id FROM outbox_events
      WHERE (status = 'PENDING' AND next_attempt_at <= now())
         OR (status = 'PROCESSING' AND lease_expires_at < now())
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING *;
  `, [WORKER_ID]);
  
  return res.rows[0] || null;
}

/**
 * Sanitize an error message before persisting to outbox_events.last_error or payment_events.error_message.
 * Strips bearer tokens, secret keys, and excessive whitespace.
 * @param {unknown} err
 * @returns {string | null}
 */
export function sanitizeOutboxError(err) {
  if (!err) return null;
  const raw = typeof err === 'string' ? err : (/** @type {any} */ (err).message || String(err));
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk_(live|test)_[A-Za-z0-9]+|FLWSECK_[A-Za-z0-9-]+)\b/g, '[REDACTED_KEY]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 500);
}

/**
 * Bounded exponential backoff with +/-20% jitter.
 * Schedule (base): 1m, 2m, 4m, 8m, 16m... capped at 60m.
 * @param {number} attempts
 * @returns {number} delay in milliseconds
 */
export function computeBackoffMs(attempts) {
  const safeAttempts = Math.max(0, Number(attempts) || 0);
  const baseMs = Math.min(3600000, 60000 * Math.pow(2, safeAttempts));
  const jitterFactor = 0.8 + Math.random() * 0.4;
  return Math.round(baseMs * jitterFactor);
}

/**
 * @param {string} eventId 
 * @param {boolean} success 
 * @param {string | null} [lastError]
 */
export async function completeEvent(eventId, success, lastError = null) {
  const pool = getPool();
  if (success) {
    await pool.query(`
      UPDATE outbox_events 
      SET status = 'DELIVERED',
          delivered_at = now(),
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL
      WHERE event_id = $1
    `, [eventId]);
  } else {
    const safeError = sanitizeOutboxError(lastError);
    const curRes = await pool.query('SELECT attempts, max_attempts, payment_event_id FROM outbox_events WHERE event_id = $1', [eventId]);
    const currentAttempts = Number(curRes.rows[0]?.attempts || 0);
    const backoffMs = computeBackoffMs(currentAttempts);

    const updRes = await pool.query(`
      UPDATE outbox_events 
      SET attempts = attempts + 1,
          last_error = COALESCE($2, last_error),
          status = CASE WHEN attempts + 1 >= max_attempts THEN 'DEAD_LETTERED' ELSE 'PENDING' END,
          dead_lettered_at = CASE WHEN attempts + 1 >= max_attempts THEN now() ELSE dead_lettered_at END,
          next_attempt_at = now() + ($3 || ' milliseconds')::interval,
          claimed_at = NULL,
          lease_expires_at = NULL,
          worker_id = NULL
      WHERE event_id = $1
      RETURNING status, payment_event_id
    `, [eventId, safeError, String(backoffMs)]);

    const row = updRes.rows[0];
    if (row?.status === 'DEAD_LETTERED' && row?.payment_event_id) {
      await pool.query(
        `UPDATE payment_events SET status = 'DEAD_LETTERED', error_message = $2 WHERE event_id = $1`,
        [row.payment_event_id, safeError]
      );
    }
  }
}

/**
 * Process a claimed outbox event
 * @param {any} event 
 * @returns {Promise<boolean>} success
 */
export async function processOutboxEvent(event) {
  const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
  const traceId = payload?._traceId || payload?.traceId || event.idempotency_key || `outbox-${event.event_id}`;
  const accountId = payload?.accountId || payload?.data?.meta?.account_id || payload?.data?.metadata?.account_id || payload?.account_id;

  const context = {
    traceId,
    accountId,
    startTime: performance.now(),
    queryCount: 0,
    queryDurationMs: 0
  };

  return runWithContext(context, async () => {
    const paymentEventId = event.payment_event_id || payload?._paymentEventId || null;
    const eventTypeLower = String(event.event_type || '').toLowerCase();
    const isRefundEvent = eventTypeLower.startsWith('refund.');
    const isDisputeEvent = eventTypeLower.startsWith('charge.dispute') || eventTypeLower.startsWith('chargeback.') || eventTypeLower.startsWith('dispute.');
    const isReversalEvent = eventTypeLower.endsWith('.reversed') || eventTypeLower === 'payment_reversed';
    const isPaymentEvent = !isRefundEvent && !isDisputeEvent && !isReversalEvent &&
      (event.event_type.startsWith('PAYMENT_') || event.event_type.startsWith('charge.'));

    // Handle refund, dispute/chargeback, and reversal webhooks OUTSIDE any outer DB transaction
    if (isRefundEvent || isDisputeEvent || isReversalEvent) {
      const isExplicitPaystack = payload._provider === 'paystack' || payload.provider === 'paystack';
      const isExplicitFlw = payload._provider === 'flutterwave' || payload.provider === 'flutterwave';
      const isFlw = isExplicitFlw || (!isExplicitPaystack && Boolean(payload.data?.flw_ref || payload.data?.tx_id !== undefined));
      const providerName = isFlw ? 'flutterwave' : 'paystack';

      const {
        processRefundWebhookEvent,
        processDisputeWebhookEvent,
        processReversalWebhookEvent
      } = await import('../domain/payment/adjustment-service.mjs');

      let adjOutcome;
      if (isRefundEvent) {
        adjOutcome = await processRefundWebhookEvent(providerName, eventTypeLower, payload);
      } else if (isDisputeEvent) {
        adjOutcome = await processDisputeWebhookEvent(providerName, eventTypeLower, payload);
      } else {
        adjOutcome = await processReversalWebhookEvent(providerName, eventTypeLower, payload);
      }

      if (paymentEventId) {
        await getPool().query(
          `UPDATE payment_events
           SET status = 'PROCESSED',
               processed_at = now(),
               payment_id = COALESCE(payment_id, $2),
               account_id = COALESCE(account_id, $3)
           WHERE event_id = $1`,
          [
            paymentEventId,
            adjOutcome?.payment?.payment_id || null,
            adjOutcome?.payment?.account_id || null
          ]
        );
      }
      return true;
    }

    // Run authoritative provider verification OUTSIDE any outer DB transaction so HTTP calls
    // never hold a PostgreSQL connection idle.
    if (isPaymentEvent) {
      const isExplicitPaystack = payload._provider === 'paystack' || payload.provider === 'paystack';
      const isExplicitFlw = payload._provider === 'flutterwave' || payload.provider === 'flutterwave';
      const isFlw = isExplicitFlw || (!isExplicitPaystack && Boolean(payload.data?.flw_ref || (!payload.data?.channel && !payload.data?.authorization && payload.data?.charged_amount)));

      let provider = null;
      try {
        const { getProvider } = await import('../domain/payment/provider.mjs');
        provider = getProvider();
      } catch {
        provider = null;
      }

      const isMockMode = typeof provider?._isTestMockAllowed === 'function' && provider._isTestMockAllowed();
      const isStubProvider = process.env.PAYMENT_PROVIDER === 'stub' && !isExplicitFlw && !isExplicitPaystack;

      if (provider && typeof provider.verifyTransaction === 'function' && !isMockMode && !isStubProvider) {
        const ref = String(payload.data?.tx_ref || payload.data?.reference || '').trim();
        const txId = payload.data?.id !== undefined && payload.data?.id !== null ? String(payload.data.id).trim() : undefined;

        if (!ref && !txId) {
          if (paymentEventId) {
            await getPool().query(
              `UPDATE payment_events SET status = 'IGNORED', error_message = 'Missing transaction reference and ID', processed_at = now() WHERE event_id = $1`,
              [paymentEventId]
            );
          }
          return true;
        }

        const { verifyAndRecordPayment } = await import('../domain/payment/verification-service.mjs');
        try {
          const outcome = await verifyAndRecordPayment({
            reference: ref || String(txId),
            providerTxId: txId,
            providerName: isFlw ? 'flutterwave' : 'paystack',
            requestedPlanId: payload.data?.meta?.plan_id || payload.data?.metadata?.plan_id || payload.plan_id,
            requestedBillingInterval: payload.data?.meta?.billing_interval || payload.data?.metadata?.billing_interval,
            source: 'webhook_worker',
            providerInstance: provider
          });

          if (paymentEventId) {
            if (outcome?.code === 'PROVIDER_TX_COLLISION') {
              await getPool().query(
                `UPDATE payment_events
                 SET status = 'FAILED_PERMANENT',
                     error_message = $2,
                     processed_at = now()
                 WHERE event_id = $1`,
                [paymentEventId, outcome.error || 'PROVIDER_TX_COLLISION']
              );
            } else if (outcome?.code === 'CHECKOUT_NOT_COMPLETED') {
              await getPool().query(
                `UPDATE payment_events
                 SET status = 'IGNORED',
                     error_message = $2,
                     processed_at = now()
                 WHERE event_id = $1`,
                [paymentEventId, outcome.error || 'CHECKOUT_NOT_COMPLETED']
              );
            } else {
              await getPool().query(
                `UPDATE payment_events
                 SET status = 'PROCESSED',
                     processed_at = now(),
                     payment_id = COALESCE(payment_id, $2),
                     checkout_session_id = COALESCE(checkout_session_id, $3),
                     account_id = COALESCE(account_id, $4)
                 WHERE event_id = $1`,
                [
                  paymentEventId,
                  outcome.payment?.payment_id || null,
                  outcome.payment?.checkout_session_id || null,
                  outcome.payment?.account_id || null
                ]
              );
            }
          }
          return true;
        } catch (verifyErr) {
          const errMsg = sanitizeOutboxError(verifyErr) || 'Verification failed';
          const isNotFound =
            verifyErr?.code === 'PROVIDER_TRANSACTION_NOT_FOUND' ||
            verifyErr?.code === 'CHECKOUT_NOT_COMPLETED' ||
            errMsg.includes('HTTP_404') ||
            errMsg.toLowerCase().includes('not found');
          if (isNotFound) {
            // Provider definitively reports transaction does not exist: mark IGNORED without burning transient retries
            if (paymentEventId) {
              await getPool().query(
                `UPDATE payment_events SET status = 'IGNORED', error_message = $2, processed_at = now() WHERE event_id = $1`,
                [paymentEventId, errMsg]
              );
            }
            outboxLogger.warn({
              event: 'payment_webhook_tx_not_found_ignored',
              eventId: event.event_id,
              paymentEventId,
              error: errMsg
            }, `Provider reported transaction not found; marked IGNORED: ${errMsg}`);
            return true;
          }

          if (verifyErr?.code === 'PROVIDER_VERIFICATION_FAILED' || verifyErr?.retryable) {
            throw verifyErr;
          }

          if (paymentEventId) {
            await getPool().query(
              `UPDATE payment_events SET status = 'FAILED_PERMANENT', error_message = $2, processed_at = now() WHERE event_id = $1`,
              [paymentEventId, errMsg]
            );
          }
          outboxLogger.warn({
            event: 'payment_webhook_verification_rejected',
            eventId: event.event_id,
            code: verifyErr?.code,
            error: errMsg
          }, `Webhook verification rejected (${verifyErr?.code || 'ERROR'}): ${errMsg}`);
          return true;
        }
      }
    }

    return withTransaction('READ COMMITTED', async (client) => {
      if (event.event_type === 'REVOCATION_NOTICE' || event.event_type === 'LICENSE_REVOKED') {
        const { broadcast } = await import('../websocket/server.mjs');
        const targetAccountId = payload.scope === 'ACCOUNT' ? payload.targetId : (payload.accountId || null);
        broadcast('LICENSE_REVOKED', {
          scope: payload.scope || 'LICENSE',
          targetId: payload.targetId || payload.accountId,
          reason: payload.reason,
          timestamp: new Date().toISOString()
        }, targetAccountId);
        broadcast('revocation:notice', {
          scope: payload.scope || 'LICENSE',
          targetId: payload.targetId || payload.accountId,
          reason: payload.reason,
          timestamp: new Date().toISOString()
        }, targetAccountId);
        return true;
      } else if (event.event_type === 'SUBSCRIPTION_EXPIRED') {
        const { broadcast } = await import('../websocket/server.mjs');
        broadcast('SUBSCRIPTION_STATUS_CHANGED', {
          subscriptionId: payload.subscriptionId,
          accountId: payload.accountId,
          subscription: {
            planId: 'pro',
            status: 'EXPIRED'
          },
          timestamp: new Date().toISOString()
        }, payload.accountId);
        broadcast('subscription:expired', {
          subscriptionId: payload.subscriptionId,
          accountId: payload.accountId,
          timestamp: new Date().toISOString()
        }, payload.accountId);
        return true;
      } else if (event.event_type === 'ENTITLEMENT_GRANTED') {
        try {
          const { broadcast } = await import('../websocket/server.mjs');
          if (payload.subPayload?.accountId) {
            broadcast('SUBSCRIPTION_STATUS_CHANGED', payload.subPayload, payload.subPayload.accountId);
          }
          if (payload.licPayload?.accountId) {
            broadcast('LICENSE_UPDATED', payload.licPayload, payload.licPayload.accountId);
          }
        } catch {
          // Non-critical if websocket is not active
        }
        return true;
      } else if (isPaymentEvent) {
        const isExplicitPaystack = payload._provider === 'paystack' || payload.provider === 'paystack';
        const isExplicitFlw = payload._provider === 'flutterwave' || payload.provider === 'flutterwave';
        const isFlw = isExplicitFlw || (!isExplicitPaystack && Boolean(payload.data?.flw_ref || (!payload.data?.channel && !payload.data?.authorization && payload.data?.charged_amount)));

        const isFlwSuccess = (event.event_type === 'charge.completed' || event.event_type === 'PAYMENT_SUCCESS') && (payload.data?.status === 'successful' || !payload.data?.status);
        const isPaystackSuccess = event.event_type === 'charge.success' || event.event_type === 'PAYMENT_SUCCESS';

        // 1. Success charge processing
        if (isPaystackSuccess || isFlwSuccess) {
          const accId = payload.data?.meta?.account_id || payload.data?.metadata?.account_id || payload.account_id;
          outboxLogger.info({
            event: 'payment_charge_success_processing',
            accountId: accId,
            eventId: event.event_id,
            traceId
          }, `Processing successful payment for account: ${accId}`);
          
          if (accId) {
            const planId = payload.data?.meta?.plan_id || payload.data?.metadata?.plan_id || payload.plan_id || 'PRO';
            const ref = String(payload.data?.tx_ref || payload.data?.reference || `ref-${Date.now()}`).trim();
            const providerTxId = String(payload.data?.id || ref).trim();
            const billingInterval = (payload.data?.meta?.billing_interval || payload.data?.metadata?.billing_interval || 'monthly').toLowerCase();
            
            const currency = String(payload.data?.currency || 'NGN').trim().toUpperCase();
            if (currency !== 'NGN') {
              outboxLogger.warn({
                event: 'payment_webhook_currency_mismatch',
                accountId: accId,
                currency,
                reference: ref
              }, `Rejected webhook payment with unsupported currency (${currency})`);
              return true;
            }

            const rawAmountVal = isFlw
              ? (payload.data?.charged_amount ?? payload.data?.amount)
              : payload.data?.amount;

            if (rawAmountVal === undefined || rawAmountVal === null || Number.isNaN(Number(rawAmountVal)) || Number(rawAmountVal) <= 0) {
              outboxLogger.warn({
                event: 'payment_webhook_missing_amount',
                accountId: accId,
                reference: ref
              }, 'Rejected webhook payment with missing or non-positive amount');
              return true;
            }

            const majorAmount = isFlw
              ? Number(rawAmountVal)
              : (Number(rawAmountVal) / 100);

            const planRes = await client.query('SELECT * FROM subscription_plans WHERE LOWER(plan_id) = LOWER($1) AND is_active = true', [planId]);
            const plan = planRes.rows[0];
            if (!plan) {
              outboxLogger.warn({
                event: 'payment_webhook_unknown_plan',
                accountId: accId,
                planId,
                reference: ref
              }, `Rejected webhook payment for unknown or inactive plan (${planId})`);
              return true;
            }
            const expectedPrice = billingInterval === 'annual' ? Number(plan.annual_price) : Number(plan.monthly_price);
            if (majorAmount < expectedPrice) {
              outboxLogger.warn({
                event: 'payment_webhook_amount_insufficient',
                accountId: accId,
                planId,
                billingInterval,
                majorAmount,
                expectedPrice,
                reference: ref
              }, `Rejected webhook payment with insufficient amount (${majorAmount} < ${expectedPrice})`);
              return true;
            }

            const { extractRecurringSubscriptionId } = await import('../domain/payment/verification-service.mjs');
            const providerSubId = extractRecurringSubscriptionId(payload.data);
            const { applyPaymentSuccess } = await import('../domain/billing/service.mjs');
            try {
              await applyPaymentSuccess(client, {
                accountId: accId,
                planId,
                billingInterval,
                amount: majorAmount,
                reference: ref,
                providerTxId,
                receiptUrl: payload.data?.receipt_url || null,
                providerSubId
              });
            } catch (payErr) {
              if (payErr && payErr.code === 'PAYMENT_ALREADY_REDEEMED') {
                outboxLogger.info({ event: 'payment_webhook_already_redeemed', reference: ref, providerTxId }, 'Payment already redeemed via verify endpoint; skipping duplicate credit');
                return true;
              }
              throw payErr;
            }
          }
        } else if (
          event.event_type === 'charge.failed' || 
          event.event_type === 'PAYMENT_FAILED' ||
          (event.event_type === 'charge.completed' && payload.data?.status && payload.data?.status !== 'successful') ||
          event.event_type.includes('fail') ||
          event.event_type.includes('declined')
        ) {
          const explicitAccountId = payload.data?.meta?.account_id || payload.data?.metadata?.account_id || null;
          const accId = explicitAccountId || payload.account_id;
          const reason = payload.data?.gateway_response || payload.data?.processor_response || payload.reason || 'Payment declined by bank';
          outboxLogger.warn({
            event: 'payment_charge_failed_processing',
            accountId: accId,
            reason,
            eventId: event.event_id,
            traceId
          }, `Processing failed/declined payment for account ${accId}: ${reason}`);
          
          if (accId) {
            // Do not speculatively transition an active subscription to PAST_DUE on an unverified or
            // checkout-level failed webhook; preserve the financial failure in the audit log only.
            const { logEvent } = await import('../domain/audit/service.mjs');
            const providerName = isFlw ? 'flutterwave' : 'paystack';
            await logEvent(client, {
              accountId: accId,
              eventType: 'PAYMENT_FAILED',
              severity: 'MEDIUM',
              actorType: 'PROVIDER',
              actorId: providerName,
              result: 'FAILURE',
              reason,
              metadata: {
                reference: payload.data?.tx_ref || payload.data?.reference,
                amount: payload.data?.amount,
                channel: payload.data?.channel
              }
            });
          }
        }
      } else {
        // Unrelated / non-payment provider webhook event: mark payment_event IGNORED and complete cleanly
        if (paymentEventId) {
          await client.query(
            `UPDATE payment_events SET status = 'IGNORED', processed_at = now() WHERE event_id = $1`,
            [paymentEventId]
          );
        }
      }
      return true;
    });
  });
}

/** @type {Promise<void> | null} */
let activeDrainPromise = null;

/**
 * Stop scheduling new outbox drain cycles and wait (bounded) for any active cycle to finish.
 * @param {number} [drainTimeoutMs=10000]
 * @returns {Promise<void>}
 */
export async function stopWorker(drainTimeoutMs = 10000) {
  if (workerInterval) {
    clearInterval(workerInterval);
    workerInterval = null;
    outboxLogger.info({ event: 'outbox_worker_stopped' }, 'Outbox worker stopped');
  }
  if (activeDrainPromise) {
    let timer;
    try {
      await Promise.race([
        activeDrainPromise,
        new Promise((resolve) => {
          timer = setTimeout(resolve, drainTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function startWorker() {
  outboxLogger.info({ event: 'outbox_worker_started', workerId: WORKER_ID }, `Starting Outbox Worker ${WORKER_ID}`);
  let isRunning = false;

  const runDrainCycle = () => {
    if (isRunning) return;
    isRunning = true;
    const cyclePromise = (async () => {
      try {
        let drained = 0;
        while (drained < 10) {
          const event = await claimNextEvent();
          if (!event) break;
          drained++;

          const start = performance.now();
          let success = false;
          let lastError = null;

          try {
            success = await processOutboxEvent(event);
          } catch (procErr) {
            lastError = procErr.message;
            outboxLogger.error({
              event: 'outbox_event_processing_error',
              eventId: event.event_id,
              eventType: event.event_type,
              procErr
            }, `Error processing outbox event ${event.event_id}: ${procErr.message}`);
            success = false;
          } finally {
            const elapsed = performance.now() - start;
            metrics.recordOutboxEvent(event.event_type, elapsed, success);

            try {
              await completeEvent(event.event_id, success, lastError);
              outboxLogger.info({
                event: 'outbox_event_completed',
                eventId: event.event_id,
                eventType: event.event_type,
                success,
                durationMs: Math.round(elapsed * 100) / 100
              }, `Completed outbox event ${event.event_id} (${success ? 'DELIVERED' : 'RETRY'}) in ${elapsed.toFixed(1)}ms`);
            } catch (completeErr) {
              outboxLogger.error({
                event: 'outbox_complete_event_error',
                eventId: event.event_id,
                completeErr
              }, `Failed to complete outbox event ${event.event_id}: ${completeErr.message}`);
            }
          }
        }
      } catch (err) {
        outboxLogger.error({ event: 'outbox_worker_loop_error', err }, `Outbox worker loop error: ${err.message}`);
      } finally {
        isRunning = false;
        activeDrainPromise = null;
      }
    })();
    activeDrainPromise = cyclePromise;
    return cyclePromise;
  };

  workerInterval = setInterval(runDrainCycle, 5000);
  return workerInterval;
}
