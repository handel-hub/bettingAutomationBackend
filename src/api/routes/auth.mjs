// @ts-check
import { Router } from 'express';
import { authenticate } from '../../app/authenticate.mjs';
import { buildEnvelope } from '../../protocol/envelope.mjs';
import { ipRateLimiter, authAccountRateLimiter } from '../middleware/rate-limiter.mjs';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { getWebSessionPolicy } from '../../config/session-policy.mjs';

const router = Router();

router.post('/init', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : (req.body || {});
    const {
      email,
      password,
      machineId,
      protocolVersion,
      clientNonce,
      machineProof,
      clientType,
      sessionType,
      deviceId,
      deviceName,
      clientVersion,
    } = payload;

    const hasExplicitMachineId =
      Object.prototype.hasOwnProperty.call(payload, 'machineId') &&
      machineId !== undefined &&
      machineId !== null;
    const hasMachineProof = machineProof !== undefined && machineProof !== null;
    const requestedType = String(clientType || sessionType || '').trim().toUpperCase();
    const isDesktopIntent =
      hasExplicitMachineId ||
      hasMachineProof ||
      requestedType === 'DESKTOP' ||
      requestedType === 'MACHINE';
    const resolvedAuthIntent = isDesktopIntent
      ? 'DESKTOP'
      : (requestedType === 'WEB_APP' || requestedType === 'ANDROID' ? requestedType : 'WEB');

    if (!email || !password) {
      const err = /** @type {any} */ (new Error('Missing credentials'));
      err.status = 400;
      err.code = 'VALIDATION';
      throw err;
    }
    
    const authResult = await authenticate(
      email,
      password,
      hasExplicitMachineId ? machineId : null,
      protocolVersion || 2,
      clientNonce || 'dummy',
      machineProof || null,
      {
        authIntent: resolvedAuthIntent,
        deviceId: typeof deviceId === 'string' && deviceId.trim() ? deviceId.trim().slice(0, 128) : null,
        deviceName: typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim().slice(0, 120) : null,
        clientVersion: typeof clientVersion === 'string' && clientVersion.trim() ? clientVersion.trim().slice(0, 40) : null,
        clientIp: req.ip || null,
      }
    );
    
    const responsePayload = {
      ...authResult,
      nonceValidated: true
    };
    
    const generationNum = Number(authResult.sessionGeneration || 1);
    const signedResponse = await buildEnvelope(responsePayload, generationNum);
    
    console.log(`✓ [Auth] Operator "${email}" logged in successfully (Session: ${authResult.sessionId}, Status: ${authResult.status}, Machine: ${machineId || 'none'})`);

    res.json({
      ...signedResponse,
      ...responsePayload
    });
  } catch (err) {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    console.warn(`⚠ [Auth] Login failed for "${payload?.email || 'unknown'}": ${err.message}`);
    next(err);
  }
});

router.post('/register', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    const { email, password, name, machineId, protocolVersion, clientNonce } = payload || {};

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || typeof email !== 'string' || !emailRegex.test(email.trim())) {
      const err = /** @type {any} */ (new Error('A valid email address (e.g. operator@domain.com) is required'));
      err.status = 400;
      err.code = 'INVALID_EMAIL';
      throw err;
    }

    if (!password || typeof password !== 'string' || password.length < 8) {
      const err = /** @type {any} */ (new Error('Password must be at least 8 characters long'));
      err.status = 400;
      err.code = 'WEAK_PASSWORD';
      throw err;
    }

    const normalizedEmail = email.trim().toLowerCase();
    const { getPool } = await import('../../persistence/connection.mjs');
    const { hashPassword } = await import('../../crypto/hashing.mjs');
    const pool = getPool();

    const existing = await pool.query('SELECT account_id FROM accounts WHERE LOWER(email) = $1', [normalizedEmail]);
    if (existing.rows.length > 0) {
      const err = /** @type {any} */ (new Error('An account with this email already exists'));
      err.status = 409;
      err.code = 'ACCOUNT_ALREADY_EXISTS';
      throw err;
    }

    const passwordHash = await hashPassword(password);
    const insertRes = await pool.query(
      `INSERT INTO accounts (email, credentials_hash, status) VALUES ($1, $2, 'ACTIVE') RETURNING account_id`,
      [normalizedEmail, passwordHash]
    );
    const accountId = insertRes.rows[0].account_id;

    const operatorName = (name && typeof name === 'string' && name.trim())
      ? name.trim()
      : normalizedEmail.split('@')[0];

    await pool.query(
      `INSERT INTO operator_settings (account_id, name)
       VALUES ($1, $2)
       ON CONFLICT (account_id) DO NOTHING`,
      [accountId, operatorName]
    );

    const { generateAndSendOtp, OTP_PURPOSES } = await import('../../domain/otp/service.mjs');
    await generateAndSendOtp({
      accountId,
      email: normalizedEmail,
      purpose: OTP_PURPOSES.VERIFY_EMAIL
    });

    console.log(`✓ [Auth] Operator "${normalizedEmail}" registered (Account: ${accountId}, Email verification pending)`);

    res.status(201).json({
      accountId,
      email: normalizedEmail,
      emailVerified: false,
      verificationRequired: true
    });
  } catch (err) {
    next(err);
  }
});

