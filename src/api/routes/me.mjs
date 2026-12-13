import express from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { processSettingsIntent as applySettingsIntent } from '../../domain/settings/service.mjs';

const router = express.Router();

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

router.patch('/', operatorAuth, async (req, res, next) => {
  try {
    const accountId = req.accountId;
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Name is required', fields: { name: 'Enter your name.' } },
      });
    }
    await applySettingsIntent({
      accountId,
      intentType: 'UPDATE_PROFILE',
      payload: { name },
      currentSessionId: req.sessionId,
      requestId: req.requestId,
    });
    const pool = getPool();
    const { rows } = await pool.query(
      'SELECT account_id, email, email_verified_at FROM accounts WHERE account_id = $1',
      [accountId]
    );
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
    const currentPassword = req.body?.currentPassword ?? req.body?.current_password;
    const newPassword = req.body?.newPassword ?? req.body?.new_password;
    const result = await applySettingsIntent({
      accountId: req.accountId,
      intentType: 'UPDATE_PASSWORD',
      payload: { currentPassword, newPassword },
      stepUpSecret: currentPassword,
      currentSessionId: req.sessionId,
      requestId: req.requestId,
    });
    if (result.status === 'CHALLENGE_FAILED') {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: result.message || 'Current password is incorrect' },
      });
    }
    if (result.status === 'REJECTED' || result.status === 'REQUIRES_STEP_UP') {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: result.message || 'Invalid password change request' },
      });
    }
    return res.status(200).json({ updated: true });
  } catch (err) {
    return next(err);
  }
});

router.delete('/', operatorAuth, async (req, res, next) => {
  try {
    const password = req.body?.password ?? req.body?.currentPassword;
    const result = await applySettingsIntent({
      accountId: req.accountId,
      intentType: 'DELETE_ACCOUNT',
      payload: { currentPassword: password },
      stepUpSecret: password,
      currentSessionId: req.sessionId,
      requestId: req.requestId,
    });
    if (result.status === 'CHALLENGE_FAILED') {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: result.message || 'Incorrect password confirmation' },
      });
    }
    return res.status(200).json({ deleted: true, deletionScheduledAt: result.data?.deletionScheduledAt });
  } catch (err) {
    return next(err);
  }
});

export default router;
