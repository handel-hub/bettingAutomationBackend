// @ts-check
import { withTransaction } from '../../persistence/transaction.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { logEvent } from '../audit/service.mjs';
import {
  findByInstallationAndPublicKey,
  findClones,
  classifyCloneConflict,
  enforceSeatLimitWithDormancyReclamation,
  createMachine,
  bindExistingMachineAccount,
  createSessionState
} from './repository.mjs';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBKEY_HEX_REGEX = /^[0-9a-f]{64}$/i;

function createServiceError(message, code, status) {
  const err = /** @type {any} */ (new Error(message));
  err.code = code;
  err.status = status;
  return err;
}

function validateAndNormalizeDescriptor(installationId, descriptor) {
  const derivedHardwareId = installationId.replace(/^inst_/, '');
  const safeDescriptor = (descriptor && typeof descriptor === 'object' && !Array.isArray(descriptor))
    ? { ...descriptor }
    : {};

  if (
    safeDescriptor.hardwareId &&
    String(safeDescriptor.hardwareId) !== derivedHardwareId &&
    String(safeDescriptor.hardwareId) !== installationId
  ) {
    throw createServiceError(
      'Descriptor hardwareId does not match installationId',
      'INVALID_FORMAT',
      400
    );
  }

  safeDescriptor.hardwareId = safeDescriptor.hardwareId || derivedHardwareId;
  return safeDescriptor;
}

async function resolveSessionAccountId(client, authenticatedSessionId) {
  if (!authenticatedSessionId) return null;

  if (UUID_REGEX.test(String(authenticatedSessionId))) {
    const sessionRes = await client.query(
      "SELECT account_id FROM sessions WHERE session_id = $1 AND status IN ('AUTHENTICATED', 'PARTIAL')",
      [authenticatedSessionId]
    );
    if (sessionRes.rows.length > 0) {
      return sessionRes.rows[0].account_id;
    }
  }

  const auditRes = await client.query(
    "SELECT account_id FROM security_events WHERE metadata->>'partial_token' = $1 AND event_type = 'LOGIN_SUCCESS' AND created_at > now() - interval '2 hours' LIMIT 1",
    [authenticatedSessionId]
  );
  return auditRes.rows[0]?.account_id || null;
}

async function enforceAccountSeatLimit(client, accountId, excludeMachineId = null) {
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
    excludeMachineId,
    process.env.DORMANT_MACHINE_THRESHOLD || '1 hour'
  );
  if (!seatCheck.allowed) {
    throw createServiceError(
      `SEAT_LIMIT_EXCEEDED: Maximum ${maxMachines} active machines allowed`,
      'SEAT_LIMIT_EXCEEDED',
      403
    );
  }

  return Array.isArray(seatCheck.evictedMachineIds) ? seatCheck.evictedMachineIds : [];
}

/**
 * Register a machine idempotently with Ed25519 self-signature verification.
 * @param {string} installationId
 * @param {string} publicKeyHex
 * @param {any} descriptor
 * @param {string} selfSignature
 * @param {string | null} authenticatedSessionId
 * @returns {Promise<any>}
 */
