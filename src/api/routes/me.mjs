import express from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { applySettingsIntent } from '../../domain/settings/service.mjs';

const router = express.Router();

router.get('/', operatorAuth, async (req, res, next) => {
  try {
    const accountId = req.auth.accountId;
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
    const accountId = req.auth.accountId;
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
      currentSessionId: req.auth.sessionId,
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

router.post('/password', operatorAuth, async (req, res, next) => {
  try {
    const currentPassword = req.body?.currentPassword ?? req.body?.current_password;
    const newPassword = req.body?.newPassword ?? req.body?.new_password;
    const result = await applySettingsIntent({
      accountId: req.auth.accountId,
      intentType: 'UPDATE_PASSWORD',
      payload: { currentPassword, newPassword },
      stepUpSecret: currentPassword,
      currentSessionId: req.auth.sessionId,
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
      accountId: req.auth.accountId,
      intentType: 'DELETE_ACCOUNT',
      payload: { currentPassword: password },
      stepUpSecret: password,
      currentSessionId: req.auth.sessionId,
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
