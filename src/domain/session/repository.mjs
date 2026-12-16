// @ts-check
import { getPool } from '../../persistence/connection.mjs';
import { getMachineSessionPolicy } from '../../config/session-policy.mjs';

/**
 * Fetch a session for renewal (locks the row)
 * @param {import('pg').PoolClient} client
 * @param {string} sessionId
 * @returns {Promise<any>}
 */
export async function getSessionForUpdate(client, sessionId) {
  const res = await client.query('SELECT * FROM sessions WHERE session_id = $1 FOR UPDATE', [sessionId]);
  return res.rows[0];
}

/**
 * Update session state on successful renewal
 * @param {import('pg').PoolClient} client
 * @param {string} sessionId
 * @returns {Promise<void>}
 */
export async function renewSessionInDb(client, sessionId) {
  const machinePolicy = getMachineSessionPolicy();
  await client.query(`
    UPDATE sessions 
    SET last_renewed_at = now(),
        renew_after = $1,
        expires_at = $2
    WHERE session_id = $3
  `, [machinePolicy.renewAfter, machinePolicy.expiresAt, sessionId]);
}

/**
 * Revoke a session
 * @param {import('pg').PoolClient} client
 * @param {string} sessionId
 * @returns {Promise<void>}
 */
export async function revokeSessionInDb(client, sessionId) {
  await client.query(`
    UPDATE sessions 
    SET status = 'REVOKED'
    WHERE session_id = $1
  `, [sessionId]);
}
