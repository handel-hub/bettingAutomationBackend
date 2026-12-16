// @ts-check
import crypto from 'crypto';
import { getPool } from '../../persistence/connection.mjs';
import { withTransaction } from '../../persistence/transaction.mjs';
import { sendVerificationOtp, sendPasswordResetOtp } from '../email/service.mjs';
import { isPlaceholderSecret } from '../../config/schema.mjs';

export const OTP_PURPOSES = {
  VERIFY_EMAIL: 'VERIFY_EMAIL',
  RESET_PASSWORD: 'RESET_PASSWORD'
};

const OTP_EXPIRY_MINUTES = 10;
const OTP_COOLDOWN_SECONDS = 60;
const OTP_MAX_ATTEMPTS = 5;
const DEV_ONLY_OTP_HMAC_SECRET = 'default_dev_otp_hmac_secret_32_bytes_long';

export function getOtpHmacSecret(env = process.env) {
  const configured = typeof env.OTP_HMAC_SECRET === 'string' ? env.OTP_HMAC_SECRET.trim() : '';
  const isProd = env.NODE_ENV === 'production';

  if (isProd) {
    if (!configured || configured.length < 32 || isPlaceholderSecret(configured)) {
      throw new Error('OTP_HMAC_SECRET must be explicitly configured (>= 32 chars, non-default) in production.');
    }
    return configured;
  }

  if (configured) {
    return configured;
  }
  return DEV_ONLY_OTP_HMAC_SECRET;
}

/**
 * Compute keyed HMAC-SHA256 for an OTP bound to accountId and purpose.
 * @param {string} accountId
 * @param {string} purpose
 * @param {string} code
 * @returns {string}
 */
export function hashOtpCode(accountId, purpose, code) {
  return crypto
    .createHmac('sha256', getOtpHmacSecret())
    .update(`${purpose}:${accountId}:${code}`)
    .digest('hex');
}

/**
 * Constant-time comparison of two hex digests.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/**
 * Generate a 6-digit numeric OTP.
 * @returns {string}
 */
export function generateOtpCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * Generate, persist, and email an OTP for the given account and purpose.
 * Enforces a 60s resend cooldown and invalidates prior unconsumed OTPs.
 * @param {{ accountId: string, email: string, purpose: 'VERIFY_EMAIL' | 'RESET_PASSWORD' }} params
 * @param {object} [deps]
 */
export async function generateAndSendOtp({ accountId, email, purpose }, deps = {}) {
  const pool = deps.pool || getPool();
  const normalizedEmail = email.trim().toLowerCase();

  // Check resend cooldown
  const recentRes = await pool.query(
    `SELECT created_at FROM email_otps
     WHERE account_id = $1 AND purpose = $2 AND consumed_at IS NULL
     ORDER BY created_at DESC LIMIT 1`,
    [accountId, purpose]
  );

  if (recentRes.rows.length > 0) {
    const elapsedMs = Date.now() - new Date(recentRes.rows[0].created_at).getTime();
    if (elapsedMs < OTP_COOLDOWN_SECONDS * 1000) {
      const err = /** @type {any} */ (new Error('Please wait before requesting another verification code'));
      err.status = 429;
      err.code = 'OTP_COOLDOWN_ACTIVE';
      throw err;
    }
  }

  const code = (deps.generateCode || generateOtpCode)();
  const codeHash = hashOtpCode(accountId, purpose, code);
  const expiresAt = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

  await (deps.withTx || withTransaction)('READ COMMITTED', async (client) => {
    await client.query(
      `UPDATE email_otps
       SET consumed_at = now()
       WHERE account_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
      [accountId, purpose]
    );

    await client.query(
      `INSERT INTO email_otps (account_id, email, purpose, code_hash, expires_at, max_attempts)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [accountId, normalizedEmail, purpose, codeHash, expiresAt, OTP_MAX_ATTEMPTS]
    );
  });

  if (purpose === OTP_PURPOSES.VERIFY_EMAIL) {
    await (deps.sendVerificationOtp || sendVerificationOtp)({ to: normalizedEmail, code, expiresMinutes: OTP_EXPIRY_MINUTES }, deps);
  } else {
    await (deps.sendPasswordResetOtp || sendPasswordResetOtp)({ to: normalizedEmail, code, expiresMinutes: OTP_EXPIRY_MINUTES }, deps);
  }

  return { sent: true, expiresMinutes: OTP_EXPIRY_MINUTES };
}

/**
 * Verify and consume an OTP atomically inside a SERIALIZABLE transaction.
 * @param {{ email: string, purpose: 'VERIFY_EMAIL' | 'RESET_PASSWORD', code: string }} params
 * @param {object} [deps]
 * @returns {Promise<{ accountId: string, email: string }>}
 */
export async function verifyAndConsumeOtp({ email, purpose, code }, deps = {}) {
  const normalizedEmail = email.trim().toLowerCase();
  const trimmedCode = String(code || '').trim();

  return (deps.withTx || withTransaction)('SERIALIZABLE', async (client) => {
    const res = await client.query(
      `SELECT otp_id, account_id, email, code_hash, expires_at, attempt_count, max_attempts
       FROM email_otps
       WHERE LOWER(email) = $1 AND purpose = $2 AND consumed_at IS NULL
       ORDER BY created_at DESC
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail, purpose]
    );

    if (res.rows.length === 0) {
      const err = /** @type {any} */ (new Error('Invalid or expired verification code'));
      err.status = 400;
      err.code = 'INVALID_OR_EXPIRED_OTP';
      throw err;
    }

    const row = res.rows[0];
    if (new Date(row.expires_at) <= new Date() || row.attempt_count >= row.max_attempts) {
      await client.query('UPDATE email_otps SET consumed_at = now() WHERE otp_id = $1', [row.otp_id]);
      const err = /** @type {any} */ (new Error('Invalid or expired verification code'));
      err.status = 400;
      err.code = 'INVALID_OR_EXPIRED_OTP';
      throw err;
    }

    const expectedHash = hashOtpCode(row.account_id, purpose, trimmedCode);
    if (!timingSafeEqualHex(row.code_hash, expectedHash)) {
      const nextAttempts = Number(row.attempt_count) + 1;
      await client.query(
        `UPDATE email_otps
         SET attempt_count = $2,
             consumed_at = CASE WHEN $2 >= max_attempts THEN now() ELSE NULL END
         WHERE otp_id = $1`,
        [row.otp_id, nextAttempts]
      );
      const err = /** @type {any} */ (new Error('Invalid or expired verification code'));
      err.status = 400;
      err.code = 'INVALID_OR_EXPIRED_OTP';
      throw err;
    }

    await client.query('UPDATE email_otps SET consumed_at = now() WHERE otp_id = $1', [row.otp_id]);
    return { accountId: row.account_id, email: row.email };
  });
}