router.post('/verify-email/request', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    const rawEmail = payload?.email;
    if (!rawEmail || typeof rawEmail !== 'string') {
      return res.status(400).json({ error: { code: 'INVALID_EMAIL', message: 'Valid email is required' } });
    }
    const normalizedEmail = rawEmail.trim().toLowerCase();
    const { getPool } = await import('../../persistence/connection.mjs');
    const pool = getPool();
    const accRes = await pool.query(
      'SELECT account_id, email, email_verified_at FROM accounts WHERE LOWER(email) = $1',
      [normalizedEmail]
    );

    if (accRes.rows.length > 0 && !accRes.rows[0].email_verified_at) {
      const { generateAndSendOtp, OTP_PURPOSES } = await import('../../domain/otp/service.mjs');
      await generateAndSendOtp({
        accountId: accRes.rows[0].account_id,
        email: normalizedEmail,
        purpose: OTP_PURPOSES.VERIFY_EMAIL
      });
    }

    return res.status(200).json({ sent: true, cooldownSeconds: 60 });
  } catch (err) {
    return next(err);
  }
});

router.post('/verify-email/confirm', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    const { email, code } = payload || {};
    if (!email || !code) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'email and code are required' } });
    }

    const { verifyAndConsumeOtp, OTP_PURPOSES } = await import('../../domain/otp/service.mjs');
    const { accountId } = await verifyAndConsumeOtp({
      email: String(email),
      purpose: OTP_PURPOSES.VERIFY_EMAIL,
      code: String(code)
    });

    const { getPool } = await import('../../persistence/connection.mjs');
    const pool = getPool();
    const accUpdate = await pool.query(
      `UPDATE accounts
       SET email_verified_at = COALESCE(email_verified_at, now()),
           updated_at = now()
       WHERE account_id = $1
       RETURNING account_id, email, email_verified_at`,
      [accountId]
    );
    const settingsRes = await pool.query(
      'SELECT name FROM operator_settings WHERE account_id = $1',
      [accountId]
    );

    const webPolicy = getWebSessionPolicy();
    const sessRes = await pool.query(
      `INSERT INTO sessions (account_id, machine_id, session_type, status, session_generation, renew_after, expires_at)
       VALUES ($1, NULL, 'WEB', 'AUTHENTICATED', 1, $2, $3)
       RETURNING session_id`,
      [accountId, webPolicy.renewAfter, webPolicy.expiresAt]
    );

    const accountRow = accUpdate.rows[0];
    return res.status(200).json({
      verified: true,
      accountId,
      sessionId: sessRes.rows[0].session_id,
      sessionType: webPolicy.sessionType,
      sessionLifetimeMs: webPolicy.lifetimeMs,
      expiresAt: webPolicy.expiresAt.toISOString(),
      renewAfter: webPolicy.renewAfter.toISOString(),
      user: {
        id: accountId,
        name: settingsRes.rows[0]?.name || accountRow?.email?.split('@')[0] || 'User',
        email: accountRow?.email || String(email).trim().toLowerCase(),
        emailVerified: true
      }
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/logout', operatorAuth, async (req, res, next) => {
  try {
    // @ts-ignore
    const sessionId = req.sessionId;
    // @ts-ignore
    const accountId = req.accountId;
    // @ts-ignore
    const machineId = req.machineId || null;

    if (!sessionId || !accountId) {
      return res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Operator authentication required. Valid session context missing.'
        }
      });
    }

    const { logout } = await import('../../domain/session/service.mjs');
    const revoked = await logout(sessionId, machineId, accountId);
    if (!revoked) {
      return res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Session is invalid, expired, or already logged out.'
        }
      });
    }
    return res.status(200).json({ loggedOut: true });
  } catch (err) {
    return next(err);
  }
});

router.post('/forgot-password', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    const rawEmail = payload?.email;
    if (!rawEmail || typeof rawEmail !== 'string') {
      return res.status(400).json({ error: { code: 'INVALID_EMAIL', message: 'Valid email is required' } });
    }

    const normalizedEmail = rawEmail.trim().toLowerCase();
    const { getPool } = await import('../../persistence/connection.mjs');
    const pool = getPool();
    const accRes = await pool.query(
      `SELECT account_id, email FROM accounts WHERE LOWER(email) = $1 AND status = 'ACTIVE'`,
      [normalizedEmail]
    );

    if (accRes.rows.length > 0) {
      const { generateAndSendOtp, OTP_PURPOSES } = await import('../../domain/otp/service.mjs');
      await generateAndSendOtp({
        accountId: accRes.rows[0].account_id,
        email: normalizedEmail,
        purpose: OTP_PURPOSES.RESET_PASSWORD
      });
    }

    return res.status(200).json({
      message: 'If an account exists for that email, a password recovery code has been sent.'
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/reset-password', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const payload = (req.body && req.body.payload && typeof req.body.payload === 'object') ? req.body.payload : req.body;
    const { email, code, newPassword } = payload || {};
    if (!email || !code || !newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      return res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'email, code, and newPassword (min 8 chars) are required' }
      });
    }

    const { verifyAndConsumeOtp, OTP_PURPOSES } = await import('../../domain/otp/service.mjs');
    const { accountId, email: verifiedEmail } = await verifyAndConsumeOtp({
      email: String(email),
      purpose: OTP_PURPOSES.RESET_PASSWORD,
      code: String(code)
    });

    const { hashPassword } = await import('../../crypto/hashing.mjs');
    const { withTransaction } = await import('../../persistence/transaction.mjs');
    const passwordHash = await hashPassword(newPassword);

    await withTransaction('READ COMMITTED', async (client) => {
      await client.query(
        `UPDATE accounts SET credentials_hash = $2, updated_at = now() WHERE account_id = $1`,
        [accountId, passwordHash]
      );
      await client.query(
        `UPDATE sessions SET status = 'REVOKED' WHERE account_id = $1 AND status IN ('AUTHENTICATED', 'PARTIAL')`,
        [accountId]
      );
    });

    const { sendPasswordChangedNotice } = await import('../../domain/email/service.mjs');
    await sendPasswordChangedNotice({ to: verifiedEmail }).catch(() => {});

    return res.status(200).json({ reset: true });
  } catch (err) {
    return next(err);
  }
});

export default router;