export async function register(installationId, publicKeyHex, descriptor, selfSignature, authenticatedSessionId = null) {
  if (typeof installationId !== 'string' || !installationId.trim()) {
    throw createServiceError('Missing or invalid installationId', 'VALIDATION', 400);
  }
  if (typeof publicKeyHex !== 'string' || !PUBKEY_HEX_REGEX.test(publicKeyHex.trim())) {
    throw createServiceError('publicKeyHex must be a 64-character hex string', 'INVALID_FORMAT', 400);
  }
  if (typeof selfSignature !== 'string' || !selfSignature.trim()) {
    throw createServiceError('Missing or invalid selfSignature', 'VALIDATION', 400);
  }

  const normalizedInstallationId = installationId.trim();
  const normalizedPubKeyHex = publicKeyHex.trim().toLowerCase();
  const safeDescriptor = validateAndNormalizeDescriptor(normalizedInstallationId, descriptor);

  // Verify selfSignature BEFORE inspecting or mutating database records (USF-10 / HIGH-06)
  const { verify } = await import('../../crypto/ed25519.mjs');
  const pubKeyBuffer = Buffer.from(normalizedPubKeyHex, 'hex');
  const msg1 = Buffer.from(`REGISTRATION:${safeDescriptor.hardwareId}`, 'utf8');
  const msg2 = Buffer.from(normalizedInstallationId, 'utf8');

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
    throw createServiceError('Invalid self-signature', 'INVALID_SIGNATURE', 403);
  }

  let txResult;
  const maxUniqueRetries = 3;
  for (let attempt = 0; ; attempt++) {
    try {
      txResult = await withTransaction('SERIALIZABLE', async (client) => {
        const accountId = await resolveSessionAccountId(client, authenticatedSessionId);

        // Idempotent repeat registration for matching (installationId, publicKeyHex)
        const existing = await findByInstallationAndPublicKey(client, normalizedInstallationId, normalizedPubKeyHex);
        if (existing) {
          if (existing.account_id && accountId && existing.account_id !== accountId) {
            throw createServiceError('Machine is already bound to another account', 'MACHINE_ACCOUNT_MISMATCH', 403);
          }

          // Bind an unbound active machine only after verifying seat availability;
          // never reset REVOKED or non-active machines back to active via /register.
          if (
            accountId &&
            !existing.account_id &&
            (existing.status === 'REGISTERED' || existing.status === 'VERIFIED')
          ) {
            const evictedMachineIds = await enforceAccountSeatLimit(client, accountId, existing.machine_id);
            const boundMachine = await bindExistingMachineAccount(
              client,
              existing.machine_id,
              accountId,
              safeDescriptor
            );
            await createSessionState(client, accountId, existing.machine_id);
            return {
              newMachine: boundMachine || existing,
              evictedMachineIds: Array.isArray(evictedMachineIds) ? evictedMachineIds : []
            };
          }

          return { newMachine: existing, evictedMachineIds: [] };
        }

        // Clone detection (installation_id key mismatch or public_key_hex installation mismatch)
        const clones = await findClones(client, normalizedInstallationId, normalizedPubKeyHex);
        if (clones.length > 0) {
          const details = classifyCloneConflict(clones, normalizedInstallationId, normalizedPubKeyHex, accountId);
          const cloneErr = createServiceError(details.message, 'CLONE_SUSPECTED', 403);
          cloneErr.cloneDetails = details;
          cloneErr._auditContext = {
            accountId: accountId || clones.find((c) => c.account_id)?.account_id || undefined,
            conflictType: details.conflictType,
            crossAccount: details.crossAccount,
            matchedStatuses: details.matchedStatuses,
            matchedMachineCount: details.matchedMachineIds.length,
            presentedInstallationId: normalizedInstallationId,
          };
          throw cloneErr;
        }

        // Seat limit check against active license / plan limits if accountId is known
        const evictedMachineIds = accountId
          ? await enforceAccountSeatLimit(client, accountId, null)
          : [];

        const newMachine = await createMachine(client, {
          installationId: normalizedInstallationId,
          accountId,
          publicKeyHex: normalizedPubKeyHex,
          descriptor: safeDescriptor
        });

        if (accountId) {
          await createSessionState(client, accountId, newMachine.machine_id);
        }

        return { newMachine, evictedMachineIds };
      }, 5);
      break;
    } catch (err) {
      // Concurrent first-time registration for the same machine (or conflicting key for same installationId)
      // can race on unique indexes (23505); retrying resolves the winner cleanly as idempotent repeat or CLONE_SUSPECTED.
      if (err && /** @type {any} */ (err).code === '23505' && attempt < maxUniqueRetries) {
        await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 25)));
        continue;
      }
      if (err && /** @type {any} */ (err).code === 'CLONE_SUSPECTED' && /** @type {any} */ (err)._auditContext) {
        try {
          const auditCtx = /** @type {any} */ (err)._auditContext;
          await logEvent(getPool(), {
            ...(auditCtx.accountId ? { accountId: auditCtx.accountId } : {}),
            eventType: 'MACHINE_CLONE_DETECTED',
            severity: 'HIGH',
            actorType: 'SYSTEM',
            result: 'DENIED',
            reason: auditCtx.conflictType,
            metadata: {
              conflictType: auditCtx.conflictType,
              crossAccount: auditCtx.crossAccount,
              matchedStatuses: auditCtx.matchedStatuses,
              matchedMachineCount: auditCtx.matchedMachineCount,
              presentedInstallationId: auditCtx.presentedInstallationId,
            },
          });
        } catch {}
      }
      throw err;
    }
  }

  const evictedMachineIds = Array.isArray(txResult?.evictedMachineIds) ? txResult.evictedMachineIds : [];
  if (evictedMachineIds.length > 0) {
    try {
      const { closeWebSocketsForTarget } = await import('../../websocket/server.mjs');
      for (const evictedId of evictedMachineIds) {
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
