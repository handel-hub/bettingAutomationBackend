// @ts-check
import { withTransaction } from '../persistence/transaction.mjs';
import { getAccountByEmailForUpdate, updateAccountLockout } from '../domain/auth/repository.mjs';
import { verifyCredentials } from '../domain/auth/service.mjs';
import { verifyPassword } from '../crypto/hashing.mjs';
import { getActiveLicenseForAuth, signLicensePayload } from '../domain/licensing/service.mjs';
import { findLatestByAccount } from '../domain/licensing/repository.mjs';
import { computeCapabilities } from '../domain/authorization/service.mjs';
import { logEvent } from '../domain/audit/service.mjs';
import {
  enforceSeatLimitWithDormancyReclamation,
  createSeatRecoveryToken,
  listMachinesForSeatRecovery,
  findClones,
  classifyCloneConflict
} from '../domain/machine/repository.mjs';
import { getPool } from '../persistence/connection.mjs';
import { getMachineSessionPolicy, getWebSessionPolicy, getOperationalAppSessionPolicy } from '../config/session-policy.mjs';


// Pre-computed fixed Argon2id hash to ensure constant-time verification when account is not found (defeats timing oracles)
const DUMMY_ARGON2_HASH = '$argon2id$v=19$m=65536,t=3,p=1$PiOvQnUc2ju2CCzdXcmXDQ$acHHRJ5JhSWC4RAucwevZEeSNSP8Op886Y3b44q6gSM';

async function verifyMachineCryptographicProof(machine, machineProof, clientNonce) {
  if (!machineProof || typeof machineProof !== 'object') {
    return { valid: false, isClone: false, conflictType: null };
  }
  const hardwareId = String(machine.descriptor?.hardwareId || machine.installation_id || '').replace(/^inst_/, '');
  const presentedInstId = machineProof.installationId ? String(machineProof.installationId).trim() : null;
  if (
    presentedInstId &&
    presentedInstId !== machine.installation_id &&
    presentedInstId !== hardwareId &&
    presentedInstId !== `inst_${hardwareId}`
  ) {
    return { valid: false, isClone: true, conflictType: 'PUBLIC_KEY_INSTALLATION_CONFLICT' };
  }
  const presentedPubHex = machineProof.publicKeyHex ? String(machineProof.publicKeyHex).trim().toLowerCase() : null;
  if (presentedPubHex && presentedPubHex !== String(machine.public_key_hex).toLowerCase()) {
    return { valid: false, isClone: true, conflictType: 'INSTALLATION_KEY_CONFLICT' };
  }
  const sig = machineProof.signature || machineProof.selfSignature || null;
  if (!sig || !machine.public_key_hex) {
    return { valid: false, isClone: false, conflictType: null };
  }
  const { verify } = await import('../crypto/ed25519.mjs');
  const pubBuf = Buffer.from(machine.public_key_hex, 'hex');
  const candidates = [];
  if (machineProof.signature && clientNonce) {
    candidates.push(Buffer.from(`MACHINE_PROOF:${hardwareId}:${clientNonce}`, 'utf8'));
    candidates.push(Buffer.from(`MACHINE_PROOF:${machine.installation_id}:${clientNonce}`, 'utf8'));
  }
  if (machineProof.selfSignature) {
    candidates.push(Buffer.from(`REGISTRATION:${hardwareId}`, 'utf8'));
    candidates.push(Buffer.from(String(machine.installation_id), 'utf8'));
  }
  for (const msgBuf of candidates) {
    try {
      if (verify(pubBuf, msgBuf, sig)) {
        return { valid: true, isClone: false, conflictType: null };
      }
    } catch {}
  }
  return { valid: false, isClone: false, conflictType: null };
}

/**
 * @param {string} email 
 * @param {string} password 
 * @param {string | null} machineId 
 * @param {number} protocolVersion 
 * @param {string} clientNonce 
 * @param {{ installationId?: string, publicKeyHex?: string, signature?: string, selfSignature?: string } | null} [machineProof]
 * @param {{ authIntent?: 'DESKTOP' | 'WEB' }} [options]
 * @returns {Promise<any>}
 */
