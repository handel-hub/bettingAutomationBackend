// @ts-check
import crypto from 'crypto';
import { getPool } from '../../persistence/connection.mjs';
import { withTransaction } from '../../persistence/transaction.mjs';
import { sha256 } from '../../crypto/hashing.mjs';
import { logEvent } from '../audit/service.mjs';

/**
 * Find machine by ID
 * @param {import('pg').PoolClient | import('pg').Pool} [client]
 * @param {string} machineId
 * @returns {Promise<any>}
 */
export async function findById(client, machineId) {
  const runner = client || getPool();
  const res = await runner.query('SELECT * FROM machines WHERE machine_id = $1', [machineId]);
  return res.rows[0] || null;
}

/**
 * Find machine by ID, installation ID, or hardware ID
 * @param {import('pg').PoolClient | import('pg').Pool} [client]
 * @param {string} identifier
 * @returns {Promise<any>}
 */
export async function findByIdOrInstallationId(client, identifier) {
  const runner = client || getPool();
  const res = await runner.query(
    "SELECT * FROM machines WHERE (machine_id::text = $1 OR installation_id = $1 OR descriptor->>'hardwareId' = $1)",
    [identifier]
  );
  return res.rows[0] || null;
}

/**
 * Find existing machine by installation ID and public key hex
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} installationId
 * @param {string} publicKeyHex
 * @returns {Promise<any>}
 */
export async function findByInstallationAndPublicKey(client, installationId, publicKeyHex) {
  const runner = client || getPool();
  const res = await runner.query(
    'SELECT * FROM machines WHERE installation_id = $1 AND public_key_hex = $2',
    [installationId, publicKeyHex]
  );
  return res.rows[0] || null;
}

/**
 * Find suspected clones:
 * - same installation_id with a different public_key_hex, OR
 * - same public_key_hex with a different installation_id
 * Returns conflicting machine metadata for explainable classification and security auditing.
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} installationId
 * @param {string} publicKeyHex
 * @returns {Promise<any[]>}
 */
export async function findClones(client, installationId, publicKeyHex) {
  const runner = client || getPool();
  const res = await runner.query(
    `SELECT machine_id, installation_id, public_key_hex, account_id, status, created_at
     FROM machines
     WHERE (installation_id = $1 AND public_key_hex != $2)
        OR (public_key_hex = $2 AND installation_id != $1)`,
    [installationId, publicKeyHex]
  );
  return res.rows;
}

/**
 * Classifies clone conflicts into deterministic, non-PII-leaking security metadata.
 * @param {any[]} clones
 * @param {string} installationId
 * @param {string} publicKeyHex
 * @param {string | null} [accountId]
 * @returns {{ conflictType: string, message: string, crossAccount: boolean, matchedMachineIds: string[], matchedStatuses: string[] }}
 */
export function classifyCloneConflict(clones, installationId, publicKeyHex, accountId = null) {
  const list = Array.isArray(clones) ? clones : [];
  const normKey = String(publicKeyHex || '').trim().toLowerCase();
  const hasInstallConflict = list.some(
    (c) => c.installation_id === installationId && String(c.public_key_hex || '').toLowerCase() !== normKey
  );
  const hasPubKeyConflict = list.some(
    (c) => String(c.public_key_hex || '').toLowerCase() === normKey && c.installation_id !== installationId
  );

  let conflictType = 'CLONE_SUSPECTED';
  let message = 'CLONE_SUSPECTED: Conflicting cryptographic machine identity detected.';
  if (hasInstallConflict && hasPubKeyConflict) {
    conflictType = 'DUAL_IDENTITY_KEY_CONFLICT';
    message = 'CLONE_SUSPECTED: Conflicting installation ID and public key bindings detected.';
  } else if (hasInstallConflict) {
    conflictType = 'INSTALLATION_KEY_CONFLICT';
    message = 'CLONE_SUSPECTED: This installation identifier is already bound to a different cryptographic public key.';
  } else if (hasPubKeyConflict) {
    conflictType = 'PUBLIC_KEY_INSTALLATION_CONFLICT';
    message = 'CLONE_SUSPECTED: This cryptographic public key is already bound to a different workstation installation.';
  }

  const crossAccount = Boolean(accountId && list.some((c) => c.account_id && c.account_id !== accountId));
  return {
    conflictType,
    message,
    crossAccount,
    matchedMachineIds: list.map((c) => c.machine_id).filter(Boolean),
    matchedStatuses: [...new Set(list.map((c) => c.status).filter(Boolean))],
  };
}

