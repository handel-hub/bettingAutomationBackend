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
    const errMsg = formatPaystackHttpError(errText, contentType, res.headers, res.status);
    const raw = String(errText || '').trim();
    let parsed = null;
    let providerMessage = '';
    if (!contentType.includes('text/html') && !raw.startsWith('<')) {
      try {
        parsed = JSON.parse(raw);
        if (parsed && typeof parsed.message === 'string') {
          providerMessage = parsed.message.trim();
        }
      } catch {
        // Not JSON
      }
    }
    const isNotFoundMsg = /transaction reference not found|no transaction was found|transaction not found|reference not found/i.test(providerMessage);
    const isJsonNotFound = Boolean(
      parsed &&
      typeof parsed === 'object' &&
      (res.status === 404 || (res.status === 400 && isNotFoundMsg)) &&
      (isNotFoundMsg || (res.status === 404 && !/route|endpoint|cannot get/i.test(providerMessage)))
    );
    const err = new Error(errMsg);
    // @ts-ignore
    err.httpStatus = res.status;
    // @ts-ignore
    err.provider = 'paystack';
    // @ts-ignore
    err.providerNotFound = isJsonNotFound;
    // @ts-ignore
    err.providerMessage = providerMessage || errMsg;
    throw err;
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
 * Shared Paystack REST request helper with timeout, error sanitization, and telemetry.
 * @param {string} endpoint
 * @param {{ method?: string, body?: Record<string, any> | null, secretKey: string, baseUrl?: string, timeoutMs?: number }} options
 */
async function paystackRequest(endpoint, options) {
  const secretKey = options?.secretKey;
  if (!secretKey || typeof secretKey !== 'string') {
    throw new Error(`Paystack ${endpoint} failed: secretKey is not configured`);
  }
  const baseUrl = String(options?.baseUrl || process.env.PAYSTACK_BASE_URL || 'https://api.paystack.co').replace(/\/+$/, '');
  const timeoutMs = Number(options?.timeoutMs || process.env.PAYSTACK_TIMEOUT_MS || 15000);
  const url = `${baseUrl}${endpoint}`;
  const method = options?.method || 'GET';

  const start = performance.now();
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Authorization': `Bearer ${secretKey}`,
        'Content-Type': 'application/json'
      },
      ...(options?.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (fetchErr) {
    const elapsed = performance.now() - start;
    const isTimeout = fetchErr?.name === 'TimeoutError' || fetchErr?.name === 'AbortError';
    metrics.recordExternalFailure('paystack', endpoint, isTimeout ? 'TIMEOUT' : 'ERROR');
    paystackLogger.error({
      event: 'external_call_failed',
      provider: 'paystack',
      endpoint,
      isTimeout,
      durationMs: Math.round(elapsed * 100) / 100,
      errMessage: fetchErr?.message
    }, `Paystack ${endpoint} call failed (${isTimeout ? 'TIMEOUT' : fetchErr?.message})`);
    const err = new Error(
      isTimeout
        ? `Paystack ${endpoint} timed out after ${timeoutMs}ms`
        : `Paystack ${endpoint} request failed: ${fetchErr?.message || 'Network error'}`
    );
    // @ts-ignore
    err.isTimeout = isTimeout;
    // @ts-ignore
    err.retryable = true;
    // @ts-ignore
    err.code = isTimeout ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE';
    throw err;
  }

  const elapsed = performance.now() - start;
  metrics.recordExternalCall('paystack', endpoint, res.status, elapsed);
  paystackLogger.info({
    event: 'external_call_completed',
    provider: 'paystack',
    endpoint,
    statusCode: res.status,
    durationMs: Math.round(elapsed * 100) / 100
  }, `Paystack ${endpoint} HTTP ${res.status} (${elapsed.toFixed(1)}ms)`);

  if (!res.ok) {
    const errText = await res.text();
    const contentType = res.headers?.get ? (res.headers.get('content-type') || '') : '';
    const err = new Error(formatPaystackHttpError(errText, contentType, res.headers, res.status));
    // @ts-ignore
    err.statusCode = res.status;
    // @ts-ignore
    err.retryable = res.status >= 500 || res.status === 429;
    throw err;
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`Paystack ${endpoint} returned malformed JSON`);
  }
  if (!body || typeof body !== 'object' || body.status !== true) {
    const msg = typeof body?.message === 'string' && body.message.trim() ? body.message.trim() : 'Request rejected by Paystack';
    const err = new Error(`Paystack ${endpoint} failed: ${msg}`);
    // @ts-ignore
    err.providerRejected = true;
    throw err;
  }
  return body;
}

