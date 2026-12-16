// @ts-check
import { Router } from 'express';
import { register } from '../../domain/machine/service.mjs';
import {
  listMachinesByAccount,
  revokeMachine,
  validateSeatRecoveryToken,
  listMachinesForSeatRecovery,
  consumeAndRevokeSeatRecoveryTarget
} from '../../domain/machine/repository.mjs';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { ipRateLimiter } from '../middleware/rate-limiter.mjs';
import { buildEnvelope } from '../../protocol/envelope.mjs';

const router = Router();

function extractSeatRecoveryToken(req) {
  const headerToken = req.headers['x-seat-recovery-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = req.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.startsWith('SeatRecovery ')) {
    return authHeader.slice('SeatRecovery '.length).trim();
  }
  return null;
}

// GET /api/v1/machines/seat-recovery - List sanitized devices using scoped short-lived recovery token
router.get('/seat-recovery', ipRateLimiter, async (req, res, next) => {
  try {
    const recoveryToken = extractSeatRecoveryToken(req);
    const tokenRecord = await validateSeatRecoveryToken(recoveryToken);
    const machines = await listMachinesForSeatRecovery(
      null,
      tokenRecord.account_id,
      tokenRecord.requesting_machine_id || null
    );
    res.json({
      machines,
      expiresAt: tokenRecord.expires_at
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/v1/machines/seat-recovery/deactivate - Single-use deactivation using scoped recovery token
router.post('/seat-recovery/deactivate', ipRateLimiter, async (req, res, next) => {
  try {
    const recoveryToken = extractSeatRecoveryToken(req);
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    const machineId = payload?.machineId;
    const result = await consumeAndRevokeSeatRecoveryTarget(recoveryToken, machineId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/machines - List registered machines for authenticated operator
router.get('/', operatorAuth, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    if (!accountId) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }
    const machines = await listMachinesByAccount(null, accountId);
    res.json({ machines });
  } catch (err) {
    next(err);
  }
});

// DELETE /api/v1/machines/:machineId - Explicitly revoke a registered machine
router.delete('/:machineId', operatorAuth, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    if (!accountId) {
      return res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } });
    }
    const { machineId } = req.params;
    const result = await revokeMachine(null, machineId, accountId);
    res.json({
      success: true,
      machineId: result.machineId,
      status: result.status,
      alreadyRevoked: result.alreadyRevoked
    });
  } catch (err) {
    next(err);
  }
});

router.post('/register', ipRateLimiter, async (req, res, next) => {
  try {
    const rawBody = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
    const payload = (rawBody.payload && typeof rawBody.payload === 'object' && !Array.isArray(rawBody.payload))
      ? rawBody.payload
      : rawBody;
    const { installationId, publicKeyHex, descriptor, selfSignature } = payload;

    // Support sessionId from payload or auth headers if present
    const authHeader = req.headers['authorization'];
    const bearerSession = (typeof authHeader === 'string' && authHeader.startsWith('Bearer '))
      ? authHeader.slice(7).trim()
      : null;
    const sessionId = payload.sessionId || req.headers['x-session-id'] || bearerSession || null;

    if (
      typeof installationId !== 'string' || !installationId.trim() ||
      typeof publicKeyHex !== 'string' || !publicKeyHex.trim() ||
      typeof selfSignature !== 'string' || !selfSignature.trim()
    ) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Missing or invalid installationId, publicKeyHex, or selfSignature' }
      });
    }

    const machine = await register(installationId, publicKeyHex, descriptor, selfSignature, sessionId);
    const responsePayload = {
      machineId: machine.machine_id,
      status: machine.status || 'REGISTERED'
    };
    const signedResponse = await buildEnvelope(responsePayload, 1);

    res.json({
      ...signedResponse,
      ...responsePayload
    });
  } catch (err) {
    next(err);
  }
});

export default router;

