// @ts-check
import { Router } from 'express';
import { renew, logout } from '../../domain/session/service.mjs';
import { envelopeValidator } from '../middleware/envelope-validator.mjs';
import { requireWebAppSession } from '../middleware/operator-auth.mjs';
import { buildEnvelope } from '../../protocol/envelope.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { getOperationalAppSessionPolicy } from '../../config/session-policy.mjs';
import { assertActiveLicense } from '../../domain/licensing/service.mjs';
import { computeCapabilities } from '../../domain/authorization/service.mjs';

const router = Router();

// POST /api/v1/sessions/web-app/renew — Operational Web App sliding session renewal.
// Mounted BEFORE envelopeValidator so Desktop signed-envelope requirements remain 100% intact.
router.post('/web-app/renew', requireWebAppSession, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    // @ts-ignore
    const sessionId = req.sessionId;
    const license = await assertActiveLicense(undefined, accountId, 'CAP_WEB_ACCESS');
    const capabilities = computeCapabilities(license);
    const policy = getOperationalAppSessionPolicy('WEB_APP');

    const pool = getPool();
    const upd = await pool.query(
      `UPDATE sessions
       SET last_renewed_at = now(),
           renew_after = $1,
           expires_at = $2
       WHERE session_id = $3
         AND account_id = $4
         AND session_type = 'WEB_APP'
         AND status = 'AUTHENTICATED'
       RETURNING session_id`,
      [policy.renewAfter, policy.expiresAt, sessionId, accountId]
    );
    if (upd.rows.length === 0) {
      return res.status(401).json({
        error: { code: 'SESSION_REVOKED', message: 'Session is no longer active.' }
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      status: 'AUTHENTICATED',
      sessionId,
      sessionType: 'WEB_APP',
      clientClass: 'OPERATIONAL',
      sessionLifetimeMs: policy.lifetimeMs,
      expiresAt: policy.expiresAt.toISOString(),
      renewAfter: policy.renewAfter.toISOString(),
      webAppAllowed: true,
      capabilities,
      license: {
        id: license.license_id,
        planId: license.plan_id,
        status: license.status,
        expiresAt: license.expires_at ? new Date(license.expires_at).toISOString() : null,
        entitlementVersion: license.license_revision || 1,
      },
    });
  } catch (err) {
    return next(err);
  }
});

router.use(envelopeValidator); // Requires valid protocol envelope for Desktop control-plane routes

router.post('/renew', async (req, res, next) => {
  try {
    // @ts-ignore
    const { envelope, machineId } = req;
    const verifiedMachineId = machineId || envelope.machineId;
    
    // Presented generation state is expected in envelope.clientGeneration
    const result = await renew(
      envelope.sessionId, 
      verifiedMachineId, 
      envelope.clientGeneration, 
      envelope.nonce
    );
    
    const payload = {
      ...result,
      responseValidated: true // P-04 Guard field
    };
    
    const signedResponse = await buildEnvelope(payload, result.sessionGeneration || envelope.clientGeneration || 1);
    console.log(`✓ [Session] Renewed session ${envelope.sessionId} (Machine: ${verifiedMachineId}, Gen: ${result.sessionGeneration || envelope.clientGeneration || 1})`);
    res.json(signedResponse);
  } catch (err) {
    next(err);
  }
});

router.post('/logout', async (req, res, next) => {
  try {
    // @ts-ignore
    const { envelope, machineId } = req;
    const verifiedMachineId = machineId || envelope.machineId;
    await logout(envelope.sessionId, verifiedMachineId);
    console.log(`ℹ [Session] Logged out session ${envelope.sessionId} (Machine: ${verifiedMachineId})`);
    const signedResponse = await buildEnvelope({ success: true, loggedOut: true }, 1);
    res.json(signedResponse);
  } catch (err) {
    next(err);
  }
});

export default router;
