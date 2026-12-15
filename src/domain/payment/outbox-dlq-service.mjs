// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { withTransaction } from '../../persistence/transaction.mjs';
import { processOutboxEvent, sanitizeOutboxError } from '../../outbox/worker.mjs';
import { logEvent } from '../audit/service.mjs';

/**
 * List dead-lettered (or terminally failed) outbox payment events for authorized admin inspection.
 * Never exposes raw provider payloads or secrets.
 *
 * @param {{ limit?: number, offset?: number }} [options]
 */
export async function listDeadLetterEvents({ limit = 50, offset = 0 } = {}) {
  const pool = getPool();
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const safeOffset = Math.max(0, Number(offset) || 0);

  const res = await pool.query(
    `SELECT
       o.event_id,
       o.event_type,
       o.status,
       o.attempts,
       o.max_attempts,
       o.last_error,
       o.dead_lettered_at,
       o.claimed_at,
       o.delivered_at,
       o.replayed_at,
       o.replayed_by,
       o.created_at,
       pe.event_id AS payment_event_id,
       pe.provider,
       pe.provider_event_id,
       pe.checkout_reference,
       pe.account_id AS event_account_id,
       pt.payment_id,
       pt.account_id AS payment_account_id,
       pt.checkout_session_id
     FROM outbox_events o
     LEFT JOIN payment_events pe ON pe.event_id = o.payment_event_id OR pe.idempotency_key = o.idempotency_key
     LEFT JOIN payment_transactions pt ON pt.payment_id = pe.payment_id
     WHERE o.status IN ('DEAD_LETTERED', 'FAILED')
     ORDER BY COALESCE(o.dead_lettered_at, o.created_at) DESC
     LIMIT $1 OFFSET $2`,
    [safeLimit, safeOffset]
  );

  return res.rows.map((r) => ({
    eventId: r.event_id,
    paymentEventId: r.payment_event_id || null,
    provider: r.provider || null,
    providerEventId: r.provider_event_id || null,
    eventType: r.event_type,
    checkoutReference: r.checkout_reference || null,
    paymentTransactionId: r.payment_id || null,
    checkoutSessionId: r.checkout_session_id || null,
    accountId: r.payment_account_id || r.event_account_id || null,
    status: r.status,
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    lastError: r.last_error || null,
    deadLetteredAt: r.dead_lettered_at || null,
    lastClaimedAt: r.claimed_at || null,
    deliveredAt: r.delivered_at || null,
    replayedAt: r.replayed_at || null,
    replayedBy: r.replayed_by || null,
    createdAt: r.created_at
  }));
}

/**
 * Controlled replay of a dead-lettered outbox event.
 * - Atomically locks and claims the row (rejecting concurrent/already-delivered replays with 409).
 * - Re-runs `processOutboxEvent` (authoritative provider verification + idempotent redemption).
 * - Preserves previous `last_error` in audit history.
 *
 * @param {string} eventId
 * @param {{ adminId: string, email?: string }} adminActor
 * @param {{ processor?: (evt: any) => Promise<boolean> }} [deps]
 */
export async function replayDeadLetterEvent(eventId, adminActor, deps = {}) {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!eventId || !UUID_RE.test(String(eventId))) {
    const err = new Error('Invalid outbox event ID');
    // @ts-ignore
    err.status = 400;
    // @ts-ignore
    err.code = 'INVALID_EVENT_ID';
    throw err;
  }

  const pool = getPool();
  const claimed = await withTransaction('READ COMMITTED', async (client) => {
    const res = await client.query(
      `SELECT * FROM outbox_events WHERE event_id = $1 FOR UPDATE`,
      [eventId]
    );
    if (res.rows.length === 0) {
      const err = new Error('Dead-letter outbox event not found');
      // @ts-ignore
      err.status = 404;
      // @ts-ignore
      err.code = 'NOT_FOUND';
      throw err;
    }

    const row = res.rows[0];
    if (row.status !== 'DEAD_LETTERED' && row.status !== 'FAILED') {
      const err = new Error(`Outbox event is not eligible for replay (current status: ${row.status})`);
      // @ts-ignore
      err.status = 409;
      // @ts-ignore
      err.code = 'EVENT_NOT_REPLAYABLE';
      throw err;
    }

    const upd = await client.query(
      `UPDATE outbox_events
       SET status = 'PROCESSING',
           claimed_at = now(),
           lease_expires_at = now() + interval '2 minutes',
           worker_id = $2,
           replayed_at = now(),
           replayed_by = $3
       WHERE event_id = $1
       RETURNING *`,
      [eventId, `admin-replay-${adminActor.adminId}`, adminActor.adminId]
    );

    return { event: upd.rows[0], previousLastError: row.last_error || null };
  });

  const processor = deps.processor || processOutboxEvent;
  let replaySuccess = false;
  let replayError = null;

  try {
    replaySuccess = await processor(claimed.event);
  } catch (err) {
    replayError = sanitizeOutboxError(err) || 'Replay execution failed';
    replaySuccess = false;
  }

  if (replaySuccess) {
    await pool.query(
      `UPDATE outbox_events
       SET status = 'DELIVERED',
           delivered_at = now(),
           claimed_at = NULL,
           lease_expires_at = NULL,
           worker_id = NULL
       WHERE event_id = $1`,
      [eventId]
    );
  } else {
    await pool.query(
      `UPDATE outbox_events
       SET status = 'DEAD_LETTERED',
           attempts = attempts + 1,
           last_error = COALESCE($2, last_error),
           dead_lettered_at = COALESCE(dead_lettered_at, now()),
           claimed_at = NULL,
           lease_expires_at = NULL,
           worker_id = NULL
       WHERE event_id = $1`,
      [eventId, replayError]
    );
  }

  await logEvent(pool, {
    eventType: 'ADMIN_ACTION',
    severity: 'HIGH',
    actorType: 'ADMIN',
    actorId: adminActor.adminId,
    result: replaySuccess ? 'SUCCESS' : 'FAILURE',
    reason: 'outbox_dlq_replay',
    metadata: {
      outboxEventId: eventId,
      eventType: claimed.event.event_type,
      previousLastError: claimed.previousLastError,
      replayError
    }
  });

  return {
    replayed: replaySuccess,
    eventId,
    status: replaySuccess ? 'DELIVERED' : 'DEAD_LETTERED',
    previousLastError: claimed.previousLastError,
    ...(replayError ? { error: replayError } : {})
  };
}
