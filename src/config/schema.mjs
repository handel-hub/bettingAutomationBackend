// @ts-check
import { z } from 'zod';
import { parseAllowedOrigins } from '../utils/cors.mjs';
import {
  DEFAULT_MACHINE_SESSION_LIFETIME_MS,
  DEFAULT_WEB_SESSION_LIFETIME_MS,
} from './session-policy.mjs';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'default_webhook_secret',
  'default_keygen_key',
  'default_local_dev_secret_32_bytes_long',
  'default_dev_otp_hmac_secret_32_bytes_long',
  'changeme',
  'change-me',
  'change_me',
  'placeholder',
  'secret',
  'webhook_secret',
  'your_webhook_secret',
  'replace_me',
  'test_default_secret',
  'dummy_secret',
  'sk_test_placeholder',
  'flwseck_test_placeholder'
]);

/**
 * Returns true if the supplied value is empty or matches a known default/placeholder secret.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlaceholderSecret(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  return KNOWN_PLACEHOLDER_SECRETS.has(normalized) || normalized.startsWith('default_') || normalized.startsWith('replace_with_');
}

export const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().default(3001),
  SESSION_LIFETIME_MS: z.coerce.number().min(1000).default(DEFAULT_WEB_SESSION_LIFETIME_MS),
  MACHINE_SESSION_LIFETIME_MS: z.coerce.number().min(60_000).default(DEFAULT_MACHINE_SESSION_LIFETIME_MS),
  SITE_URL: z.string().optional(),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  KEYGEN_API_KEY: z.string().min(1).default('default_keygen_key'),
  KEYGEN_BASE_URL: z.string().optional().default('http://localhost:4000/v1'),
  KEYGEN_PRODUCT_TOKEN: z.string().optional(),
  KEYGEN_ACCOUNT_ID: z.string().optional(),
  PAYMENT_PROVIDER: z.enum(['paystack', 'flutterwave', 'stub']).default('paystack'),
  // Optional in schema so missing secrets fail explicitly per-provider instead of falling back to an unsafe default.
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).optional(),
  PAYSTACK_SECRET_KEY: z.string().min(1).optional(),
  PAYSTACK_PUBLIC_KEY: z.string().min(1).optional(),
  PAYSTACK_BASE_URL: z.string().url().optional(),
  FLW_SECRET_KEY: z.string().min(1).optional(),
  FLW_PUBLIC_KEY: z.string().min(1).optional(),
  FLW_ENCRYPTION_KEY: z.string().min(1).optional(),
  FLW_WEBHOOK_SECRET_HASH: z.string().min(1).optional(),
  FLW_BASE_URL: z.string().url().optional(),
  // Deprecated legacy webhook-only aliases (never used for encryption).
  FLW_SECRET_HASH: z.string().min(1).optional(),
  WEBHOOK_SECRET_HASH: z.string().min(1).optional(),
  KMS_PROVIDER: z.enum(['aws', 'local']).default('local'),
  KMS_LOCAL_SECRET: z.string().optional(),
  SERVER_EPOCH_FILE: z.string().optional(),
  UPLOAD_DIR: z.string().optional().default('/tmp/uploads'),
  LOG_LEVEL: z.string().optional().default('info'),
  CIRCUIT_BREAKER_THRESHOLD: z.coerce.number().default(10),
  CIRCUIT_BREAKER_WINDOW_MS: z.coerce.number().default(60000),
  SEAT_LIMIT_MAX: z.coerce.number().default(1),
  NONCE_TTL_SECONDS: z.coerce.number().default(30),
  ALLOW_TEST_PAYMENT_STUB: z.enum(['true', 'false']).optional().default('false'),
  ALLOW_TEST_PROVISIONING: z.enum(['true', 'false']).optional().default('false'),
  AUTO_SEED_TEST_DATA: z.enum(['true', 'false']).optional().default('false'),
  RESEND_API_KEY: z.string().min(1).optional(),
  EMAIL_FROM: z.string().min(1).optional().default('HANDEL <noreply@notification.handel.bid>'),
  OTP_HMAC_SECRET: z.string().optional()
}).superRefine((val, ctx) => {
  // OTP signing secret policy
  if (val.NODE_ENV === 'production') {
    if (!val.OTP_HMAC_SECRET || val.OTP_HMAC_SECRET.trim().length < 32 || isPlaceholderSecret(val.OTP_HMAC_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OTP_HMAC_SECRET'],
        message: 'OTP_HMAC_SECRET must be explicitly set (>= 32 chars, non-default) in production.'
      });
    }
  } else if (val.OTP_HMAC_SECRET !== undefined && val.OTP_HMAC_SECRET.trim() === '') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['OTP_HMAC_SECRET'],
      message: 'OTP_HMAC_SECRET cannot be blank when specified.'
    });
  }

  // Canonical frontend SITE_URL & CORS validation
  if (val.SITE_URL !== undefined && val.SITE_URL.trim() !== '') {
    try {
      const parsedSite = new URL(val.SITE_URL.trim());
      if (parsedSite.protocol !== 'http:' && parsedSite.protocol !== 'https:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SITE_URL'],
          message: 'SITE_URL must use http:// or https:// protocol.'
        });
      } else if (parsedSite.username || parsedSite.password) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['SITE_URL'],
          message: 'SITE_URL must not contain embedded credentials.'
        });
      } else if (val.NODE_ENV === 'production') {
        if (parsedSite.protocol !== 'https:') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['SITE_URL'],
            message: 'SITE_URL must use https:// in production.'
          });
        }
        if (LOOPBACK_HOSTS.has(parsedSite.hostname.toLowerCase())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['SITE_URL'],
            message: 'SITE_URL cannot reference a loopback host in production.'
          });
        }
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SITE_URL'],
        message: 'SITE_URL must be a valid URL.'
      });
    }
  } else if (val.NODE_ENV === 'production') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['SITE_URL'],
      message: 'SITE_URL must be explicitly configured in production.'
    });
  }

  const parsedCors = parseAllowedOrigins(val.CORS_ALLOWED_ORIGINS);
  if (parsedCors.hasWildcard) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CORS_ALLOWED_ORIGINS'],
      message: 'CORS_ALLOWED_ORIGINS must not contain wildcards ("*") when credentials are enabled.'
    });
  } else if (!parsedCors.valid) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['CORS_ALLOWED_ORIGINS'],
      message: `CORS_ALLOWED_ORIGINS contains invalid origin entries: ${parsedCors.invalidEntries.join(', ')}`
    });
  } else if (val.NODE_ENV === 'production') {
    if (parsedCors.origins.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ALLOWED_ORIGINS'],
        message: 'CORS_ALLOWED_ORIGINS must be explicitly configured with allowed HTTPS frontend origins in production.'
      });
    } else if (parsedCors.hasLoopbackOrInsecure) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CORS_ALLOWED_ORIGINS'],
        message: 'CORS_ALLOWED_ORIGINS cannot contain http:// or loopback origins in production.'
      });
    }
  }

  if (val.NODE_ENV === 'production') {
    if (
      val.KMS_PROVIDER === 'local' &&
      (!val.KMS_LOCAL_SECRET || val.KMS_LOCAL_SECRET.length < 32 || isPlaceholderSecret(val.KMS_LOCAL_SECRET))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['KMS_LOCAL_SECRET'],
        message: 'KMS_LOCAL_SECRET must be explicitly set (>= 32 chars, non-default) in production.'
      });
    }

    if (val.ALLOW_TEST_PROVISIONING === 'true' || val.AUTO_SEED_TEST_DATA === 'true') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ALLOW_TEST_PROVISIONING'],
        message: 'Test provisioning and auto-seed flags must not be enabled in production.'
      });
    }
  }

  const isTestStubMode = val.NODE_ENV === 'test' && val.ALLOW_TEST_PAYMENT_STUB === 'true';

  if (val.PAYMENT_PROVIDER === 'stub' && !isTestStubMode) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PAYMENT_PROVIDER'],
      message: 'PAYMENT_PROVIDER cannot be "stub" unless NODE_ENV=test and ALLOW_TEST_PAYMENT_STUB=true.'
    });
  }

  if (val.PAYMENT_PROVIDER !== 'stub' && !isTestStubMode) {
    const secretFields = /** @type {const} */ ([
      'PAYMENT_WEBHOOK_SECRET',
      'WEBHOOK_SECRET_HASH',
      'FLW_WEBHOOK_SECRET_HASH',
      'FLW_SECRET_HASH',
      'FLW_ENCRYPTION_KEY',
      'FLW_SECRET_KEY',
      'PAYSTACK_SECRET_KEY'
    ]);

    for (const field of secretFields) {
      const candidate = val[field];
      if (candidate !== undefined && isPlaceholderSecret(candidate)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field],
          message: `${field} cannot use a known default or placeholder secret.`
        });
      }
    }

    const isProdOrDev = val.NODE_ENV === 'production' || val.NODE_ENV === 'development';

    if (val.PAYMENT_PROVIDER === 'paystack') {
      if (isProdOrDev) {
        if (!val.PAYSTACK_SECRET_KEY || !val.PAYSTACK_SECRET_KEY.startsWith('sk_') || val.PAYSTACK_SECRET_KEY.toLowerCase().includes('mock')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PAYSTACK_SECRET_KEY'],
            message: 'PAYSTACK_SECRET_KEY (starting with "sk_", non-placeholder) is required when PAYMENT_PROVIDER=paystack.'
          });
        }
      } else {
        const hasPaystackKey = Boolean(val.PAYSTACK_SECRET_KEY && val.PAYSTACK_SECRET_KEY.startsWith('sk_') && !isPlaceholderSecret(val.PAYSTACK_SECRET_KEY));
        const hasWebhookSecret = Boolean(val.PAYMENT_WEBHOOK_SECRET && !isPlaceholderSecret(val.PAYMENT_WEBHOOK_SECRET));
        if (!hasPaystackKey && !hasWebhookSecret) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PAYSTACK_SECRET_KEY'],
            message: 'A valid PAYSTACK_SECRET_KEY or PAYMENT_WEBHOOK_SECRET must be configured when PAYMENT_PROVIDER=paystack.'
          });
        }
      }
    }

    if (val.PAYMENT_PROVIDER === 'flutterwave') {
      const webhookHashCandidate =
        val.FLW_WEBHOOK_SECRET_HASH ||
        val.WEBHOOK_SECRET_HASH ||
        val.FLW_SECRET_HASH ||
        val.PAYMENT_WEBHOOK_SECRET;
      const hasValidWebhookHash = Boolean(webhookHashCandidate && !isPlaceholderSecret(webhookHashCandidate));

      if (isProdOrDev) {
        if (!val.FLW_SECRET_KEY || isPlaceholderSecret(val.FLW_SECRET_KEY) || val.FLW_SECRET_KEY.toLowerCase().includes('mock')) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['FLW_SECRET_KEY'],
            message: 'FLW_SECRET_KEY (non-placeholder) is required when PAYMENT_PROVIDER=flutterwave.'
          });
        }
      }

      if (!hasValidWebhookHash) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FLW_WEBHOOK_SECRET_HASH'],
          message: 'FLW_WEBHOOK_SECRET_HASH (or documented legacy webhook hash alias) must be explicitly configured when PAYMENT_PROVIDER=flutterwave.'
        });
      }
    }
  }
});

/**
 * @typedef {z.infer<typeof configSchema>} Config
 */
