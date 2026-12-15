// @ts-check
import { setProvider } from '../../domain/payment/provider.mjs';
import { FlutterwaveAdapter } from './flutterwave-adapter.mjs';
import { Paystack } from 'paystack-sdk';
import crypto from 'crypto';
import { performance } from 'node:perf_hooks';
import { rootLogger } from '../../utils/Logger.mjs';
import { metrics } from '../../utils/metrics.mjs';
import { isPlaceholderSecret } from '../../config/schema.mjs';

const paystackLogger = rootLogger.child({ component: 'PaystackAdapter' });

/**
 * Sanitize error text from upstream HTTP responses so raw HTML/WAF pages or secrets are never leaked.
 * @param {string} errText
 * @param {string} contentType
 * @param {Headers | null | undefined} headers
 * @param {number} status
 * @returns {string}
 */
function formatPaystackHttpError(errText, contentType, headers, status) {
  const raw = String(errText || '').trim();
  if (contentType.includes('text/html') || raw.startsWith('<')) {
    const titleMatch = raw.match(/<title>([^<]+)<\/title>/i);
    const rayMatch = raw.match(/Cloudflare Ray ID:\s*<strong>([^<]+)<\/strong>/i) || raw.match(/cf-ray:\s*([^\s<]+)/i);
    const title = titleMatch ? titleMatch[1].trim() : 'Firewall / Edge Block';
    const cfRayHeader = headers?.get ? headers.get('cf-ray') : null;
    const rayId = rayMatch ? ` (Ray ID: ${rayMatch[1].trim()})` : (cfRayHeader ? ` (Ray ID: ${cfRayHeader})` : '');
    return `Paystack verify API error HTTP_${status}: Edge gateway blocked request with "${title}"${rayId}`;
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.message === 'string' && parsed.message.trim()) {
      return `Paystack verify API error HTTP_${status}: ${parsed.message.trim().slice(0, 200)}`;
    }
  } catch {
    // Not JSON; fall through to safe truncated plain text
  }

  const safeText = raw.replace(/[\r\n\t]+/g, ' ').slice(0, 200);
  return `Paystack verify API error HTTP_${status}${safeText ? `: ${safeText}` : ''}`;
}

/**
 * Verify a transaction directly against Paystack's GET /transaction/verify/{reference} REST endpoint.
 * Replaces the defective paystack-sdk call `paystack.transaction.verify({ reference })` which serialized
 * an object into `/transaction/verify/[object Object]`.
 *
 * @param {string | number} transactionIdOrRef
 * @param {{ secretKey: string, baseUrl?: string, timeoutMs?: number }} options
 * @returns {Promise<{ status: true, message: string, data: Record<string, any> }>}
 */