/**
 * Count active machines for an account
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} accountId
 * @returns {Promise<number>}
 */
export async function countActiveByAccount(client, accountId) {
  const runner = client || getPool();
  const res = await runner.query(
    "SELECT COUNT(*) FROM machines WHERE account_id = $1 AND status != 'REVOKED'",
    [accountId]
  );
  return Number(res.rows[0]?.count || 0);
}

/**
 * Insert a newly registered machine
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {{ installationId: string, accountId: string | null, publicKeyHex: string, descriptor: any }} params
 * @returns {Promise<any>}
 */
export async function createMachine(client, { installationId, accountId, publicKeyHex, descriptor }) {
  const runner = client || getPool();
  const res = await runner.query(`
    INSERT INTO machines (installation_id, account_id, public_key_hex, descriptor, status, machine_generation)
    VALUES ($1, $2, $3, $4, 'REGISTERED', 1)
    RETURNING *
  `, [installationId, accountId, publicKeyHex, JSON.stringify(descriptor || {})]);
  return res.rows[0];
}

/**
 * Bind an unbound active machine to an authenticated account without altering its identity or status.
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} machineId
 * @param {string} accountId
 * @param {any} descriptor
 * @returns {Promise<any>}
 */
export async function bindExistingMachineAccount(client, machineId, accountId, descriptor) {
  const runner = client || getPool();
  const res = await runner.query(`
    UPDATE machines
    SET account_id = $1,
        descriptor = $2,
        updated_at = now()
    WHERE machine_id = $3
      AND account_id IS NULL
      AND status IN ('REGISTERED', 'VERIFIED')
    RETURNING *
  `, [accountId, JSON.stringify(descriptor || {}), machineId]);
  return res.rows[0] || null;
}

/**
 * Update machine status (e.g. REVOKED, REGISTERED)
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} machineId
 * @param {string} status
 * @returns {Promise<void>}
 */
export async function updateStatus(client, machineId, status) {
  const runner = client || getPool();
  await runner.query('UPDATE machines SET status = $1 WHERE machine_id = $2', [status, machineId]);
}

/**
 * Insert initial machine session state
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} accountId
 * @param {string} machineId
 * @returns {Promise<void>}
 */
export async function createSessionState(client, accountId, machineId) {
  const runner = client || getPool();
  await runner.query(`
    INSERT INTO machine_session_states (account_id, machine_id, session_generation, authorization_revision, machine_generation)
    VALUES ($1, $2, 1, 1, 1)
    ON CONFLICT (account_id, machine_id) DO NOTHING
  `, [accountId, machineId]);
}

/**
 * Revokes a batch of machines along with their active sessions and authorizations,
 * and increments machine/session generations.
 * @param {import('pg').PoolClient | import('pg').Pool} runner
 * @param {string[]} machineIds
 * @returns {Promise<void>}
 */
async function revokeMachinesBatch(runner, machineIds) {
  if (!machineIds || machineIds.length === 0) return;

  await runner.query(`
    UPDATE machines
    SET status = 'REVOKED', revoked_at = now()
    WHERE machine_id = ANY($1::uuid[])
  `, [machineIds]);

  await runner.query(`
    UPDATE sessions
    SET status = 'REVOKED', updated_at = now()
    WHERE machine_id = ANY($1::uuid[]) AND status = 'AUTHENTICATED'
  `, [machineIds]);

  await runner.query(`
    UPDATE authorizations
    SET status = 'REVOKED', updated_at = now()
    WHERE session_id IN (SELECT session_id FROM sessions WHERE machine_id = ANY($1::uuid[]))
      AND status = 'VALID'
  `, [machineIds]);

  await runner.query(`
    UPDATE machine_session_states
    SET session_generation = session_generation + 1,
        machine_generation = machine_generation + 1,
        updated_at = now()
    WHERE machine_id = ANY($1::uuid[])
  `, [machineIds]);
}

