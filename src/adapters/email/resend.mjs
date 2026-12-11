// @ts-check
import { Resend } from 'resend';

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Send a transactional email via Resend.
 * @param {{ apiKey: string, from: string, to: string, subject: string, html: string, text?: string, timeoutMs?: number }} params
 * @returns {Promise<{ accepted: boolean, messageId: string | null }>}
 */
export async function sendViaResend({ apiKey, from, to, subject, html, text, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!apiKey) {
    throw new Error('RESEND_API_KEY is not configured');
  }

  const resend = new Resend(apiKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const { data, error } = await resend.emails.send(
      { from, to, subject, html, text },
      { signal: controller.signal }
    );

    if (error) {
      const err = /** @type {any} */ (new Error(error.message || 'Resend email delivery failed'));
      err.code = 'EMAIL_PROVIDER_ERROR';
      err.status = 502;
      throw err;
    }

    return { accepted: true, messageId: data?.id || null };
  } finally {
    clearTimeout(timer);
  }
}
