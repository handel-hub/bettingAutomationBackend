// @ts-check
import { getPool } from '../persistence/connection.mjs';
import { withTransaction } from '../persistence/transaction.mjs';
import { logEvent } from '../domain/audit/service.mjs';
import { rootLogger } from '../utils/Logger.mjs';

const purgeLogger = rootLogger.child({ component: 'AccountDeletionPurge' });

/**
 * Purge accounts whose 14-day pending deletion grace period has matured.
 * Processes each account in its own transaction so one failure never blocks other eligible accounts.
 * Preserves financial & security audit records via non-destructive PII anonymization and revocation.
 * @param {Object} [options]
 * @param {Date | string} [options.now]
 * @param {number} [options.limit]
 * @param {(accountId: string, tx: import('pg').PoolClient) => Promise<void>} [options.beforeAccountPurgeHook] - Test seam to simulate isolated per-account failure
 * @returns {Promise<{ scanned: number, purged: number, skipped: number, failed: number, purgedAccountIds: string[], failedAccountIds: string[] }>}
 */
export async function purgeExpiredAccountDeletions(options = {}) {
  const effectiveNow = options.now instanceof Date
    ? options.now
    : new Date(options.now || Date.now());
  const limit = Math.max(1, Math.min(200, Number(options.limit || 50)));
  const pool = getPool();

  const candidateRes = await pool.query(
    `SELECT a.account_id
     FROM accounts a
     JOIN operator_settings s ON s.account_id = a.account_id
     WHERE (a.status = 'PENDING_DELETION' OR s.account_status = 'PENDING_DELETION')
       AND a.status != 'DELETED'
       AND s.deletion_scheduled_at IS NOT NULL
       AND s.deletion_scheduled_at <= $1
     ORDER BY s.deletion_scheduled_at ASC
     LIMIT $2`,
    [effectiveNow.toISOString(), limit]
  );

  let purged = 0;
  let skipped = 0;
  let failed = 0;
  const purgedAccountIds = [];
  const failedAccountIds = [];

  for (const row of candidateRes.rows) {
    const accountId = row.account_id;
    try {
      const outcome = await withTransaction('READ COMMITTED', async (client) => {
        const lockedRes = await client.query(
          `SELECT a.account_id, a.status, s.account_status, s.deletion_scheduled_at
           FROM accounts a
           LEFT JOIN operator_settings s ON s.account_id = a.account_id
           WHERE a.account_id = $1
           FOR UPDATE OF a`,
          [accountId]
        );

        const current = lockedRes.rows[0];
        if (!current) {
          return { status: 'skipped' };
        }

        const scheduledAt = current.deletion_scheduled_at ? new Date(current.deletion_scheduled_at) : null;
        const stillEligible =
          current.status !== 'DELETED' &&
          current.status === 'PENDING_DELETION' &&
          current.account_status === 'PENDING_DELETION' &&
          Boolean(scheduledAt && Number.isFinite(scheduledAt.getTime()) && scheduledAt <= effectiveNow);

        if (!stillEligible) {
          return { status: 'skipped' };
        }

        if (typeof options.beforeAccountPurgeHook === 'function') {
          await options.beforeAccountPurgeHook(accountId, client);
        }

        // Anonymize PII while retaining account_id for immutable financial & audit foreign keys
        const anonymizedEmail = `deleted-${accountId}@deleted.invalid`;
        await client.query(
          `UPDATE accounts
           SET status = 'DELETED',
               email = $2,
               credentials_hash = '!DELETED!',
               lockout_count = 0,
               lockout_expires_at = NULL,
               updated_at = now()
           WHERE account_id = $1`,
          [accountId, anonymizedEmail]
        );

        await client.query(
          `UPDATE operator_settings
           SET account_status = 'DELETED',
               name = 'Deleted User',
               pending_email = NULL,
               avatar_url = NULL,
               updated_at = now()
           WHERE account_id = $1`,
          [accountId]
        );

        // Revoke active sessions, authorizations, machines, and licenses
        await client.query(
          `UPDATE authorizations
           SET status = 'REVOKED', updated_at = now()
           WHERE session_id IN (SELECT session_id FROM sessions WHERE account_id = $1)
             AND status = 'VALID'`,
          [accountId]
        );

        await client.query(
          `UPDATE sessions
           SET status = 'REVOKED'
           WHERE account_id = $1 AND status IN ('AUTHENTICATED', 'PARTIAL')`,
          [accountId]
        );

        await client.query(
          `UPDATE machines
           SET status = 'REVOKED', revoked_at = COALESCE(revoked_at, now()), updated_at = now()
           WHERE account_id = $1 AND status != 'REVOKED'`,
          [accountId]
        );

        await client.query(
          `UPDATE licenses
           SET status = 'REVOKED', updated_at = now()
           WHERE account_id = $1 AND status != 'REVOKED'`,
          [accountId]
        );

        // Remove ephemeral non-financial PII records
        await client.query('DELETE FROM email_otps WHERE account_id = $1', [accountId]);
        await client.query('DELETE FROM notifications WHERE account_id = $1', [accountId]);
        await client.query('DELETE FROM seat_recovery_tokens WHERE account_id = $1', [accountId]);

        await logEvent(client, {
          accountId,
          eventType: 'ACCOUNT_DELETED',
          severity: 'HIGH',
          actorType: 'SYSTEM',
          result: 'SUCCESS',
          reason: 'grace_period_matured',
          metadata: {
            scheduledAt: scheduledAt ? scheduledAt.toISOString() : null,
            retentionMode: 'anonymized_in_place',
          },
        });

        return { status: 'purged' };
      });

      if (outcome.status === 'purged') {
        purged += 1;
        purgedAccountIds.push(accountId);
        try {
          const { closeWebSocketsForTarget } = await import('../websocket/server.mjs');
          closeWebSocketsForTarget({ accountId });
        } catch {
          // Non-fatal outside HTTP server runtime
        }
        purgeLogger.info({ event: 'account_deletion_purged', accountId }, 'Purged matured pending-deletion account');
      } else {
        skipped += 1;
      }
    } catch (err) {
      failed += 1;
      failedAccountIds.push(accountId);
      purgeLogger.error(
        { event: 'account_deletion_purge_failed', accountId, errCode: err?.code, errMessage: err?.message },
        `Failed to purge pending-deletion account: ${err?.message || 'unknown error'}`
      );
    }
  }

  return {
    scanned: candidateRes.rows.length,
    purged,
    skipped,
    failed,
    purgedAccountIds,
    failedAccountIds,
  };
}
