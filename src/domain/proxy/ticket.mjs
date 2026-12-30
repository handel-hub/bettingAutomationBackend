// @ts-check
import crypto from 'node:crypto';

export const DEFAULT_WISP_TICKET_TTL_SECONDS = 300;

/**
 * Resolves the HMAC secret used to sign/verify short-lived Wisp relay tickets.
 * Production should configure a dedicated WISP_TICKET_SECRET (>= 32 chars).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Buffer}
 */
function getTicketSigningKey(env = process.env) {
  const dedicated = env.WISP_TICKET_SECRET?.trim();
  if (dedicated && dedicated.length >= 16) {
    return crypto.createHash('sha256').update(`handel-wisp-ticket:${dedicated}`).digest();
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('WISP_TICKET_SECRET (>= 16 chars) is required in production for Wisp ticket signing');
  }
  const fallback = env.KMS_LOCAL_SECRET?.trim() || 'dev-only-wisp-ticket-secret-change-me';
  return crypto.createHash('sha256').update(`handel-wisp-ticket:${fallback}`).digest();
}

export function getWispTicketKeyFingerprint(env = process.env) {
  return crypto.createHash('sha256').update(getTicketSigningKey(env)).digest('hex').slice(0, 8);
}

/**
 * Mints a compact, stateless HMAC-SHA256 signed Wisp relay ticket.
 * Format: base64url(payloadJson).base64url(signature)
 *
 * @param {{ accountId: string, sessionId: string, sessionType?: string, ttlSeconds?: number }} input
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ ticket: string, expiresAt: string, ttlSeconds: number, jti: string }}
 */
export function mintWispTicket(input, env = process.env) {
  const configuredDefault = Number(env.WISP_TICKET_TTL_SECONDS) || DEFAULT_WISP_TICKET_TTL_SECONDS;
  const ttlSeconds = Math.min(300, Math.max(15, Number(input.ttlSeconds) || configuredDefault));
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + ttlSeconds;
  const jti = crypto.randomUUID();

  const payload = {
    sub: input.accountId,
    sid: input.sessionId,
    st: String(input.sessionType || 'WEB_APP').toUpperCase(),
    typ: 'WISP',
    jti,
    iat: nowSec,
    exp: expSec,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', getTicketSigningKey(env))
    .update(payloadB64)
    .digest('base64url');

  return {
    ticket: `${payloadB64}.${sigB64}`,
    expiresAt: new Date(expSec * 1000).toISOString(),
    ttlSeconds,
    jti,
  };
}

/**
 * Verifies a Wisp ticket signature and expiration without any database query.
 * @param {string} ticket
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ valid: true, claims: { sub: string, sid: string, st: string, typ: string, jti: string, iat: number, exp: number } } | { valid: false, reason: string }}
 */
export function verifyWispTicket(ticket, env = process.env) {
  if (!ticket || typeof ticket !== 'string') {
    return { valid: false, reason: 'MISSING_TICKET' };
  }
  const parts = ticket.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'MALFORMED_TICKET' };
  }

  try {
    const [payloadB64, sigB64] = parts;
    const expected = crypto
      .createHmac('sha256', getTicketSigningKey(env))
      .update(payloadB64)
      .digest();
    const provided = Buffer.from(sigB64, 'base64url');
    if (expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }

    const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!claims || claims.typ !== 'WISP' || !claims.sub || !claims.sid || typeof claims.exp !== 'number') {
      return { valid: false, reason: 'INVALID_CLAIMS' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (claims.exp <= nowSec) {
      return { valid: false, reason: 'TICKET_EXPIRED' };
    }

    return { valid: true, claims };
  } catch {
    return { valid: false, reason: 'MALFORMED_TICKET' };
  }
}