/**
 * Enforces account seat limits with dormancy-only reclamation (no silent FIFO eviction of active devices).
 * If the account is at or above capacity:
 * 1. Reclaims eligible inactive/dormant/logged-out machines ONLY if doing so frees enough capacity
 *    to admit the new workstation cleanly.
 * 2. Never silently evicts active machines with unexpired sessions/authorizations or recent activity.
 * 3. Returns allowed=false when no eligible dormant seats can satisfy maxMachines.
 *
 * @param {import('pg').PoolClient | import('pg').Pool} client
 * @param {string} accountId
 * @param {number} maxMachines
 * @param {string | null} [excludeMachineId]
 * @param {string} [dormancyInterval='1 hour']
 * @returns {Promise<{ allowed: boolean, activeCount: number, reclaimedCount: number, evictedMachineIds: string[] }>}
 */
export async function enforceSeatLimitWithDormancyReclamation(
  client,
  accountId,
  maxMachines,
  excludeMachineId = null,
  dormancyInterval = '1 hour'
) {
  const runner = client || getPool();

  const countRes = await runner.query(
    `SELECT count(*)::int as count
     FROM machines
     WHERE account_id = $1
       AND status != 'REVOKED'
       AND ($2::uuid IS NULL OR machine_id != $2)`,
    [accountId, excludeMachineId]
  );
  let activeCount = Number(countRes.rows[0]?.count || 0);

  if (activeCount < maxMachines) {
    return { allowed: true, activeCount, reclaimedCount: 0, evictedMachineIds: [] };
  }

  const excess = activeCount - maxMachines + 1;

  // Reclaim ONLY eligible dormant or explicitly logged-out seats (never active seats)
  const dormantRes = await runner.query(`
    SELECT m.machine_id
    FROM machines m
    WHERE m.account_id = $1
      AND m.status != 'REVOKED'
      AND ($2::uuid IS NULL OR m.machine_id != $2)
      AND NOT EXISTS (
        SELECT 1 FROM sessions s
        WHERE s.machine_id = m.machine_id
          AND s.status = 'AUTHENTICATED'
          AND s.expires_at > now()
      )
      AND NOT EXISTS (
        SELECT 1 FROM authorizations a
        JOIN sessions s ON s.session_id = a.session_id
        WHERE s.machine_id = m.machine_id
          AND a.status = 'VALID'
          AND a.expires_at > now()
      )
      AND (
        COALESCE(m.last_verified_at, m.updated_at, m.created_at) < now() - ($3::interval)
        OR (
          SELECT s.status FROM sessions s
          WHERE s.machine_id = m.machine_id
          ORDER BY s.created_at DESC
          LIMIT 1
        ) = 'LOGGED_OUT'
      )
    ORDER BY COALESCE(m.last_verified_at, m.updated_at, m.created_at) ASC, m.machine_id ASC
    LIMIT $4
  `, [accountId, excludeMachineId, dormancyInterval, excess]);

  const machinesToRevoke = dormantRes.rows.map(r => r.machine_id);
  if (machinesToRevoke.length < excess) {
    return {
      allowed: false,
      activeCount,
      reclaimedCount: 0,
      evictedMachineIds: []
    };
  }

  await revokeMachinesBatch(runner, machinesToRevoke);
  activeCount -= machinesToRevoke.length;

  return {
    allowed: activeCount < maxMachines,
    activeCount,
    reclaimedCount: machinesToRevoke.length,
    evictedMachineIds: machinesToRevoke
  };
}

