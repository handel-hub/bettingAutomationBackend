// @ts-check
import { buildEnvelope } from '../../protocol/envelope.mjs';
import { rootLogger } from '../../utils/Logger.mjs';
import { getContext } from '../../utils/context.mjs';

const errLogger = rootLogger.child({ component: 'ErrorHandler' });

/**
 * Standardized Machine-Readable Error Taxonomy Registry
 */
const ERROR_TAXONOMY = {
  // Authentication & Replay
  NONCE_EXPIRED: {
    status: 400,
    code: 'BE_AUTH_NONCE_EXPIRED',
    legacyCode: 'NONCE_EXPIRED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Request timestamp expired or out of bounds (±30s drift)'
  },
  NONCE_REPLAYED: {
    status: 409,
    code: 'BE_AUTH_NONCE_REPLAYED',
    legacyCode: 'NONCE_REPLAYED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Nonce has already been consumed'
  },
  INVALID_SIGNATURE: {
    status: 401,
    code: 'BE_AUTH_INVALID_SIGNATURE',
    legacyCode: 'INVALID_SIGNATURE',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Cryptographic signature verification failed'
  },
  INVALID_CREDENTIALS: {
    status: 401,
    code: 'BE_AUTH_INVALID_CREDENTIALS',
    legacyCode: 'INVALID_CREDENTIALS',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Invalid email or password'
  },
  AUTH_FAILED: {
    status: 401,
    code: 'BE_AUTH_INVALID_CREDENTIALS',
    legacyCode: 'AUTH_FAILED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Invalid email or password'
  },
  SESSION_EXPIRED: {
    status: 401,
    code: 'BE_AUTH_SESSION_EXPIRED',
    legacyCode: 'SESSION_EXPIRED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Session has expired; re-authentication required'
  },
  SESSION_REVOKED: {
    status: 403,
    code: 'BE_AUTH_SESSION_REVOKED',
    legacyCode: 'SESSION_REVOKED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Session or authorization lease has been revoked'
  },
  CORS_ORIGIN_DENIED: {
    status: 403,
    code: 'BE_AUTH_CORS_ORIGIN_DENIED',
    legacyCode: 'CORS_ORIGIN_DENIED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Origin not allowed by CORS policy'
  },
  MACHINE_NOT_FOUND: {
    status: 403,
    code: 'BE_AUTH_MACHINE_NOT_FOUND',
    legacyCode: 'MACHINE_NOT_FOUND',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Machine identity not registered'
  },
  MACHINE_REVOKED: {
    status: 403,
    code: 'BE_AUTH_MACHINE_REVOKED',
    legacyCode: 'MACHINE_REVOKED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Machine has been revoked by security policy'
  },
  ACCOUNT_LOCKED: {
    status: 423,
    code: 'BE_AUTH_ACCOUNT_LOCKED',
    legacyCode: 'ACCOUNT_LOCKED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Account is locked due to security policy'
  },

  // Concurrency & Generation
  GENERATION_MISMATCH: {
    status: 409,
    code: 'BE_REV_GENERATION_MISMATCH',
    legacyCode: 'GENERATION_MISMATCH',
    category: 'CONCURRENCY',
    retryable: false,
    message: 'Client generation does not match authoritative state'
  },
  EPOCH_MISMATCH: {
    status: 409,
    code: 'BE_REV_EPOCH_MISMATCH',
    legacyCode: 'EPOCH_MISMATCH',
    category: 'CONCURRENCY',
    retryable: false,
    message: 'Server epoch mismatch; state re-synchronization required'
  },
  RESOURCE_LOCKED: {
    status: 423,
    code: 'BE_STATE_RESOURCE_LOCKED',
    legacyCode: 'RESOURCE_LOCKED',
    category: 'CONCURRENCY',
    retryable: true,
    message: 'Resource temporarily locked by concurrent operation'
  },

  // Licensing & Permissions
  ENTITLEMENT_EXCEEDED: {
    status: 403,
    code: 'BE_PERM_ENTITLEMENT_EXCEEDED',
    legacyCode: 'ENTITLEMENT_EXCEEDED',
    category: 'LICENSING',
    retryable: false,
    message: 'Operation exceeds subscription entitlement bounds'
  },
  LICENSE_EXPIRED: {
    status: 403,
    code: 'BE_PERM_LICENSE_EXPIRED',
    legacyCode: 'LICENSE_EXPIRED',
    category: 'LICENSING',
    retryable: false,
    message: 'Active license required for this operation'
  },
  REQUIRES_STEP_UP: {
    status: 403,
    code: 'BE_PERM_STEP_UP_REQUIRED',
    legacyCode: 'REQUIRES_STEP_UP',
    category: 'SECURITY',
    retryable: false,
    message: 'Step-up challenge required for this operation'
  },
  SEAT_LIMIT_EXCEEDED: {
    status: 403,
    code: 'SEAT_LIMIT_EXCEEDED',
    legacyCode: 'SEAT_LIMIT_EXCEEDED',
    category: 'AUTHORIZATION',
    retryable: false,
    message: 'Maximum registered workstations reached for this account'
  },
  CURRENT_MACHINE_PROTECTED: {
    status: 403,
    code: 'CURRENT_MACHINE_PROTECTED',
    legacyCode: 'CURRENT_MACHINE_PROTECTED',
    category: 'AUTHORIZATION',
    retryable: false,
    message: 'Cannot deactivate the current workstation from seat recovery'
  },
  SEAT_RECOVERY_TOKEN_INVALID: {
    status: 401,
    code: 'SEAT_RECOVERY_TOKEN_INVALID',
    legacyCode: 'SEAT_RECOVERY_TOKEN_INVALID',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Invalid or missing seat recovery token'
  },
  SEAT_RECOVERY_TOKEN_EXPIRED: {
    status: 401,
    code: 'SEAT_RECOVERY_TOKEN_EXPIRED',
    legacyCode: 'SEAT_RECOVERY_TOKEN_EXPIRED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Seat recovery token has expired'
  },
  SEAT_RECOVERY_TOKEN_CONSUMED: {
    status: 401,
    code: 'SEAT_RECOVERY_TOKEN_CONSUMED',
    legacyCode: 'SEAT_RECOVERY_TOKEN_CONSUMED',
    category: 'AUTHENTICATION',
    retryable: false,
    message: 'Seat recovery token has already been used'
  },

  // Validation & Conflict
  INVALID_FORMAT: {
    status: 400,
    code: 'BE_VAL_SCHEMA_VIOLATION',
    legacyCode: 'INVALID_FORMAT',
    category: 'VALIDATION',
    retryable: false,
    message: 'Payload format violates boundary contract schema'
  },
  ACCOUNT_EXISTS: {
    status: 409,
    code: 'BE_STATE_ACCOUNT_EXISTS',
    legacyCode: 'ACCOUNT_EXISTS',
    category: 'CONFLICT',
    retryable: false,
    message: 'Account with this platform and username already exists'
  },

  // System & Availability
  RATE_LIMIT_EXCEEDED: {
    status: 429,
    code: 'BE_RATE_LIMIT_EXCEEDED',
    legacyCode: 'RATE_LIMIT_EXCEEDED',
    category: 'RATE_LIMIT',
    retryable: true,
    message: 'Rate limit exceeded'
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    code: 'BE_SYS_SERVICE_UNAVAILABLE',
    legacyCode: 'SERVICE_UNAVAILABLE',
    category: 'SYSTEM',
    retryable: true,
    message: 'Service or security gateway temporarily unavailable'
  }
};