/**
 * Map Paystack refund status string to HANDEL refund status.
 * Note: 'pending' / 'processing' / 'needs-attention' never auto-promote to SUCCEEDED.
 * @param {string} rawStatus
 */
function mapPaystackRefundStatus(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'processed' || s === 'succeeded' || s === 'completed') return 'SUCCEEDED';
  if (s === 'failed' || s === 'reversed') return 'FAILED';
  if (s === 'processing') return 'PROCESSING';
  return 'PENDING';
}

/**
 * Map Paystack dispute status/resolution to HANDEL dispute status.
 * @param {string} rawStatus
 * @param {string | null} [resolution]
 */
function mapPaystackDisputeStatus(rawStatus, resolution = null) {
  const resLower = String(resolution || '').trim().toLowerCase();
  const stLower = String(rawStatus || '').trim().toLowerCase();
  if (resLower === 'declined' || resLower === 'won') return 'WON';
  if (resLower === 'merchant-accepted' || resLower === 'lost') return 'LOST';
  if (stLower === 'resolved') return 'CLOSED';
  if (stLower === 'awaiting-bank-feedback') return 'EVIDENCE_SUBMITTED';
  return 'OPEN';
}

export async function paystackCreateRefund({ providerTxId, providerReference, amountMinor, currency, customerNote, merchantNote }, options) {
  const tx = providerTxId || providerReference;
  const body = await paystackRequest('/refund', {
    ...options,
    method: 'POST',
    body: {
      transaction: tx,
      ...(amountMinor ? { amount: amountMinor } : {}),
      ...(currency ? { currency } : {}),
      ...(customerNote ? { customer_note: customerNote } : {}),
      ...(merchantNote ? { merchant_note: merchantNote } : {})
    }
  });
  const data = body.data || {};
  return {
    provider: 'paystack',
    providerRefundId: data.id !== undefined && data.id !== null ? String(data.id) : null,
    status: mapPaystackRefundStatus(data.status),
    rawStatus: String(data.status || 'pending'),
    amountMinor: data.amount !== undefined && data.amount !== null ? Math.round(Number(data.amount)) : amountMinor,
    currency: String(data.currency || currency || 'NGN').toUpperCase(),
    raw: data
  };
}

export async function paystackVerifyRefund(providerRefundId, options) {
  const idStr = String(providerRefundId || '').trim();
  if (!idStr) throw new Error('Paystack verifyRefund requires a providerRefundId');
  const body = await paystackRequest(`/refund/${encodeURIComponent(idStr)}`, { ...options, method: 'GET' });
  const data = body.data || {};
  return {
    provider: 'paystack',
    providerRefundId: data.id !== undefined && data.id !== null ? String(data.id) : idStr,
    providerTxId: typeof data.transaction === 'object' ? (data.transaction?.id ? String(data.transaction.id) : null) : (data.transaction ? String(data.transaction) : null),
    providerReference: typeof data.transaction === 'object' ? (data.transaction?.reference || null) : null,
    status: mapPaystackRefundStatus(data.status),
    rawStatus: String(data.status || 'pending'),
    amountMinor: data.amount !== undefined && data.amount !== null ? Math.round(Number(data.amount)) : null,
    currency: String(data.currency || 'NGN').toUpperCase(),
    raw: data
  };
}

