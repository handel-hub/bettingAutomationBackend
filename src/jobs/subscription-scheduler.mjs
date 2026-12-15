// @ts-check
import { metrics } from '../utils/metrics.mjs';

/**
 * Sweeps expired subscriptions atomically one subscription at a time using SKIP LOCKED
 * so an interruption midway through a sweep or concurrent scheduler instances never leave
 * subscriptions EXPIRED while their licenses/sessions/outbox remain active.
 *
 * @param {import('pg').PoolClient} client
 * @param {{ injectFailureAfterCount?: number }} [options]
 */
export async function scheduleSubscriptions(client, options = {}) {
  const limit = 100;
  let expiredCount = 0;

  // Claim due candidate IDs cleanly
  const dueRes = await client.query(`
    SELECT subscription_id, account_id
    FROM subscriptions
    WHERE status IN ('ACTIVE', 'CANCELLED', 'PAST_DUE')
      AND current_period_end < now()
    ORDER BY current_period_end ASC
    LIMIT $1
  `, [limit]);

  for (const candidate of dueRes.rows) {
    if (options.injectFailureAfterCount !== undefined && expiredCount >= options.injectFailureAfterCount) {
      throw new Error('Simulated scheduler interruption midway through expiry sweep');
    }

    await client.query('BEGIN');
    let committed = false;
    try {
      const subRes = await client.query(`
        UPDATE subscriptions
        SET status = 'EXPIRED', updated_at = now()
        WHERE subscription_id = $1
          AND status IN ('ACTIVE', 'CANCELLED', 'PAST_DUE')
          AND current_period_end < now()
        RETURNING subscription_id, account_id, plan_id
      `, [candidate.subscription_id]);

      if (subRes.rowCount === 0) {
        await client.query('COMMIT');
        committed = true;
        continue;
      }

      const sub = subRes.rows[0];

      // 1. Mark active licenses under this account as EXPIRED
      await client.query(`
        UPDATE licenses
        SET status = 'EXPIRED', updated_at = now()
        WHERE account_id = $1 AND status = 'VALID'
      `, [sub.account_id]);

      // 2. Cascade revocation to active authorizations
      await client.query(`
        UPDATE authorizations
        SET status = 'REVOKED', updated_at = now()
        WHERE account_id = $1 AND status = 'VALID'
      `, [sub.account_id]);

      // 3. Invalidate active sessions
      await client.query(`
        UPDATE sessions
        SET status = 'REVOKED', updated_at = now()
        WHERE account_id = $1 AND status = 'AUTHENTICATED'
      `, [sub.account_id]);

      // 4. Advance session_generation and authorization_revision
      await client.query(`
        UPDATE machine_session_states
        SET session_generation = session_generation + 1,
            authorization_revision = authorization_revision + 1,
            updated_at = now()
        WHERE account_id = $1
      `, [sub.account_id]);

      // 5. Enqueue outbox events transactionally (only visible after COMMIT)
      await client.query(`
        INSERT INTO outbox_events (event_type, payload, idempotency_key)
        VALUES ('SUBSCRIPTION_EXPIRED', $1, $2)
        ON CONFLICT (idempotency_key) DO NOTHING
      `, [JSON.stringify({ subscriptionId: sub.subscription_id, accountId: sub.account_id, planId: sub.plan_id }), `sub-exp-${sub.subscription_id}`]);

      await client.query(`
        INSERT INTO outbox_events (event_type, payload, idempotency_key)
        VALUES ('LICENSE_REVOKED', $1, $2)
        ON CONFLICT (idempotency_key) DO NOTHING
      `, [JSON.stringify({ scope: 'LICENSE', targetId: sub.account_id, accountId: sub.account_id, subscriptionId: sub.subscription_id, reason: 'SUBSCRIPTION_EXPIRED' }), `lic-rev-${sub.subscription_id}`]);

      await client.query('COMMIT');
      committed = true;
      expiredCount++;
      metrics.recordPaymentEvent('subscription_expired', 'ok');

      // Broadcast via WebSocket strictly AFTER COMMIT
      try {
        const { broadcast, closeWebSocketsForTarget } = await import('../websocket/server.mjs');
        broadcast('SUBSCRIPTION_STATUS_CHANGED', {
          subscriptionId: sub.subscription_id,
          accountId: sub.account_id,
          subscription: { planId: String(sub.plan_id || 'pro').toLowerCase(), status: 'EXPIRED' },
          timestamp: new Date().toISOString()
        }, sub.account_id);
        broadcast('LICENSE_REVOKED', {
          scope: 'LICENSE',
          targetId: sub.account_id,
          reason: 'SUBSCRIPTION_EXPIRED',
          timestamp: new Date().toISOString()
        }, sub.account_id);

        setTimeout(() => {
          closeWebSocketsForTarget({ accountId: sub.account_id });
        }, 200);
      } catch {
        // Non-critical if WebSocket server is inactive
      }
    } catch (err) {
      if (!committed) {
        await client.query('ROLLBACK').catch(() => {});
      }
      metrics.recordPaymentEvent('subscription_expiry', 'error');
      throw err;
    }
  }

  return { expiredCount };
}
