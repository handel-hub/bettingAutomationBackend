// @ts-check
import { parseAllowedOrigins } from '../../utils/cors.mjs';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Validate a checkout returnUrl and preserve its exact validated origin.
 * Never rewrites 127.0.0.1 <-> localhost, never permits arbitrary untrusted origins,
 * and enforces HTTPS + non-loopback configured origins in production.
 *
 * @param {string} rawReturnUrl
 * @returns {{ ok: true, url: string, origin: string } | { ok: false, message: string }}
 */
export function validateCheckoutReturnUrl(rawReturnUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawReturnUrl));
  } catch {
    return { ok: false, message: 'Invalid returnUrl format' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, message: 'returnUrl must use http or https protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: 'returnUrl must not contain embedded credentials' };
  }

  const isProduction = process.env.NODE_ENV === 'production';
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);

  if (isProduction) {
    if (parsed.protocol !== 'https:') {
      return { ok: false, message: 'returnUrl must use https:// in production' };
    }
    if (isLoopback) {
      return { ok: false, message: 'returnUrl cannot reference a loopback host in production' };
    }
  }

  const allowedOrigins = new Set();
  const siteUrl = typeof process.env.SITE_URL === 'string' ? process.env.SITE_URL.trim() : '';
  if (siteUrl) {
    try {
      allowedOrigins.add(new URL(siteUrl).origin);
    } catch {
      // Ignore malformed SITE_URL; handled by config schema
    }
  }

  for (const origin of parseAllowedOrigins(process.env.CORS_ORIGIN).origins) {
    allowedOrigins.add(origin);
  }
  for (const origin of parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS).origins) {
    allowedOrigins.add(origin);
  }
  for (const origin of parseAllowedOrigins(process.env.ALLOWED_ORIGINS).origins) {
    allowedOrigins.add(origin);
  }

  const isExplicitlyAllowed = allowedOrigins.has(parsed.origin);
  if (isProduction) {
    if (!isExplicitlyAllowed) {
      return { ok: false, message: 'returnUrl origin is not in configured allowed frontend origins' };
    }
  } else {
    if (!isExplicitlyAllowed && !isLoopback) {
      return { ok: false, message: 'returnUrl origin is not allowed' };
    }
  }

  return { ok: true, url: parsed.toString(), origin: parsed.origin };
}