export async function paystackVerifyDispute(providerDisputeId, options) {
  const idStr = String(providerDisputeId || '').trim();
  if (!idStr) throw new Error('Paystack verifyDispute requires a providerDisputeId');
  const body = await paystackRequest(`/dispute/${encodeURIComponent(idStr)}`, { ...options, method: 'GET' });
  const data = body.data || {};
  return {
    provider: 'paystack',
    providerDisputeId: data.id !== undefined && data.id !== null ? String(data.id) : idStr,
    providerTxId: data.transaction?.id !== undefined && data.transaction?.id !== null ? String(data.transaction.id) : null,
    providerReference: data.transaction_reference || data.transaction?.reference || null,
    status: mapPaystackDisputeStatus(data.status, data.resolution),
    rawStatus: String(data.status || 'open'),
    resolution: data.resolution || null,
    category: data.category || null,
    amountMinor: data.refund_amount !== undefined && data.refund_amount !== null ? Math.round(Number(data.refund_amount)) : (data.transaction?.amount ? Math.round(Number(data.transaction.amount)) : null),
    currency: String(data.currency || data.transaction?.currency || 'NGN').toUpperCase(),
    dueAt: data.dueAt || null,
    resolvedAt: data.resolvedAt || null,
    providerCreatedAt: data.createdAt || null,
    raw: data
  };
}

export async function paystackSubmitDisputeEvidence(providerDisputeId, evidence, options) {
  const idStr = String(providerDisputeId || '').trim();
  if (!idStr) throw new Error('Paystack submitDisputeEvidence requires a providerDisputeId');
  const body = await paystackRequest(`/dispute/${encodeURIComponent(idStr)}/evidence`, {
    ...options,
    method: 'POST',
    body: {
      customer_email: evidence.customerEmail,
      customer_name: evidence.customerName,
      customer_phone: evidence.customerPhone,
      service_details: evidence.serviceDetails,
      ...(evidence.deliveryAddress ? { delivery_address: evidence.deliveryAddress } : {}),
      ...(evidence.deliveryDate ? { delivery_date: evidence.deliveryDate } : {})
    }
  });
  return {
    supported: true,
    submitted: true,
    data: body.data || {}
  };
}

export async function paystackListTransactions({ from = null, to = null, page = 1, perPage = 50 } = {}, options) {
  const qs = new URLSearchParams();
  qs.set('page', String(Math.max(1, Number(page) || 1)));
  qs.set('perPage', String(Math.min(100, Math.max(1, Number(perPage) || 50))));
  if (from) qs.set('from', new Date(from).toISOString());
  if (to) qs.set('to', new Date(to).toISOString());
  const body = await paystackRequest(`/transaction?${qs.toString()}`, { ...options, method: 'GET' });
  const rows = Array.isArray(body.data) ? body.data : [];
  return {
    provider: 'paystack',
    transactions: rows,
    meta: body.meta || {}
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
          const email = extra?.customerEmail || `${accountId}@bettingautomation.io`;
          const amount = extra?.amountMinor;
          const interval = (billingInterval || 'monthly').toLowerCase();

          // Fail closed: adapter must never invent default prices or swallow DB lookup failures
          if (!Number.isInteger(amount) || amount <= 0) {
            throw new Error(`Fail-closed pricing violation: Paystack adapter requires positive integer extra.amountMinor for plan "${planId}"`);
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

          if (!response.status || !response.data?.authorization_url) {
            throw new Error(`Paystack error: ${response?.message || 'Missing authorization_url'}`);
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
        },
        async createRefund(params) {
          return paystackCreateRefund(params, {
            secretKey: paystackSecret,
            baseUrl: config.PAYSTACK_BASE_URL,
            timeoutMs: config.PAYSTACK_TIMEOUT_MS
          });
        },
        async verifyRefund(providerRefundId) {
          return paystackVerifyRefund(providerRefundId, {
            secretKey: paystackSecret,
            baseUrl: config.PAYSTACK_BASE_URL,
            timeoutMs: config.PAYSTACK_TIMEOUT_MS
          });
        },
        async verifyDispute(providerDisputeId) {
          return paystackVerifyDispute(providerDisputeId, {
            secretKey: paystackSecret,
            baseUrl: config.PAYSTACK_BASE_URL,
            timeoutMs: config.PAYSTACK_TIMEOUT_MS
          });
        },
        async submitDisputeEvidence(providerDisputeId, evidence) {
          return paystackSubmitDisputeEvidence(providerDisputeId, evidence, {
            secretKey: paystackSecret,
            baseUrl: config.PAYSTACK_BASE_URL,
            timeoutMs: config.PAYSTACK_TIMEOUT_MS
          });
        },
        async listTransactions(params) {
          return paystackListTransactions(params, {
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

