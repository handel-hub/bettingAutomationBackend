import express from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { ipRateLimiter, authAccountRateLimiter } from '../middleware/rate-limiter.mjs';
import { getPool } from '../../persistence/connection.mjs';
import {
  processSettingsIntent as applySettingsIntent,
  cancelPendingAccountDeletion,
} from '../../domain/settings/service.mjs';

const router = express.Router();

router.get('/entitlements', operatorAuth, async (req, res, next) => {
  try {
    const accountId = req.accountId;
    const pool = getPool();
    const { getSystemEpoch } = await import('../../domain/system/epoch-store.mjs');
    const { computeCapabilities } = await import('../../domain/authorization/service.mjs');

    const licRes = await pool.query(
      `SELECT license_id, plan_id, status, capabilities, limits, expires_at, license_revision
       FROM licenses
       WHERE account_id = $1 AND status = 'VALID' AND (expires_at IS NULL OR expires_at > now())
       ORDER BY issued_at DESC
       LIMIT 1`,
      [accountId]
    );
    const license = licRes.rows[0] || null;
    const capabilities = license ? computeCapabilities(license) : [];
    const hasAccess = Boolean(license);
    const webAppAllowed = Boolean(hasAccess && capabilities.includes('CAP_WEB_ACCESS'));
    const limits = license?.limits && typeof license.limits === 'object' ? license.limits : {};
    const maxSeats = Number(limits.max_machines || limits.maxSeats || process.env.SEAT_LIMIT_MAX || 1);

    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      accountId,
      sessionType: req.sessionType || 'WEB',
      clientClass: req.clientClass || 'PORTAL',
      hasAccess,
      webAppAllowed,
      status: hasAccess ? 'VALID' : 'PAYMENT_REQUIRED',
      planId: license ? license.plan_id : 'none',
      capabilities,
      limits,
      maxSeats,
      serverEpoch: getSystemEpoch(),
      license: license ? {
        id: license.license_id,
        planId: license.plan_id,
        status: license.status,
        expiresAt: license.expires_at ? new Date(license.expires_at).toISOString() : null,
        entitlementVersion: license.license_revision || 1,
      } : null,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/', operatorAuth, async (req, res, next) => {
  try {
    const accountId = req.accountId;
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT a.account_id, a.email, a.email_verified_at, COALESCE(s.name, split_part(a.email, '@', 1)) AS name
       FROM accounts a
       LEFT JOIN operator_settings s ON s.account_id = a.account_id
       WHERE a.account_id = $1`,
      [accountId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    }
    const row = rows[0];
    return res.status(200).json({
      id: row.account_id,
      name: row.name,
      email: row.email,
      emailVerified: Boolean(row.email_verified_at),
    });
  } catch (err) {
    return next(err);
  }
});

function respondWithIntentRejection(res, result, fallbackMessage) {
  if (result?.status === 'CHALLENGE_FAILED') {
    return res.status(403).json({
      error: { code: 'FORBIDDEN', message: result.message || fallbackMessage },
    });
  }
  return res.status(400).json({
    error: { code: 'VALIDATION', message: result?.message || fallbackMessage },
  });
}

router.patch('/', operatorAuth, async (req, res, next) => {
  try {
    const accountId = req.accountId;
    const rawName = req.body?.name;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Name is required', fields: { name: 'Enter your name.' } },
      });
    }
    if (name.length > 255) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION',
          message: 'Name must be 255 characters or fewer',
          fields: { name: 'Use 255 characters or fewer.' },
        },
      });
    }

    const result = await applySettingsIntent(
      accountId,
      { type: 'UPDATE_PROFILE', payload: { name } },
      { currentSessionId: req.sessionId }
    );
    if (result?.status !== 'ACCEPTED') {
      return respondWithIntentRejection(res, result, 'Unable to update profile');
    }

    const pool = getPool();
    const { rows } = await pool.query(
      'SELECT account_id, email, email_verified_at FROM accounts WHERE account_id = $1',
      [accountId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Account not found' } });
    }
    const row = rows[0];
    return res.status(200).json({
      id: row.account_id,
      name,
      email: row.email,
      emailVerified: Boolean(row.email_verified_at),
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/email/confirm', operatorAuth, async (req, res, next) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!code) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Verification code is required', fields: { code: 'Enter the 6-digit code.' } },
      });
    }
    const pool = getPool();
    const settingsRes = await pool.query(
      'SELECT pending_email, name FROM operator_settings WHERE account_id = $1',
      [req.accountId]
    );
    const pendingEmail = settingsRes.rows[0]?.pending_email;
    if (!pendingEmail) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'No pending email change found' },
      });
    }
    const { verifyAndConsumeOtp, OTP_PURPOSES } = await import('../../domain/otp/service.mjs');
    await verifyAndConsumeOtp({
      email: pendingEmail,
      purpose: OTP_PURPOSES.VERIFY_EMAIL,
      code,
    });
    await pool.query(
      `UPDATE accounts SET email = $1, email_verified_at = now(), updated_at = now() WHERE account_id = $2`,
      [pendingEmail, req.accountId]
    );
    await pool.query(
      `UPDATE operator_settings SET pending_email = NULL, updated_at = now() WHERE account_id = $1`,
      [req.accountId]
    );
    return res.status(200).json({
      id: req.accountId,
      name: settingsRes.rows[0]?.name || pendingEmail.split('@')[0],
      email: pendingEmail,
      emailVerified: true,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/password', operatorAuth, async (req, res, next) => {
  try {
    const rawCurrent = req.body?.currentPassword ?? req.body?.current_password;
    const rawNew = req.body?.newPassword ?? req.body?.new_password;
    const currentPassword = typeof rawCurrent === 'string' ? rawCurrent : '';
    const newPassword = typeof rawNew === 'string' ? rawNew : '';

    if (!currentPassword) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION',
          message: 'Current password is required',
          fields: { currentPassword: 'Enter your current password.' },
        },
      });
    }
    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION',
          message: 'New password must be at least 8 characters',
          fields: { newPassword: 'Use at least 8 characters.' },
        },
      });
    }

    const result = await applySettingsIntent(
      req.accountId,
      {
        type: 'UPDATE_PASSWORD',
        payload: { currentPassword, newPassword },
        stepUpSecret: currentPassword,
      },
      { currentSessionId: req.sessionId }
    );
    if (result?.status !== 'ACCEPTED') {
      return respondWithIntentRejection(
        res,
        result,
        result?.status === 'CHALLENGE_FAILED'
          ? 'Current password is incorrect'
          : 'Invalid password change request'
      );
    }
    return res.status(200).json({ updated: true });
  } catch (err) {
    return next(err);
  }
});

router.delete('/', operatorAuth, async (req, res, next) => {
  try {
    const rawPassword = req.body?.password ?? req.body?.currentPassword;
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    if (!password) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION',
          message: 'Current password confirmation is required',
          fields: { password: 'Enter your password.' },
        },
      });
    }

    const result = await applySettingsIntent(
      req.accountId,
      {
        type: 'DELETE_ACCOUNT',
        payload: { currentPassword: password },
        stepUpSecret: password,
      },
      { currentSessionId: req.sessionId }
    );
    if (result?.status !== 'ACCEPTED') {
      return respondWithIntentRejection(
        res,
        result,
        result?.status === 'CHALLENGE_FAILED'
          ? 'Incorrect password confirmation'
          : 'Invalid account deletion request'
      );
    }
    return res.status(200).json({
      deleted: true,
      accountStatus: 'PENDING_DELETION',
      deletionScheduledAt: result.data?.deletionScheduledAt || null,
    });
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'CONFLICT') {
      return res.status(err.status || err.statusCode || 409).json({
        error: {
          code: 'CONFLICT',
          message: err.message || 'Active subscription must be cancelled before deleting your account',
        },
      });
    }
    return next(err);
  }
});

router.post('/cancel-deletion', ipRateLimiter, authAccountRateLimiter, async (req, res, next) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    const rawPassword = req.body?.password ?? req.body?.currentPassword;
    const password = typeof rawPassword === 'string' ? rawPassword : '';
    if (!email || !password) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION',
          message: 'Email and current password are required to cancel account deletion',
        },
      });
    }
    const result = await cancelPendingAccountDeletion(email, password);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

export default router;