/**
 * List machines registered for an account with live session status
 * @param {import('pg').PoolClient | import('pg').Pool} [client]
 * @param {string} accountId
 * @returns {Promise<any[]>}
 */
export async function listMachinesByAccount(client, accountId) {
  const runner = client || getPool();
  const res = await runner.query(`
    SELECT m.machine_id, m.installation_id, m.status, m.descriptor, m.created_at, m.updated_at, m.last_verified_at,
           EXISTS(
             SELECT 1 FROM sessions s 
             WHERE s.machine_id = m.machine_id 
               AND s.status = 'AUTHENTICATED' 
               AND s.expires_at > now()
           ) as has_active_session
    FROM machines m
    WHERE m.account_id = $1 AND m.status != 'REVOKED'
    ORDER BY m.created_at DESC
  `, [accountId]);
  return res.rows;
}

/**
 * Revoke a machine and its active sessions, authorizations, generation state, and WebSocket connections.
 * Enforces ownership at the database level and rejects missing or foreign machines with 404 MACHINE_NOT_FOUND.
 * Repeat deactivation on an already-revoked machine owned by the same account is idempotent.
 * @param {import('pg').PoolClient | import('pg').Pool | null} [client]
 * @param {string} machineId
 * @param {string | null} [accountId]
 * @returns {Promise<{ revoked: true, alreadyRevoked: boolean, machineId: string, status: 'REVOKED' }>}
 */
