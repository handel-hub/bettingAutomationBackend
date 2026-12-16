// @ts-check

export const DEFAULT_WEB_SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_MACHINE_SESSION_LIFETIME_MS = 2 * 60 * 60 * 1000; // 2 hours

/**
 * Parses a positive millisecond lifetime value or falls back to the authoritative default
 * only when unset/empty. Rejects non-numeric or sub-second overrides.
 *
 * @param {unknown} rawValue
 * @param {number} defaultMs
 * @param {string} varName
 * @returns {number}
 */
export function resolveSessionLifetimeMs(rawValue, defaultMs, varName) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return defaultMs;
  }
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num < 1000) {
    throw new Error(`${varName} must be a positive number >= 1000 ms`);
  }
  return Math.floor(num);
}

/**
 * Authoritative policy for WEB operator sessions (used by /auth/init without machineId
 * and /auth/verify-email/confirm). Controlled by SESSION_LIFETIME_MS (default 24h).
 *
 * @param {number} [nowMs]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getWebSessionPolicy(nowMs = Date.now(), env = process.env) {
  const lifetimeMs = resolveSessionLifetimeMs(
    env.SESSION_LIFETIME_MS,
    DEFAULT_WEB_SESSION_LIFETIME_MS,
    'SESSION_LIFETIME_MS'
  );
  const renewAfterMs = Math.floor(lifetimeMs / 2);
  return {
    sessionType: 'WEB',
    lifetimeMs,
    renewAfterMs,
    renewAfter: new Date(nowMs + renewAfterMs),
    expiresAt: new Date(nowMs + lifetimeMs),
  };
}

/**
 * Authoritative policy for MACHINE-bound desktop sessions and authorization leases
 * (used by /auth/init with machineId and /sessions/renew).
 * Controlled by MACHINE_SESSION_LIFETIME_MS (default 2h sliding window, 1h renew_after).
 *
 * @param {number} [nowMs]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getMachineSessionPolicy(nowMs = Date.now(), env = process.env) {
  const lifetimeMs = resolveSessionLifetimeMs(
    env.MACHINE_SESSION_LIFETIME_MS,
    DEFAULT_MACHINE_SESSION_LIFETIME_MS,
    'MACHINE_SESSION_LIFETIME_MS'
  );
  const renewAfterMs = Math.floor(lifetimeMs / 2);
  return {
    sessionType: 'MACHINE',
    lifetimeMs,
    renewAfterMs,
    renewAfter: new Date(nowMs + renewAfterMs),
    expiresAt: new Date(nowMs + lifetimeMs),
  };
}