/**
 * Global error handler middleware that emits standard BE_* error taxonomy
 * and wraps responses in signed envelopes when handling envelope requests.
 * 
 * @param {Error & { status?: number; code?: string }} err 
 * @param {import('express').Request} req 
 * @param {import('express').Response} res 
 * @param {import('express').NextFunction} next 
 */
export async function errorHandler(err, req, res, next) {
  const errText = `${err.message || ''} ${err.code || ''}`;
  let matched = null;

  for (const [key, mapping] of Object.entries(ERROR_TAXONOMY)) {
    if (err.code === key || err.code === mapping.code || errText.includes(key)) {
      matched = mapping;
      break;
    }
  }

  let statusCode = err.status || err.statusCode || (matched ? matched.status : 500);
  if (!Number.isInteger(statusCode) || statusCode < 400 || statusCode > 599) {
    statusCode = 500;
  }

  let code = matched ? matched.code : (err.code || 'BE_SYS_INTERNAL_ERROR');
  let legacyCode = matched ? matched.legacyCode : (err.code || 'INTERNAL_ERROR');
  let category = matched
    ? matched.category
    : statusCode === 401
      ? 'AUTHENTICATION'
      : statusCode === 403 || statusCode === 423
        ? 'AUTHORIZATION'
        : statusCode === 400
          ? 'VALIDATION'
          : statusCode === 409
            ? 'CONFLICT'
            : statusCode === 402
              ? 'PAYMENT'
              : statusCode === 429
                ? 'RATE_LIMIT'
                : 'SYSTEM';
  let retryable = matched ? matched.retryable : (statusCode >= 500 || statusCode === 429);
  let message = err.message || (matched ? matched.message : 'An internal error occurred');

  if (!matched) {
    if (err.code === '23505' || errText.includes('unique constraint') || errText.includes('already exists')) {
      statusCode = 409;
      code = 'BE_STATE_ACCOUNT_EXISTS';
      legacyCode = 'ACCOUNT_EXISTS';
      category = 'CONFLICT';
      retryable = false;
      message = 'A resource with these unique attributes already exists';
    } else if (err.code === '22P02' || err.code === '23514') {
      statusCode = 400;
      code = 'BE_VAL_SCHEMA_VIOLATION';
      legacyCode = 'INVALID_FORMAT';
      category = 'VALIDATION';
      retryable = false;
      message = err.code === '23514' ? 'Input violates allowed domain constraints' : 'Invalid identifier or input format';
    } else if (errText.includes('UNAUTHORIZED') || statusCode === 401) {
      statusCode = 401;
      code = err.code || 'BE_AUTH_UNAUTHORIZED';
      legacyCode = err.code || 'UNAUTHORIZED';
      category = 'AUTHENTICATION';
      retryable = false;
    } else if (errText.includes('CLONE_SUSPECTED')) {
      statusCode = 403;
      code = 'BE_AUTH_CLONE_SUSPECTED';
      legacyCode = 'CLONE_SUSPECTED';
      category = 'AUTHENTICATION';
      retryable = false;
    }
  }

  // Never expose raw DB details, internal exceptions, file paths, or stack hints on 5xx responses
  if (statusCode >= 500) {
    const SAFE_5XX_PREFIXES = ['PROVIDER_', 'CHECKOUT_', 'BE_SYS_', 'EMAIL_CONFIG_', 'CONFIGURATION_'];
    const hasSafeDomainCode = typeof err.code === 'string' && SAFE_5XX_PREFIXES.some((p) => err.code.startsWith(p));
    if (matched) {
      message = matched.message;
    } else if (hasSafeDomainCode && typeof err.message === 'string') {
      message = err.message
        .replace(/<[^>]*>/g, ' ')
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240) || 'Service temporarily unavailable';
    } else {
      code = matched ? matched.code : 'BE_SYS_INTERNAL_ERROR';
      legacyCode = matched ? matched.legacyCode : 'INTERNAL_ERROR';
      message = statusCode === 503 ? 'Service temporarily unavailable' : 'An internal server error occurred';
    }
  }

  const ctx = getContext();
  const traceId = ctx?.traceId || req.headers['x-request-id'] || req.headers['x-trace-id'] || req.envelope?.nonce || undefined;

  const logMeta = {
    event: 'error_response_emitted',
    errorCode: code,
    legacyCode,
    category,
    statusCode,
    retryable,
    route: req.originalUrl,
    method: req.method,
    traceId
  };

  // 5xx errors log at error level with stack trace; 4xx client errors log at warn level without noise
  if (statusCode >= 500) {
    errLogger.error({ ...logMeta, err }, `Internal Server Error [${code}]: ${err.message || message}`);
  } else {
    errLogger.warn(logMeta, `Client Operation Rejected [${code}]: ${message}`);
  }

  res.status(statusCode);

  const errorObj = {
    code,
    legacyCode,
    message,
    category,
    retryable,
    ...(err && typeof err === 'object' && err.fields && typeof err.fields === 'object' && !Array.isArray(err.fields)
      ? { fields: err.fields }
      : {}),
    timestamp: new Date().toISOString(),
    requestId: traceId
  };

  const seatRecoveryExtras = (code === 'SEAT_LIMIT_EXCEEDED' && err && typeof err === 'object')
    ? {
        ...(err.recoveryToken ? { recoveryToken: err.recoveryToken } : {}),
        ...(err.recoveryExpiresAt ? { recoveryExpiresAt: err.recoveryExpiresAt } : {}),
        ...(Array.isArray(err.machines) ? { machines: err.machines } : {}),
        ...(Number.isFinite(Number(err.maxMachines)) ? { maxMachines: Number(err.maxMachines) } : {})
      }
    : {};

  const lifecycleExtras = (err && typeof err === 'object' && err.deletionScheduledAt !== undefined)
    ? { deletionScheduledAt: err.deletionScheduledAt }
    : {};

  // If request was a signed Protocol Envelope, return signed envelope with error
  if (req.envelope || (req.body && req.body.version === 2)) {
    try {
      const signedError = await buildEnvelope({ error: errorObj, ...seatRecoveryExtras, ...lifecycleExtras }, 0);
      return res.json({
        ...signedError,
        error: errorObj,
        ...seatRecoveryExtras,
        ...lifecycleExtras
      });
    } catch (signErr) {
      errLogger.error({ event: 'error_sign_failed', signErr, traceId }, 'Failed to sign error response (KMS down?)');
      return res.status(503).json({
        error: {
          code: 'BE_SYS_SERVICE_UNAVAILABLE',
          legacyCode: 'SERVICE_UNAVAILABLE',
          message: 'Security gateway unavailable',
          category: 'SYSTEM',
          retryable: true,
          timestamp: new Date().toISOString()
        }
      });
    }
  }

  // Otherwise return standard JSON error
  return res.json({
    error: errorObj,
    ...seatRecoveryExtras,
    ...lifecycleExtras
  });
}
