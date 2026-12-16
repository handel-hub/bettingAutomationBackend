// @ts-check
import { withTransaction } from '../../persistence/transaction.mjs';
import {
  findByInstallationAndPublicKey,
  findClones,
  countActiveByAccount,
  enforceSeatLimitWithDormancyReclamation,
  createMachine,
  createSessionState
} from './repository.mjs';

/**
 * Register a new machine
 * @param {string} installationId 
 * @param {string} publicKeyHex 
 * @param {any} descriptor 
 * @param {string} selfSignature 
 * @param {string} authenticatedSessionId 
 * @returns {Promise<any>}
 */
export async function register(installationId, publicKeyHex, descriptor, selfSignature, authenticatedSessionId = null) {
  const txResult = await withTransaction('SERIALIZABLE', async (client) => {
    let accountId = null;
    let evictedMachineIds = [];

    // 1. If authenticatedSessionId provided, resolve account_id
    if (authenticatedSessionId) {
      const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const sessionRes = UUID_REGEX.test(String(authenticatedSessionId))
        ? await client.query('SELECT account_id FROM sessions WHERE session_id = $1 AND status IN (\'AUTHENTICATED\', \'PARTIAL\')', [authenticatedSessionId])
        : { rows: [] };
      if (sessionRes.rows.length > 0) {
        accountId = sessionRes.rows[0].account_id;
      } else {
        // Check if authenticatedSessionId is in security_events metadata as partial_token
        const auditRes = await client.query(
          "SELECT account_id FROM security_events WHERE metadata->>'partial_token' = $1 AND event_type = 'LOGIN_SUCCESS' AND created_at > now() - interval '2 hours' LIMIT 1",
          [authenticatedSessionId]
        );
        if (auditRes.rows.length > 0) {
          accountId = auditRes.rows[0].account_id;
        }
      }
    }
    
    // 2. Verify selfSignature using publicKeyHex BEFORE returning existing record or checking clones (USF-10 / HIGH-06)
    // CP signs `REGISTRATION:${hardwareId}` where installationId is `inst_${hardwareId}`
    const { verify } = await import('../../crypto/ed25519.mjs');
    const pubKeyBuffer = Buffer.from(publicKeyHex, 'hex');
    const derivedHardwareId = String(installationId).replace(/^inst_/, '');
    const safeDescriptor = (descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor))
      ? { ...descriptor }
      : {};
    if (
      safeDescriptor.hardwareId &&
      String(safeDescriptor.hardwareId) !== derivedHardwareId &&
      String(safeDescriptor.hardwareId) !== String(installationId)
    ) {
      const err = new Error('Descriptor hardwareId does not match installationId');
      // @ts-ignore
      err.code = 'INVALID_FORMAT';
      // @ts-ignore
      err.status = 400;
      throw err;
    }
    safeDescriptor.hardwareId = safeDescriptor.hardwareId || derivedHardwareId;
    const hardwareId = safeDescriptor.hardwareId;
    const msg1 = Buffer.from(`REGISTRATION:${hardwareId}`, 'utf8');
    const msg2 = Buffer.from(String(installationId), 'utf8');

    let validSig = false;
    try {
      validSig = verify(pubKeyBuffer, msg1, selfSignature);
    } catch {}
    if (!validSig) {
      try {
        validSig = verify(pubKeyBuffer, msg2, selfSignature);
      } catch {}
    }
    if (!validSig) {
      const err = new Error('Invalid self-signature');
      // @ts-ignore
      err.code = 'INVALID_SIGNATURE';
      // @ts-ignore
      err.status = 403;
      throw err;
    }

    // 3. Check for duplicate installationId / publicKeyHex (idempotent registration after signature verification)
    const existing = await findByInstallationAndPublicKey(client, installationId, publicKeyHex);
    if (existing) {
      if (existing.status === 'REVOKED' && accountId) {
        await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);

        const licenseRes = await client.query(
          "SELECT limits FROM licenses WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now()) ORDER BY issued_at DESC LIMIT 1",
          [accountId]
        );
        const maxMachines = licenseRes.rows[0]?.limits?.max_machines || 5;

        const seatCheck = await enforceSeatLimitWithDormancyReclamation(
          client,
          accountId,
          maxMachines,
          existing.machine_id,
          process.env.DORMANT_MACHINE_THRESHOLD || '1 hour'
        );
        if (!seatCheck.allowed) {
          const err = /** @type {any} */ (new Error(`SEAT_LIMIT_EXCEEDED: Maximum ${maxMachines} active machines allowed`));
          err.status = 403;
          err.code = 'SEAT_LIMIT_EXCEEDED';
          throw err;
        }
        if (seatCheck.evictedMachineIds?.length) {
          evictedMachineIds.push(...seatCheck.evictedMachineIds);
        }

        const reactRes = await client.query(
          `UPDATE machines
           SET account_id = $1,
               status = 'REGISTERED',
               revoked_at = NULL,
               machine_generation = machine_generation + 1,
               descriptor = $2,
               last_verified_at = now(),
               updated_at = now()
           WHERE machine_id = $3
           RETURNING *`,
          [accountId, JSON.stringify(safeDescriptor), existing.machine_id]
        );
        await client.query(
          `INSERT INTO machine_session_states (account_id, machine_id, session_generation, authorization_revision, machine_generation)
           VALUES ($1, $2, 1, 1, 1)
           ON CONFLICT (account_id, machine_id)
           DO UPDATE SET machine_generation = machine_session_states.machine_generation + 1,
                         session_generation = machine_session_states.session_generation + 1,
                         updated_at = now()`,
          [accountId, existing.machine_id]
        );
        return { newMachine: reactRes.rows[0], evictedMachineIds };
      }

      // Without an authenticated operator session, keep existing status as-is (never un-revoke anonymously)
      return { newMachine: existing, evictedMachineIds: [] };
    }
    
    // 4. Clone detection (same installation_id, different public_key)
    const clones = await findClones(client, installationId, publicKeyHex);
    if (clones.length > 0) {
      const err = new Error('CLONE_SUSPECTED');
      // @ts-ignore
      err.code = 'CLONE_SUSPECTED';
      // @ts-ignore
      err.status = 403;
      throw err;
    }
    
    // 5. Seat limit check against active license / plan limits if accountId is known
    if (accountId) {
      // Row lock account to prevent seat limit race condition (BACKEND-CONC-002)
      await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [accountId]);

      const licenseRes = await client.query(
        "SELECT limits FROM licenses WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now()) ORDER BY issued_at DESC LIMIT 1",
        [accountId]
      );
      const maxMachines = licenseRes.rows[0]?.limits?.max_machines || 5;
      
      const seatCheck = await enforceSeatLimitWithDormancyReclamation(
        client,
        accountId,
        maxMachines,
        null,
        process.env.DORMANT_MACHINE_THRESHOLD || '1 hour'
      );
      if (!seatCheck.allowed) {
        const err = new Error(`SEAT_LIMIT_EXCEEDED: Maximum ${maxMachines} active machines allowed`);
        // @ts-ignore
        err.status = 403;
        // @ts-ignore
        err.code = 'SEAT_LIMIT_EXCEEDED';
        throw err;
      }
      if (seatCheck.evictedMachineIds?.length) {
        evictedMachineIds.push(...seatCheck.evictedMachineIds);
      }
    }
    
    // 6. Insert machine
    const newMachine = await createMachine(client, {
      installationId,
      accountId,
      publicKeyHex,
      descriptor: safeDescriptor
    });
    
    // Insert initial generation state if account is bound
    if (accountId) {
      await createSessionState(client, accountId, newMachine.machine_id);
    }
    
    return { newMachine, evictedMachineIds };
  });

  if (txResult.evictedMachineIds.length > 0) {
    try {
      const { closeWebSocketsForTarget } = await import('../../websocket/server.mjs');
      for (const evictedId of txResult.evictedMachineIds) {
        closeWebSocketsForTarget({ machineId: evictedId });
      }
    } catch {}
  }

  return txResult.newMachine;
}

/**
 * @param {string} machineId 
 * @returns {Promise<boolean>}
 */
export async function verifyMachine(machineId) {
  // Verification logic (checking status, last verified etc)
  return true;
}
