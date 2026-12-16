// @ts-check
import os from 'node:os';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Dynamically resolves all active IPv4 addresses bound to the host system's network interfaces.
 * @returns {Set<string>}
 */
export function resolveSystemIPv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = new Set(['127.0.0.1']);

  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name] || []) {
      const family = typeof iface.family === 'string' ? iface.family : String(iface.family);
      if ((family === 'IPv4' || family === '4') && iface.address) {
        addresses.add(iface.address);
      }
    }
  }

  return addresses;
}

/**
 * Parses a comma-separated CORS_ALLOWED_ORIGINS value into normalized origins.
 * Strips whitespace and trailing slashes, rejects wildcards ('*') because
 * Access-Control-Allow-Credentials is enabled, and flags malformed origins.
 *
 * @param {string | undefined | null} rawValue
 */
export function parseAllowedOrigins(rawValue) {
  if (!rawValue || typeof rawValue !== 'string' || !rawValue.trim()) {
    return { valid: true, hasWildcard: false, hasLoopbackOrInsecure: false, invalidEntries: /** @type {string[]} */ ([]), origins: /** @type {string[]} */ ([]) };
  }

  const rawEntries = rawValue
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  let hasWildcard = false;
  let hasLoopbackOrInsecure = false;
  /** @type {string[]} */
  const invalidEntries = [];
  /** @type {Set<string>} */
  const origins = new Set();

  for (const entry of rawEntries) {
    if (entry === '*' || entry.includes('*')) {
      hasWildcard = true;
      invalidEntries.push(entry);
      continue;
    }

    try {
      const parsed = new URL(entry);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        invalidEntries.push(entry);
        continue;
      }
      if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
        invalidEntries.push(entry);
        continue;
      }
      if (parsed.protocol !== 'https:' || LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        hasLoopbackOrInsecure = true;
      }
      origins.add(parsed.origin.toLowerCase());
    } catch {
      invalidEntries.push(entry);
    }
  }

  return {
    valid: !hasWildcard && invalidEntries.length === 0,
    hasWildcard,
    hasLoopbackOrInsecure,
    invalidEntries,
    origins: Array.from(origins),
  };
}

/**
 * Validates whether an incoming HTTP or WebSocket Origin header is permitted.
 * Non-browser requests without an Origin header are permitted.
 * In development/test mode, localhost, 127.0.0.1, dynamically resolved system IPv4 addresses, and private LAN IPs are permitted.
 * In production, ONLY explicit validated origins from CORS_ALLOWED_ORIGINS are permitted (never wildcards or legacy defaults).
 *
 * @param {string | undefined | null} origin
 * @returns {boolean}
 */
export function isOriginAllowed(origin) {
  if (!origin) {
    return true;
  }

  const normalizedOrigin = String(origin).trim().replace(/\/+$/, '').toLowerCase();
  if (!normalizedOrigin || normalizedOrigin === 'null') {
    return false;
  }

  let parsedOrigin;
  try {
    parsedOrigin = new URL(normalizedOrigin);
    if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
      return false;
    }
  } catch {
    return false;
  }

  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    if (resolveSystemIPv4Addresses().has(parsedOrigin.hostname)) {
      return true;
    }

    if (
      normalizedOrigin.startsWith('http://localhost:') ||
      normalizedOrigin.startsWith('http://127.0.0.1:') ||
      normalizedOrigin.startsWith('http://[::1]:') ||
      normalizedOrigin === 'http://localhost' ||
      normalizedOrigin === 'http://127.0.0.1' ||
      /^http:\/\/(10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|192\.168\.)/.test(normalizedOrigin)
    ) {
      return true;
    }
  }

  const parsedAllowlist = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS);
  if (parsedAllowlist.hasWildcard || parsedAllowlist.origins.length === 0) {
    return false;
  }

  return parsedAllowlist.origins.includes(parsedOrigin.origin.toLowerCase());
}