export async function authenticate(email, password, machineId, protocolVersion, clientNonce, machineProof = null, options = {}) {
  const txResult = await withTransaction('SERIALIZABLE', async (client) => {
    // 1. Lock account and verify credentials
    const account = await getAccountByEmailForUpdate(client, email);
    if (!account) {
      // Constant-time execution: run Argon2id against fixed dummy hash so latency matches valid accounts (~75ms)
      await verifyPassword(password, DUMMY_ARGON2_HASH);
      await logEvent(client, {
        eventType: 'LOGIN_FAILURE',
        severity: 'LOW',
        actorType: 'USER',
        result: 'FAILURE',
        reason: 'unknown_account',
        metadata: { presentedEmail: email }
      });
      const err = new Error('AUTH_FAILED');
      // @ts-ignore
      err.status = 401;
      // @ts-ignore
      err.code = 'BE_AUTH_INVALID_CREDENTIALS';
      return { _authFailedError: err };
    }
    
    const credResult = await verifyCredentials(account, password);
    if (!credResult.success) {
      if (credResult.newCount !== undefined) {
        await updateAccountLockout(client, account.account_id, credResult.newCount, credResult.lockoutExpiresAt || null);
        await logEvent(client, {
          accountId: account.account_id,
          eventType: 'LOGIN_FAILURE',
          severity: 'LOW',
          actorType: 'USER',
          result: 'FAILURE',
          reason: 'invalid_credentials'
        });
      }
      const err = new Error('AUTH_FAILED');
      // @ts-ignore
      err.status = 401;
      // @ts-ignore
      err.code = 'BE_AUTH_INVALID_CREDENTIALS';
      return { _authFailedError: err };
    }
    
    // Clear lockout on success
    if (account.lockout_count > 0) {
      await updateAccountLockout(client, account.account_id, 0, null);
    }

    if (!account.email_verified_at) {
      const err = /** @type {any} */ (new Error('Email address must be verified before signing in'));
      err.status = 403;
      err.code = 'EMAIL_NOT_VERIFIED';
      return { _authFailedError: err };
    }

    const settingsStateRes = await client.query(
      `SELECT account_status, deletion_scheduled_at
       FROM operator_settings
       WHERE account_id = $1
       LIMIT 1
       FOR UPDATE`,
      [account.account_id]
    );
    const settingsRow = settingsStateRes.rows[0] || null;
    const effectiveAccountStatus = account.status === 'ACTIVE' && settingsRow?.account_status === 'PENDING_DELETION'
      ? 'PENDING_DELETION'
      : account.status;

    if (effectiveAccountStatus === 'DELETED' || settingsRow?.account_status === 'DELETED') {
      await logEvent(client, {
        accountId: account.account_id,
        eventType: 'LOGIN_FAILURE',
        severity: 'MEDIUM',
        actorType: 'USER',
        result: 'DENIED',
        reason: 'account_deleted'
      });
      const err = /** @type {any} */ (new Error('This account has been permanently deleted.'));
      err.status = 403;
      err.code = 'ACCOUNT_DELETED';
      return { _authFailedError: err };
    }

    if (effectiveAccountStatus === 'PENDING_DELETION') {
      await logEvent(client, {
        accountId: account.account_id,
        eventType: 'LOGIN_FAILURE',
        severity: 'MEDIUM',
        actorType: 'USER',
        result: 'DENIED',
        reason: 'account_pending_deletion'
      });
      const scheduledIso = settingsRow?.deletion_scheduled_at
        ? new Date(settingsRow.deletion_scheduled_at).toISOString()
        : null;
      const err = /** @type {any} */ (new Error(
        'This account is scheduled for permanent deletion and cannot sign in until deletion is cancelled.'
      ));
      err.status = 403;
      err.code = 'ACCOUNT_PENDING_DELETION';
      err.deletionScheduledAt = scheduledIso;
      return { _authFailedError: err };
    }

    if (effectiveAccountStatus === 'LOCKED') {
      const err = /** @type {any} */ (new Error('Account is temporarily locked.'));
      err.status = 423;
      err.code = 'ACCOUNT_LOCKED';
      return { _authFailedError: err };
    }

    if (effectiveAccountStatus === 'SUSPENDED') {
      const err = /** @type {any} */ (new Error('Account is suspended.'));
      err.status = 403;
      err.code = 'ACCOUNT_SUSPENDED';
      return { _authFailedError: err };
    }
    
    let sessionId = null;
    let authRecordId = null;
    let isPartial = false;
    let sessionGeneration = 1;
    let issuedSessionPolicy = null;
    
    // 2. Resolve machine if provided
    let actualMachineId = null;
    let license = null;
    let capabilities = [];
    let evictedMachineIds = [];

    const hasExplicitMachineId = machineId !== undefined && machineId !== null;
    const hasMachineProof = machineProof !== undefined && machineProof !== null;
    const requestedIntent = String(options?.authIntent || '').toUpperCase();
    const isDesktopRequest = requestedIntent === 'DESKTOP' || hasExplicitMachineId || hasMachineProof;
    const isOperationalAppRequest = !isDesktopRequest && (requestedIntent === 'WEB_APP' || requestedIntent === 'ANDROID');

    if (isDesktopRequest) {
      const validMachineIdFormat =
        typeof machineId === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/.test(machineId.trim());

      if (!validMachineIdFormat) {
        await logEvent(client, {
          accountId: account.account_id,
          eventType: 'LOGIN_FAILURE',
          severity: 'LOW',
          actorType: 'USER',
          result: 'DENIED',
          reason: 'invalid_or_missing_machine_id',
        });
        const err = /** @type {any} */ (new Error('A valid registered machineId is required for desktop authentication.'));
        err.status = 400;
        err.code = 'INVALID_FORMAT';
        return { _authFailedError: err };
      }

      const normalizedMachineId = machineId.trim();
      const machineRes = await client.query(
        `SELECT * FROM machines
         WHERE (machine_id::text = $1 OR installation_id = $1 OR descriptor->>'hardwareId' = $1)
         ORDER BY
           (status = 'REVOKED') ASC,
           CASE
             WHEN machine_id::text = $1 THEN 1
             WHEN installation_id = $1 THEN 2
             ELSE 3
           END ASC,
           created_at ASC
         LIMIT 1
         FOR UPDATE`,
        [normalizedMachineId]
      );
      
      if (machineRes.rows.length > 0) {
        const machine = machineRes.rows[0];
        actualMachineId = machine.machine_id;

        if (!['REGISTERED', 'VERIFIED', 'REVOKED'].includes(machine.status)) {
          await logEvent(client, {
            accountId: account.account_id,
            machineId: actualMachineId,
            eventType: 'LOGIN_FAILURE',
            severity: 'MEDIUM',
            actorType: 'SYSTEM',
            result: 'DENIED',
            reason: `ineligible_machine_status:${machine.status}`
          });
          const err = /** @type {any} */ (new Error('MACHINE_REVOKED: Workstation is not eligible for authentication'));
          err.status = 403;
          err.code = 'MACHINE_REVOKED';
          return { _authFailedError: err };
        }

        if (machineProof) {
          const proofCheck = await verifyMachineCryptographicProof(machine, machineProof, clientNonce);
          if (proofCheck.isClone) {
            const conflictType = proofCheck.conflictType || 'INSTALLATION_KEY_CONFLICT';
            await logEvent(client, {
              accountId: account.account_id,
              machineId: actualMachineId,
              eventType: 'MACHINE_CLONE_DETECTED',
              severity: 'HIGH',
              actorType: 'USER',
              result: 'DENIED',
              reason: conflictType,
              metadata: {
                conflictType,
                crossAccount: Boolean(machine.account_id && machine.account_id !== account.account_id),
                installationId: machine.installation_id,
              }
            });
            const err = /** @type {any} */ (new Error(`CLONE_SUSPECTED: ${conflictType === 'PUBLIC_KEY_INSTALLATION_CONFLICT'
              ? 'Cryptographic key does not match presented installation ID'
              : 'Presented public key conflicts with registered installation ID'}`));
            err.status = 403;
            err.code = 'CLONE_SUSPECTED';
            return { _authFailedError: err };
          }
          if (!proofCheck.valid) {
            const isRevoked = machine.status === 'REVOKED';
            const err = /** @type {any} */ (new Error(isRevoked ? 'MACHINE_REVOKED' : 'INVALID_SIGNATURE'));
            err.status = 403;
            err.code = isRevoked ? 'MACHINE_REVOKED' : 'INVALID_SIGNATURE';
            return { _authFailedError: err };
          }
        }

        if (machine.status === 'REVOKED') {
          if (!machineProof) {
            await logEvent(client, {
              accountId: account.account_id,
              machineId: actualMachineId,
              eventType: 'LOGIN_FAILURE',
              severity: 'MEDIUM',
              actorType: 'SYSTEM',
              result: 'DENIED',
              reason: 'deactivated_machine_requires_reactivation'
            });
            const err = /** @type {any} */ (new Error('MACHINE_REVOKED: Workstation was deactivated and requires cryptographic reactivation'));
            err.status = 403;
            err.code = 'MACHINE_REVOKED';
            return { _authFailedError: err };
          }
          const clones = await findClones(client, machine.installation_id, machine.public_key_hex);
          if (clones.length > 0 && machineProof.publicKeyHex && machineProof.publicKeyHex.trim().toLowerCase() !== String(machine.public_key_hex).toLowerCase()) {
            const details = classifyCloneConflict(clones, machine.installation_id, machineProof.publicKeyHex, account.account_id);
            await logEvent(client, {
              accountId: account.account_id,
              machineId: actualMachineId,
              eventType: 'MACHINE_CLONE_DETECTED',
              severity: 'HIGH',
              actorType: 'USER',
              result: 'DENIED',
              reason: details.conflictType,
              metadata: { conflictType: details.conflictType, crossAccount: details.crossAccount }
            });
            const err = /** @type {any} */ (new Error(details.message));
            err.status = 403;
            err.code = 'CLONE_SUSPECTED';
            return { _authFailedError: err };
          }
        }

        // Bind unassociated/rebound machine OR legitimately reactivate previously deactivated seat
        if (machine.status === 'REVOKED' || !machine.account_id || machine.account_id !== account.account_id) {
          // If machine was previously associated with another account, revoke any active sessions on it
          if (machine.account_id && machine.account_id !== account.account_id) {
            await client.query(
              "UPDATE sessions SET status = 'REVOKED', updated_at = now() WHERE machine_id = $1 AND status = 'AUTHENTICATED'",
              [actualMachineId]
            );
            await client.query(
              "UPDATE authorizations SET status = 'REVOKED', updated_at = now() WHERE session_id IN (SELECT session_id FROM sessions WHERE machine_id = $1) AND status = 'VALID'",
              [actualMachineId]
            );
          }

          // Row-lock account to prevent concurrent seat limit bypass (CAN-10)
          await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [account.account_id]);

          const licenseRes = await client.query(
            "SELECT limits FROM licenses WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now()) ORDER BY issued_at DESC LIMIT 1",
            [account.account_id]
          );
          const maxMachines = licenseRes.rows[0]?.limits?.max_machines || 5;
          const seatCheck = await enforceSeatLimitWithDormancyReclamation(
            client,
            account.account_id,
            maxMachines,
            actualMachineId,
            process.env.DORMANT_MACHINE_THRESHOLD || '1 hour'
          );
          if (!seatCheck.allowed) {
            return {
              _seatLimitExceeded: {
                accountId: account.account_id,
                maxMachines,
                requestingMachineId: actualMachineId
              }
            };
          }
          if (seatCheck.evictedMachineIds?.length) {
            evictedMachineIds.push(...seatCheck.evictedMachineIds);
          }

          await client.query(
            `UPDATE machines
             SET account_id = $1,
                 status = 'REGISTERED',
                 revoked_at = NULL,
                 machine_generation = CASE WHEN status = 'REVOKED' THEN machine_generation + 1 ELSE machine_generation END,
                 last_verified_at = now(),
                 updated_at = now()
             WHERE machine_id = $2`,
            [account.account_id, actualMachineId]
          );
          await client.query(`
            INSERT INTO machine_session_states (account_id, machine_id, session_generation, authorization_revision, machine_generation)
            VALUES ($1, $2, 1, 1, 1)
            ON CONFLICT (account_id, machine_id) DO UPDATE SET
              session_generation = machine_session_states.session_generation + 1,
              machine_generation = CASE
                WHEN $3 = 'REVOKED' THEN machine_session_states.machine_generation + 1
                ELSE machine_session_states.machine_generation
              END,
              updated_at = now()
          `, [account.account_id, actualMachineId, machine.status]);
        } else {
          await client.query(
            'UPDATE machines SET last_verified_at = now(), updated_at = now() WHERE machine_id = $1',
            [actualMachineId]
          );
        }

        // 3. Advance generation exactly once (locks machine_session_states before sessions to prevent deadlock)
        const genRes = await client.query(`
          UPDATE machine_session_states 
          SET session_generation = session_generation + 1
          WHERE machine_id = $1 AND account_id = $2
          RETURNING session_generation
        `, [actualMachineId, account.account_id]);
        sessionGeneration = genRes.rows[0] ? Number(genRes.rows[0].session_generation) : 2;

        // 4. Retire existing active session on this machine
        const updateOldSessRes = await client.query(`
          UPDATE sessions SET status = 'REVOKED'
          WHERE machine_id = $1 AND status = 'AUTHENTICATED'
          RETURNING session_id
        `, [actualMachineId]);
        
        // 5. Create new session using authoritative machine session lifetime policy
        const machinePolicy = getMachineSessionPolicy();
        issuedSessionPolicy = machinePolicy;
        const insertSessionRes = await client.query(`
          INSERT INTO sessions (account_id, machine_id, session_type, status, session_generation, renew_after, expires_at, session_protocol_version)
          VALUES ($1, $2, 'DESKTOP', 'AUTHENTICATED', $3, $4, $5, $6)
          RETURNING session_id
        `, [account.account_id, actualMachineId, sessionGeneration, machinePolicy.renewAfter, machinePolicy.expiresAt, protocolVersion]);
        sessionId = insertSessionRes.rows[0].session_id;
        
        // 6. Compute capabilities and create authorization record
        license = await getActiveLicenseForAuth(client, account.account_id, actualMachineId);
        const latestLicense = license || await findLatestByAccount(client, account.account_id);
        capabilities = computeCapabilities(license);
        
        const authStatus = license ? 'VALID' : 'REVOKED';
        const authInsertRes = await client.query(`
          INSERT INTO authorizations (session_id, account_id, license_id, status, capability_set, observed_license_revision, expires_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          RETURNING authorization_id
        `, [sessionId, account.account_id, latestLicense ? latestLicense.license_id : null, authStatus, JSON.stringify(capabilities), latestLicense ? latestLicense.license_revision : 1, machinePolicy.expiresAt]);
        authRecordId = authInsertRes.rows[0].authorization_id;
        
        if (!license && latestLicense) {
          license = latestLicense;
        }
        
        // Audit log for retired session if any
        if (updateOldSessRes.rows.length > 0) {
          await logEvent(client, {
            accountId: account.account_id,
            machineId: actualMachineId,
            sessionId: updateOldSessRes.rows[0].session_id,
            eventType: 'SESSION_REVOKED',
            severity: 'LOW',
            actorType: 'SYSTEM',
            result: 'SUCCESS',
            reason: 'superseded_by_new_authentication'
          });
        }
      } else {
        await logEvent(client, {
          accountId: account.account_id,
          eventType: 'LOGIN_FAILURE',
          severity: 'MEDIUM',
          actorType: 'USER',
          result: 'DENIED',
          reason: 'unregistered_machine',
          metadata: { presentedMachineId: normalizedMachineId }
        });
        const err = /** @type {any} */ (new Error('Workstation is not registered. Register this device before signing in.'));
        err.status = 403;
        err.code = 'MACHINE_NOT_FOUND';
        return { _authFailedError: err };
      }
    } else if (isOperationalAppRequest) {
      // Operational App session (HANDEL Web App 'WEB_APP' or future 'ANDROID').
      // Shares the SAME access tier and unified operational seat pool as DESKTOP.
      isPartial = false;
      const appSessionType = requestedIntent === 'ANDROID' ? 'ANDROID' : 'WEB_APP';
      const appPolicy = getOperationalAppSessionPolicy(appSessionType);
      issuedSessionPolicy = appPolicy;

      // Row-lock account to serialize unified operational seat checks
      await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [account.account_id]);

      license = await getActiveLicenseForAuth(client, account.account_id, null);
      const latestLicense = license || await findLatestByAccount(client, account.account_id);
      capabilities = computeCapabilities(license);
      const maxSeats = Number(license?.limits?.max_machines || license?.limits?.maxSeats || process.env.SEAT_LIMIT_MAX || 1);
      const deviceId = options?.deviceId || null;
      const deviceName = options?.deviceName || `${appSessionType} Device`;

      if (license) {
        // Row-lock account BEFORE counting seats so concurrent WEB_APP/ANDROID logins serialize cleanly.
        await client.query('SELECT account_id FROM accounts WHERE account_id = $1 FOR UPDATE', [account.account_id]);
      }

      const seatCountRes = await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM machines WHERE account_id = $1 AND status != 'REVOKED') AS machine_seats,
           (SELECT COUNT(DISTINCT COALESCE(device_id, session_id::text))::int
              FROM sessions
             WHERE account_id = $1
               AND session_type IN ('WEB_APP', 'ANDROID')
               AND status = 'AUTHENTICATED'
               AND expires_at > now()
               AND ($2::text IS NULL OR device_id IS DISTINCT FROM $2)) AS app_seats`,
        [account.account_id, deviceId]
      );
      const machineSeats = Number(seatCountRes.rows[0]?.machine_seats || 0);
      const appSeats = Number(seatCountRes.rows[0]?.app_seats || 0);

      if (license && (machineSeats + appSeats) >= maxSeats) {
        const remainingMachineBudget = Math.max(0, maxSeats - appSeats);
        const seatCheck = remainingMachineBudget > 0
          ? await enforceSeatLimitWithDormancyReclamation(
              client,
              account.account_id,
              remainingMachineBudget,
              null,
              process.env.DORMANT_MACHINE_THRESHOLD || '1 hour'
            )
          : { allowed: false, evictedMachineIds: [] };
        if (!seatCheck.allowed) {
          return {
            _seatLimitExceeded: {
              accountId: account.account_id,
              maxMachines: maxSeats,
              requestingMachineId: null,
            }
          };
        }
        if (seatCheck.evictedMachineIds?.length) {
          evictedMachineIds.push(...seatCheck.evictedMachineIds);
        }
      }

      if (deviceId) {
        await client.query(
          `UPDATE sessions
           SET status = 'REVOKED', updated_at = now()
           WHERE account_id = $1 AND session_type = $2 AND device_id = $3 AND status = 'AUTHENTICATED'`,
          [account.account_id, appSessionType, deviceId]
        );
      }

      const appSessRes = await client.query(
        `INSERT INTO sessions (
           account_id, machine_id, session_type, status,
           session_generation, renew_after, expires_at,
           device_id, device_name, last_client_ip, client_version
         )
         VALUES ($1, NULL, $2, 'AUTHENTICATED', 1, $3, $4, $5, $6, $7::inet, $8)
         RETURNING session_id`,
        [
          account.account_id,
          appSessionType,
          appPolicy.renewAfter,
          appPolicy.expiresAt,
          deviceId,
          deviceName,
          options?.clientIp || null,
          options?.clientVersion || null,
        ]
      );
      sessionId = appSessRes.rows[0].session_id;

      if (!license && latestLicense) {
        license = latestLicense;
      }
    } else {
      // Portal Frontend session (session_type = 'WEB').
      // Non-operational: NEVER consumes an operational trading seat.
      isPartial = false;
      const webPolicy = getWebSessionPolicy();
      issuedSessionPolicy = webPolicy;
      const webSessRes = await client.query(`
        INSERT INTO sessions (
          account_id, machine_id, session_type, status,
          session_generation, renew_after, expires_at
        )
        VALUES ($1, NULL, 'WEB', 'AUTHENTICATED', 1, $2, $3)
        RETURNING session_id
      `, [account.account_id, webPolicy.renewAfter, webPolicy.expiresAt]);
      sessionId = webSessRes.rows[0].session_id;
    }
    
    // 7. Audit log for login success
    await logEvent(client, {
      accountId: account.account_id,
      machineId: isPartial ? undefined : (actualMachineId || undefined),
      sessionId: isPartial ? undefined : sessionId,
      eventType: 'LOGIN_SUCCESS',
      severity: 'LOW',
      actorType: 'USER',
      result: 'SUCCESS',
      metadata: isPartial ? { partial_token: sessionId, presented_machine_id: machineId } : {}
    });
    
    // Issue signed GraceToken only if authenticated with a valid active license
    let graceToken = null;
    const hasValidLicense = Boolean(license && license.status === 'VALID' && (!license.expires_at || new Date(license.expires_at) > new Date()));
    if (!isPartial && actualMachineId && hasValidLicense) {
      const { issueGraceToken } = await import('../domain/licensing/grace-token.mjs');
      const riskTier = license?.limits?.risk_tier || 'LOW_RISK';
      graceToken = await issueGraceToken(account.account_id, actualMachineId, capabilities, riskTier);
    }

    const rawLicensePayload = license ? {
      id: license.license_id,
      accountId: account.account_id,
      planId: license.plan_id,
      status: hasValidLicense ? 'VALID' : (license.status === 'REVOKED' ? 'REVOKED' : 'EXPIRED'),
      expiresAt: license.expires_at ? new Date(license.expires_at).toISOString() : null,
      capabilities,
      entitlementVersion: license.license_revision || 1
    } : {
      status: 'PAYMENT_REQUIRED',
      planId: 'none'
    };

    const signedLicense = hasValidLicense
      ? await signLicensePayload(rawLicensePayload)
      : rawLicensePayload;
    
    return {
      sessionId,
      accountId: account.account_id,
      status: isPartial ? 'PARTIAL' : 'AUTHENTICATED',
      sessionType: issuedSessionPolicy?.sessionType || (isPartial ? 'PARTIAL' : 'MACHINE'),
      sessionGeneration,
      ...(issuedSessionPolicy ? {
        sessionLifetimeMs: issuedSessionPolicy.lifetimeMs,
        expiresAt: issuedSessionPolicy.expiresAt.toISOString(),
        renewAfter: issuedSessionPolicy.renewAfter.toISOString(),
      } : {}),
      nonceValidated: true,
      webAppAllowed: Boolean(hasValidLicense && capabilities.includes('CAP_WEB_ACCESS')),
      license: signedLicense,
      capabilities,
      graceToken,
      _evictedMachineIds: evictedMachineIds
    };
  });

  if (txResult && txResult._seatLimitExceeded) {
    const { accountId, maxMachines, requestingMachineId } = txResult._seatLimitExceeded;
    const pool = getPool();
    let recovery = null;
    let machines = [];
    try {
      recovery = await createSeatRecoveryToken(pool, { accountId, requestingMachineId });
      machines = await listMachinesForSeatRecovery(pool, accountId, requestingMachineId);
      await logEvent(pool, {
        accountId,
        machineId: requestingMachineId || undefined,
        eventType: 'LOGIN_FAILURE',
        severity: 'MEDIUM',
        actorType: 'USER',
        result: 'DENIED',
        reason: `seat_limit_exceeded: max ${maxMachines} active machines`
      });
    } catch {}

    const err = /** @type {any} */ (new Error(`SEAT_LIMIT_EXCEEDED: Maximum ${maxMachines} active machines allowed`));
    err.status = 403;
    err.code = 'SEAT_LIMIT_EXCEEDED';
    err.maxMachines = maxMachines;
    err.machines = machines;
    if (recovery) {
      err.recoveryToken = recovery.token;
      err.recoveryExpiresAt = recovery.expiresAt.toISOString();
    }
    throw err;
  }

  if (txResult && txResult._authFailedError) {
    throw txResult._authFailedError;
  }

  if (txResult && Array.isArray(txResult._evictedMachineIds) && txResult._evictedMachineIds.length > 0) {
    try {
      const { closeWebSocketsForTarget } = await import('../websocket/server.mjs');
      for (const evictedId of txResult._evictedMachineIds) {
        closeWebSocketsForTarget({ machineId: evictedId });
      }
    } catch {}
    delete txResult._evictedMachineIds;
  } else if (txResult) {
    delete txResult._evictedMachineIds;
  }

  return txResult;
}