export async function verifyPaystackTransaction(transactionIdOrRef, options) {
  const secretKey = options?.secretKey;
  if (!secretKey || typeof secretKey !== 'string') {
    throw new Error('Paystack verification failed: secretKey is not configured');
  }

  if (typeof transactionIdOrRef !== 'string' && typeof transactionIdOrRef !== 'number') {
    throw new Error('Paystack verification failed: transaction reference must be a non-empty string or number');
  }
  if (typeof transactionIdOrRef === 'number' && !Number.isFinite(transactionIdOrRef)) {
    throw new Error('Paystack verification failed: transaction reference must be a finite number');
  }

  const ref = String(transactionIdOrRef).trim();
  if (!ref || ref.includes('[object Object]')) {
    throw new Error('Paystack verification failed: invalid transaction reference');
  }

  const baseUrl = String(options?.baseUrl || process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co').replace(/\/+$/, '');
  const timeoutMs = Number(options?.timeoutMs || process.env.PAYSTACK_TIMEOUT_MS || 15000);
  const verifyUrl = `${baseUrl}/transaction/verify/${encodeURIComponent(ref)}`;

  const start = performance.now();
  let res;
  try {
    res = await fetch(verifyUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${secretKey}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (fetchErr) {
    const elapsed = performance.now() - start;
    const isTimeout = fetchErr?.name === 'TimeoutError' || fetchErr?.name === 'AbortError';
    metrics.recordExternalFailure('paystack', '/transaction/verify', isTimeout ? 'TIMEOUT' : 'ERROR');
    paystackLogger.error({
      event: 'external_call_failed',
      provider: 'paystack',
      endpoint: '/transaction/verify',
      isTimeout,
      durationMs: Math.round(elapsed * 100) / 100,
      reference: ref,
      errMessage: fetchErr?.message
    }, `Paystack verify call failed (${isTimeout ? 'TIMEOUT' : fetchErr?.message})`);
    throw new Error(
      isTimeout
        ? `Paystack verify request timed out after ${timeoutMs}ms`
        : `Paystack verify request failed: ${fetchErr?.message || 'Network error'}`
    );
  }

  const elapsed = performance.now() - start;
  metrics.recordExternalCall('paystack', '/transaction/verify', res.status, elapsed);
  paystackLogger.info({
    event: 'external_call_completed',
    provider: 'paystack',
    endpoint: '/transaction/verify',
    statusCode: res.status,
    durationMs: Math.round(elapsed * 100) / 100,
    reference: ref
  }, `Paystack verify HTTP ${res.status} (${elapsed.toFixed(1)}ms)`);

  if (!res.ok) {
    const errText = await res.text();
    const contentType = res.headers?.get ? (res.headers.get('content-type') || '') : '';
    throw new Error(formatPaystackHttpError(errText, contentType, res.headers, res.status));
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('Paystack verify API returned malformed JSON');
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Paystack verify API returned malformed response payload');
  }

  if (body.status !== true) {
    const msg = typeof body.message === 'string' && body.message.trim() ? body.message.trim() : 'Verification unsuccessful';
    throw new Error(`Paystack verification failed: ${msg}`);
  }

  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
    throw new Error('Paystack verify API response missing transaction data');
  }

  if (typeof body.data.status !== 'string' || !body.data.status.trim()) {
    throw new Error('Paystack verify API response missing transaction data.status');
  }

  const normalizedTxStatus = body.data.status.trim().toLowerCase();
  return {
    ...body,
    status: true,
    message: typeof body.message === 'string' ? body.message : 'Verification successful',
    data: {
      ...body.data,
      status: normalizedTxStatus
    }
  };
}

/**
 * Initializes the payment adapter.
 * Supports Flutterwave, Paystack, and Stub providers.
 * Backward compatible with initializePaymentAdapter(secretKey).
 * @param {string | Object} [providerOrSecretKey] 
 * @param {Object} [options]
 */
export function initializePaymentAdapter(providerOrSecretKey, options = {}) {
  let providerType = 'stub';
  let config = typeof providerOrSecretKey === 'object' && providerOrSecretKey !== null ? { ...providerOrSecretKey } : { ...options };

  if (typeof providerOrSecretKey === 'string') {
    if (providerOrSecretKey === 'flutterwave') {
      providerType = 'flutterwave';
    } else if (providerOrSecretKey === 'paystack' || providerOrSecretKey.startsWith('sk_')) {
      providerType = 'paystack';
      if (providerOrSecretKey.startsWith('sk_')) {
        config.secretKey = providerOrSecretKey;
      }
    } else if (providerOrSecretKey === 'stub') {
      providerType = 'stub';
    } else if (providerOrSecretKey.startsWith('FLWSECK_')) {
      providerType = 'flutterwave';
      config.secretKey = providerOrSecretKey;
    }
  } else if (config.PAYMENT_PROVIDER) {
    providerType = config.PAYMENT_PROVIDER;
  }

  // 1. Flutterwave Provider
  if (providerType === 'flutterwave') {
    console.log('Initializing Flutterwave payment provider');
    const webhookSecretHash =
      config.FLW_WEBHOOK_SECRET_HASH ||
      config.webhookSecretHash ||
      config.WEBHOOK_SECRET_HASH ||
      config.secretHash ||
      config.FLW_SECRET_HASH ||
      config.PAYMENT_WEBHOOK_SECRET;

    const isTestStubAllowed = (config.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') &&
      (config.ALLOW_TEST_PAYMENT_STUB === 'true' || process.env.ALLOW_TEST_PAYMENT_STUB === 'true');

    if (!isTestStubAllowed && isPlaceholderSecret(webhookSecretHash)) {
      throw new Error('Flutterwave webhook secret hash cannot use a default or placeholder value');
    }

    const flw = new FlutterwaveAdapter({
      secretKey: config.FLW_SECRET_KEY || config.secretKey,
      publicKey: config.FLW_PUBLIC_KEY || config.publicKey,
      // Strictly isolated: FLW_ENCRYPTION_KEY never falls back to FLW_SECRET_HASH
      encryptionKey: config.FLW_ENCRYPTION_KEY || config.encryptionKey,
      webhookSecretHash,
      baseUrl: config.FLW_BASE_URL || config.baseUrl
    });
    setProvider(flw);
    return flw;
  }

  // 2. Paystack Provider
  const paystackSecret = config.PAYSTACK_SECRET_KEY || config.secretKey || (typeof providerOrSecretKey === 'string' && providerOrSecretKey.startsWith('sk_') ? providerOrSecretKey : null);
  if (providerType === 'paystack') {
    if (!paystackSecret || !paystackSecret.startsWith('sk_')) {
      const isTestStubAllowed = (config.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') &&
        (config.ALLOW_TEST_PAYMENT_STUB === 'true' || process.env.ALLOW_TEST_PAYMENT_STUB === 'true');
      if (!isTestStubAllowed) {
        throw new Error('Paystack payment provider requires a valid PAYSTACK_SECRET_KEY starting with "sk_"');
      }
    } else {
      console.log('Initializing Paystack payment provider');
      const paystack = new Paystack(paystackSecret);

      const p = {
        async createCheckoutSession(accountId, planId, returnUrl, billingInterval = 'monthly', extra = {}) {
          let email = extra?.customerEmail || `${accountId}@bettingautomation.io`;
          let amount = Number.isInteger(extra?.amountMinor) && extra.amountMinor > 0 ? extra.amountMinor : null;
          const interval = (billingInterval || 'monthly').toLowerCase();

          if (!amount) {
            try {
              const { findById } = await import('../../domain/account/repository.mjs');
              const acc = await findById(undefined, accountId);
              if (acc?.email && !extra?.customerEmail) {
                email = acc.email;
              }

              const { getPool } = await import('../../persistence/connection.mjs');
              const pool = getPool();
              const spRes = await pool.query('SELECT monthly_price, annual_price FROM subscription_plans WHERE LOWER(plan_id) = LOWER($1) AND is_active = true', [planId]);
              if (spRes.rows.length > 0) {
                const majorPrice = interval === 'annual' ? Number(spRes.rows[0].annual_price) : Number(spRes.rows[0].monthly_price);
                if (Number.isFinite(majorPrice) && majorPrice > 0) {
                  amount = Math.round(majorPrice * 100);
                }
              }
            } catch {
              // Handled by fail-closed check below
            }
          }

          if (!amount || !Number.isFinite(amount) || amount <= 0) {
            throw new Error(`Unable to resolve valid checkout price for plan "${planId}"`);
          }

          let sanitizedReturnUrl = returnUrl;
          if (typeof sanitizedReturnUrl === 'string' && sanitizedReturnUrl.includes('127.0.0.1')) {
            sanitizedReturnUrl = sanitizedReturnUrl.replace('127.0.0.1', 'localhost');
          }

          const initPayload = {
            email,
            amount,
            callback_url: sanitizedReturnUrl,
            ...(extra?.reference ? { reference: String(extra.reference) } : {}),
            ...(extra?.currency ? { currency: String(extra.currency).toUpperCase() } : {}),
            metadata: {
              account_id: accountId,
              plan_id: planId,
              billing_interval: interval
            }
          };

          const response = await paystack.transaction.initialize(initPayload);

          if (!response.status) {
            throw new Error(`Paystack error: ${response.message}`);
          }

          return response.data.authorization_url;
        },
        async createSubscription(customerId, planId) {
          const response = await paystack.subscription.create({
            customer: customerId,
            plan: planId
          });
          if (!response.status) throw new Error(response.message);
          return { id: response.data.subscription_code };
        },
        async cancelSubscription(subscriptionId) {
          const response = await paystack.subscription.disable({
            code: subscriptionId,
            token: 'dummy_token'
          });
          return { id: subscriptionId, status: 'cancelled' };
        },
        async changeSubscriptionPlan(subscriptionId, newPlanId) {
          return { id: subscriptionId, plan: newPlanId };
        },
        verifyWebhookSignature(payload, signature) {
          if (!signature) return false;
          const hash = crypto.createHmac('sha512', paystackSecret).update(payload).digest('hex');
          const hashBuf = Buffer.from(hash, 'utf8');
          const sigBuf = Buffer.from(signature, 'utf8');
          if (hashBuf.length !== sigBuf.length) return false;
          return crypto.timingSafeEqual(hashBuf, sigBuf);
        },
        async createCustomer(email) {
          const response = await paystack.customer.create({ email });
          if (!response.status) throw new Error(response.message);
          return response.data.customer_code;
        },
        async getCustomer(accountId) {
          return null;
        },
        async verifyTransaction(transactionIdOrRef) {
          return verifyPaystackTransaction(transactionIdOrRef, {
            secretKey: paystackSecret,
            baseUrl: config.PAYSTACK_BASE_URL,
            timeoutMs: config.PAYSTACK_TIMEOUT_MS
          });
        }
      };
      setProvider(p);
      return p;
    }
  }

  // 3. Stub Provider Fallback — Strictly restricted to explicit test environment with ALLOW_TEST_PAYMENT_STUB=true
  const isTestStubAllowed = (config.NODE_ENV === 'test' || process.env.NODE_ENV === 'test') &&
    (config.ALLOW_TEST_PAYMENT_STUB === 'true' || process.env.ALLOW_TEST_PAYMENT_STUB === 'true');
  if (!isTestStubAllowed) {
    throw new Error('Payment provider "stub" is forbidden outside NODE_ENV=test with ALLOW_TEST_PAYMENT_STUB=true');
  }

  console.log('Initializing stub payment provider (TEST MODE)');
  const stub = {
    async createCheckoutSession(accountId, planId, returnUrl, billingInterval = 'monthly', extra = {}) {
      const refPart = extra?.reference ? `&tx_ref=${encodeURIComponent(extra.reference)}` : '';
      return `https://checkout.provider.com/${planId}?account=${accountId}${refPart}`;
    },
    async createSubscription(customerId, planId) {
      return { id: `sub_${Date.now()}` };
    },
    async cancelSubscription(subscriptionId) {
      return { id: subscriptionId, status: 'cancelled' };
    },
    async changeSubscriptionPlan(subscriptionId, newPlanId) {
      return { id: subscriptionId, plan: newPlanId };
    },
    verifyWebhookSignature(payload, signature) {
      return true; // Stub allows all
    },
    async createCustomer(email) {
      return `cust_${Date.now()}`;
    },
    async getCustomer(accountId) {
      return `cust_${accountId}`;
    },
    async verifyTransaction(transactionIdOrRef) {
      return {
        status: 'success',
        data: {
          id: transactionIdOrRef,
          tx_ref: String(transactionIdOrRef),
          status: 'successful',
          amount: 100000,
          currency: 'NGN',
          meta: {
            plan_id: 'pro',
            billing_interval: 'monthly'
          }
        }
      };
    }
  };
  setProvider(stub);
  return stub;
}