export async function revokeMachine(client, machineId, accountId = null) {
  const cleanMachineId = typeof machineId === 'string' ? machineId.trim() : '';
  if (!UUID_REGEX.test(cleanMachineId)) {
    const err = /** @type {any} */ (new Error('Invalid machine identifier format'));
    err.status = 400;
    err.code = 'VALIDATION_ERROR';
    throw err;
  }

  const runInsideTx = async (runner) => {
    const updRes = await runner.query(`
      UPDATE machines 
      SET status = 'REVOKED',
          revoked_at = COALESCE(revoked_at, now()),
          updated_at = now()
      WHERE machine_id = $1
        AND ($2::uuid IS NULL OR account_id = $2)
        AND status != 'REVOKED'
      RETURNING machine_id, account_id
    `, [cleanMachineId, accountId || null]);

    if (updRes.rows.length === 0) {
      const ownedRes = await runner.query(`
        SELECT machine_id, account_id, status
        FROM machines
        WHERE machine_id = $1
          AND ($2::uuid IS NULL OR account_id = $2)
        LIMIT 1
      `, [cleanMachineId, accountId || null]);

      if (ownedRes.rows.length === 0) {
        const err = /** @type {any} */ (new Error('Machine not found'));
        err.status = 404;
        err.code = 'MACHINE_NOT_FOUND';
        throw err;
      }

      // Already REVOKED and owned by this account: ensure no lingering sessions/authorizations remain, idempotently
      await runner.query(`
        UPDATE authorizations
        SET status = 'REVOKED', updated_at = now()
        WHERE session_id IN (SELECT session_id FROM sessions WHERE machine_id = $1)
          AND status = 'VALID'
      `, [cleanMachineId]);

      await runner.query(`
        UPDATE sessions
        SET status = 'REVOKED'
        WHERE machine_id = $1 AND status = 'AUTHENTICATED'
      `, [cleanMachineId]);

      return { revoked: true, alreadyRevoked: true, machineId: cleanMachineId, status: /** @type {const} */ ('REVOKED') };
    }

    const resolvedAccountId = updRes.rows[0].account_id || accountId || null;

    await runner.query(`
      UPDATE authorizations
      SET status = 'REVOKED', updated_at = now()
      WHERE session_id IN (SELECT session_id FROM sessions WHERE machine_id = $1)
        AND status = 'VALID'
    `, [cleanMachineId]);

    await runner.query(`
      UPDATE sessions
      SET status = 'REVOKED'
      WHERE machine_id = $1 AND status = 'AUTHENTICATED'
    `, [cleanMachineId]);

    await runner.query(`
      UPDATE machine_session_states
      SET session_generation = session_generation + 1,
          machine_generation = machine_generation + 1,
          updated_at = now()
      WHERE machine_id = $1
    `, [cleanMachineId]);

    await runner.query(`
      INSERT INTO outbox_events (event_type, payload, idempotency_key)
      VALUES ('REVOCATION_NOTICE', $1, $2)
      ON CONFLICT (idempotency_key) DO NOTHING
    `, [
      JSON.stringify({
        scope: 'MACHINE',
        targetId: cleanMachineId,
        accountId: resolvedAccountId,
        reason: 'operator_machine_revoked'
      }),
      `rev-machine-${cleanMachineId}-${Date.now()}`
    ]);

    await logEvent(runner, {
      ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
      machineId: cleanMachineId,
      eventType: 'MACHINE_REVOKED',
      severity: 'MEDIUM',
      actorType: resolvedAccountId ? 'USER' : 'SYSTEM',
      ...(resolvedAccountId ? { actorId: resolvedAccountId } : {}),
      result: 'SUCCESS',
      reason: 'operator_machine_revoked'
    });

    return { revoked: true, alreadyRevoked: false, machineId: cleanMachineId, status: /** @type {const} */ ('REVOKED') };
  };

  const result = client
    ? await runInsideTx(client)
    : await withTransaction('READ COMMITTED', runInsideTx);

  if (!result.alreadyRevoked) {
    try {
      const { closeWebSocketsForTarget } = await import('../../websocket/server.mjs');
      closeWebSocketsForTarget({ machineId: cleanMachineId });
    } catch {
      // Non-fatal if WebSocket server not running
    }
  }

  return result;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sanitizeDescriptorForRecovery(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return {};
  const safe = {};
  if (typeof descriptor.hostname === 'string') safe.hostname = descriptor.hostname;
  if (typeof descriptor.deviceName === 'string') safe.deviceName = descriptor.deviceName;
  if (typeof descriptor.platform === 'string') safe.platform = descriptor.platform;
  if (typeof descriptor.arch === 'string') safe.arch = descriptor.arch;
  return safe;
}

/**
 * List minimal sanitized machine metadata for seat recovery.
 * @param {import('pg').PoolClient | import('pg').Pool | null} client
 * @param {string} accountId
 * @param {string | null} [requestingMachineId]
 */
export async function listMachinesForSeatRecovery(client, accountId, requestingMachineId = null) {
  const runner = client || getPool();
  const res = await runner.query(`
    SELECT m.machine_id, m.installation_id, m.status, m.descriptor, m.created_at, m.updated_at, m.last_verified_at,
           EXISTS(
             SELECT 1 FROM sessions s
             WHERE s.machine_id = m.machine_id
               AND s.status = 'AUTHENTICATED'
               AND s.expires_at > now()
           ) AS has_active_session
    FROM machines m
    WHERE m.account_id = $1 AND m.status != 'REVOKED'
    ORDER BY m.created_at DESC
  `, [accountId]);

  return res.rows.map((row) => ({
    machine_id: row.machine_id,
    installation_id: row.installation_id,
    status: row.status,
    descriptor: sanitizeDescriptorForRecovery(row.descriptor),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_verified_at: row.last_verified_at,
    has_active_session: Boolean(row.has_active_session),
    isCurrent: Boolean(
      requestingMachineId &&
      (row.machine_id === requestingMachineId || row.installation_id === requestingMachineId)
    )
  }));
}

/**
 * Issues a short-lived, single-use, account-bound token strictly scoped to seat recovery.
 * @param {import('pg').PoolClient | import('pg').Pool | null} client
 * @param {{ accountId: string, requestingMachineId?: string | null, ttlSeconds?: number }} params
 */
export async function createSeatRecoveryToken(client, { accountId, requestingMachineId = null, ttlSeconds = 600 }) {
  const runner = client || getPool();
  const safeTtl = Math.max(60, Math.min(900, Math.floor(Number(ttlSeconds) || 600)));
  const rawToken = `sr_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + safeTtl * 1000);

  await runner.query(
    `UPDATE seat_recovery_tokens
     SET revoked_at = now()
     WHERE account_id = $1
       AND consumed_at IS NULL
       AND revoked_at IS NULL
       AND ($2::uuid IS NULL OR requesting_machine_id = $2)`,
    [accountId, requestingMachineId || null]
  );

  await runner.query(
    `INSERT INTO seat_recovery_tokens (token_hash, account_id, requesting_machine_id, scope, expires_at)
     VALUES ($1, $2, $3, 'SEAT_RECOVERY', $4)`,
    [tokenHash, accountId, requestingMachineId || null, expiresAt]
  );

  return { token: rawToken, expiresAt };
}

/**
 * Validates an unconsumed seat recovery token without marking it consumed (for machine listing).
 * @param {string} rawToken
 */
export async function validateSeatRecoveryToken(rawToken) {
  if (!rawToken || typeof rawToken !== 'string' || !rawToken.startsWith('sr_')) {
    const err = /** @type {any} */ (new Error('Invalid or missing seat recovery token'));
    err.status = 401;
    err.code = 'SEAT_RECOVERY_TOKEN_INVALID';
    throw err;
  }

  const tokenHash = sha256(rawToken.trim());
  const pool = getPool();
  const res = await pool.query(
    `SELECT t.token_id, t.account_id, t.requesting_machine_id, t.scope, t.expires_at, t.consumed_at, t.revoked_at,
            a.status AS account_status
     FROM seat_recovery_tokens t
     JOIN accounts a ON a.account_id = t.account_id
     WHERE t.token_hash = $1
     LIMIT 1`,
    [tokenHash]
  );

  if (res.rows.length === 0) {
    const err = /** @type {any} */ (new Error('Seat recovery token not found'));
    err.status = 401;
    err.code = 'SEAT_RECOVERY_TOKEN_INVALID';
    throw err;
  }

  const row = res.rows[0];
  if (row.revoked_at) {
    const err = /** @type {any} */ (new Error('Seat recovery token has been revoked'));
    err.status = 401;
    err.code = 'SEAT_RECOVERY_TOKEN_REVOKED';
    throw err;
  }
  if (row.consumed_at) {
    const err = /** @type {any} */ (new Error('Seat recovery token has already been used'));
    err.status = 401;
    err.code = 'SEAT_RECOVERY_TOKEN_CONSUMED';
    throw err;
  }
  if (!row.expires_at || new Date(row.expires_at) <= new Date()) {
    const err = /** @type {any} */ (new Error('Seat recovery token has expired'));
    err.status = 401;
    err.code = 'SEAT_RECOVERY_TOKEN_EXPIRED';
    throw err;
  }
  if (row.account_status !== 'ACTIVE' || row.scope !== 'SEAT_RECOVERY') {
    const err = /** @type {any} */ (new Error('Seat recovery token is not authorized'));
    err.status = 403;
    err.code = 'UNAUTHORIZED';
    throw err;
  }

  return row;
}

/**
 * Atomically validates and consumes a single-use seat recovery token to deactivate one
 * non-current workstation belonging to the same account.
 * @param {string} rawToken
 * @param {string} targetMachineId
 */
export async function consumeAndRevokeSeatRecoveryTarget(rawToken, targetMachineId) {
  if (!rawToken || typeof rawToken !== 'string' || !rawToken.startsWith('sr_')) {
    const err = /** @type {any} */ (new Error('Invalid or missing seat recovery token'));
    err.status = 401;
    err.code = 'SEAT_RECOVERY_TOKEN_INVALID';
    throw err;
  }
  const cleanTarget = String(targetMachineId || '').trim();
  if (!cleanTarget || cleanTarget.length > 255) {
    const err = /** @type {any} */ (new Error('A valid target machine identifier is required'));
    err.status = 400;
    err.code = 'INVALID_MACHINE_ID';
    throw err;
  }

  const tokenHash = sha256(rawToken.trim());
  const txOutcome = await withTransaction('SERIALIZABLE', async (client) => {
    const res = await client.query(
      `SELECT t.token_id, t.account_id, t.requesting_machine_id, t.scope, t.expires_at, t.consumed_at, t.revoked_at,
              a.status AS account_status
       FROM seat_recovery_tokens t
       JOIN accounts a ON a.account_id = t.account_id
       WHERE t.token_hash = $1
       FOR UPDATE OF t`,
      [tokenHash]
    );

    if (res.rows.length === 0) {
      const err = /** @type {any} */ (new Error('Seat recovery token not found'));
      err.status = 401;
      err.code = 'SEAT_RECOVERY_TOKEN_INVALID';
      throw err;
    }

    const tok = res.rows[0];
    if (tok.revoked_at) {
      const err = /** @type {any} */ (new Error('Seat recovery token has been revoked'));
      err.status = 401;
      err.code = 'SEAT_RECOVERY_TOKEN_REVOKED';
      throw err;
    }
    if (tok.consumed_at) {
      const err = /** @type {any} */ (new Error('Seat recovery token has already been used'));
      err.status = 401;
      err.code = 'SEAT_RECOVERY_TOKEN_CONSUMED';
      throw err;
    }
    if (!tok.expires_at || new Date(tok.expires_at) <= new Date()) {
      const err = /** @type {any} */ (new Error('Seat recovery token has expired'));
      err.status = 401;
      err.code = 'SEAT_RECOVERY_TOKEN_EXPIRED';
      throw err;
    }
    if (tok.account_status !== 'ACTIVE' || tok.scope !== 'SEAT_RECOVERY') {
      const err = /** @type {any} */ (new Error('Seat recovery token is not authorized'));
      err.status = 403;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    if (tok.requesting_machine_id) {
      const reqMachRes = await client.query(
        `SELECT machine_id, installation_id
         FROM machines
         WHERE machine_id = $1
         LIMIT 1`,
        [tok.requesting_machine_id]
      );
      const reqMach = reqMachRes.rows[0];
      if (
        tok.requesting_machine_id === cleanTarget ||
        (reqMach && (reqMach.machine_id === cleanTarget || reqMach.installation_id === cleanTarget))
      ) {
        const err = /** @type {any} */ (new Error('Cannot deactivate the current workstation from seat recovery'));
        err.status = 403;
        err.code = 'CURRENT_MACHINE_PROTECTED';
        throw err;
      }
    }

    const machRes = await client.query(
      `SELECT machine_id, installation_id, account_id, status
       FROM machines
       WHERE account_id = $1
         AND (machine_id::text = $2 OR installation_id = $2)
       LIMIT 1
       FOR UPDATE`,
      [tok.account_id, cleanTarget]
    );

    if (machRes.rows.length === 0) {
      const err = /** @type {any} */ (new Error('Target workstation was not found on this account'));
      err.status = 404;
      err.code = 'MACHINE_NOT_FOUND';
      throw err;
    }

    const target = machRes.rows[0];

    if (target.status === 'REVOKED') {
      const err = /** @type {any} */ (new Error('Workstation is already deactivated'));
      err.status = 409;
      err.code = 'MACHINE_ALREADY_DEACTIVATED';
      throw err;
    }

    await client.query(
      `UPDATE seat_recovery_tokens SET consumed_at = now() WHERE token_id = $1`,
      [tok.token_id]
    );

    await revokeMachine(client, target.machine_id, tok.account_id);

    return {
      machineId: target.machine_id,
      accountId: tok.account_id
    };
  });

  try {
    const { closeWebSocketsForTarget } = await import('../../websocket/server.mjs');
    closeWebSocketsForTarget({ machineId: txOutcome.machineId });
  } catch {}

  return {
    success: true,
    machineId: txOutcome.machineId,
    status: 'REVOKED'
  };
}

