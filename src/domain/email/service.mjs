// @ts-check
import { sendViaResend } from '../../adapters/email/resend.mjs';
import { rootLogger } from '../../utils/Logger.mjs';

const emailLogger = rootLogger.child({ component: 'EmailService' });

function getEmailConfig() {
  return {
    apiKey: process.env.RESEND_API_KEY || '',
    from: process.env.EMAIL_FROM || 'HANDEL <noreply@notification.handel.bid>',
    nodeEnv: process.env.NODE_ENV || 'development'
  };
}

/**
 * Send an email using Resend in production or when RESEND_API_KEY is configured,
 * falling back to a safe no-op stub in development/test when unconfigured.
 * @param {{ to: string, subject: string, html: string, text: string }} payload
 * @param {{ sendFn?: typeof sendViaResend }} [deps]
 * @returns {Promise<{ accepted: boolean, messageId: string | null, stubbed?: boolean }>}
 */
export async function dispatchEmail(payload, deps = {}) {
  const { apiKey, from, nodeEnv } = getEmailConfig();
  const sendFn = deps.sendFn || sendViaResend;

  if (!apiKey) {
    if (nodeEnv === 'production') {
      const err = /** @type {any} */ (new Error('RESEND_API_KEY is required in production'));
      err.code = 'EMAIL_CONFIG_MISSING';
      err.status = 500;
      throw err;
    }
    emailLogger.info({ to: payload.to, subject: payload.subject }, 'Email stubbed (RESEND_API_KEY not set)');
    return { accepted: true, messageId: null, stubbed: true };
  }

  return sendFn({
    apiKey,
    from,
    to: payload.to,
    subject: payload.subject,
    html: payload.html,
    text: payload.text
  });
}

/**
 * @param {{ to: string, code: string, expiresMinutes?: number }} params
 * @param {object} [deps]
 */
export async function sendVerificationOtp({ to, code, expiresMinutes = 10 }, deps = {}) {
  return dispatchEmail({
    to,
    subject: 'Verify your HANDEL email address',
    html: `<p>Your HANDEL email verification code is: <strong>${code}</strong></p><p>This code expires in ${expiresMinutes} minutes.</p>`,
    text: `Your HANDEL email verification code is: ${code}. This code expires in ${expiresMinutes} minutes.`
  }, deps);
}

/**
 * @param {{ to: string, code: string, expiresMinutes?: number }} params
 * @param {object} [deps]
 */
export async function sendPasswordResetOtp({ to, code, expiresMinutes = 10 }, deps = {}) {
  return dispatchEmail({
    to,
    subject: 'Reset your HANDEL password',
    html: `<p>Your HANDEL password recovery code is: <strong>${code}</strong></p><p>This code expires in ${expiresMinutes} minutes. If you did not request this, you can ignore this email.</p>`,
    text: `Your HANDEL password recovery code is: ${code}. This code expires in ${expiresMinutes} minutes.`
  }, deps);
}

/**
 * @param {{ to: string }} params
 * @param {object} [deps]
 */
export async function sendPasswordChangedNotice({ to }, deps = {}) {
  return dispatchEmail({
    to,
    subject: 'Your HANDEL password was changed',
    html: `<p>Your HANDEL account password was recently changed. All active sessions have been signed out.</p>`,
    text: `Your HANDEL account password was recently changed. All active sessions have been signed out.`
  }, deps);
}
