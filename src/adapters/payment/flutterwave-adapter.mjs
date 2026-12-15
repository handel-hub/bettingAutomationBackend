// @ts-check
import crypto, { randomUUID } from 'crypto';
import { performance } from 'node:perf_hooks';
import { rootLogger } from '../../utils/Logger.mjs';
import { metrics } from '../../utils/metrics.mjs';
import { isPlaceholderSecret } from '../../config/schema.mjs';

const flwLogger = rootLogger.child({ component: 'FlutterwaveAdapter' });

/**
 * Flutterwave v3 Payment Adapter
 */
export class FlutterwaveAdapter {
  /**
   * @param {Object} [config]
   * @param {string} [config.secretKey] - API Secret Key (e.g. FLWSECK_TEST-...)
   * @param {string} [config.publicKey] - API Public Key (e.g. FLWPUBK_TEST-...)
   * @param {string} [config.encryptionKey] - API Encryption Key (from API Keys tab for 3DES payload encryption)
   * @param {string} [config.FLW_ENCRYPTION_KEY] - Env alias for encryptionKey
   * @param {string} [config.FLW_WEBHOOK_SECRET_HASH] - Preferred env alias for webhookSecretHash
   * @param {string} [config.webhookSecretHash] - Webhook Secret Hash for verif-hash (e.g. 2BEx@5@9$TiK!be)
   * @param {string} [config.secretHash] - Legacy alias for webhookSecretHash
   * @param {string} [config.baseUrl]
   */
  constructor(config = {}) {
    this.secretKey = config.secretKey || process.env.FLW_SECRET_KEY || '';
    this.publicKey = config.publicKey || process.env.FLW_PUBLIC_KEY || '';
    
    // API Encryption Key (strictly separated from webhook secret hash; never falls back to FLW_SECRET_HASH)
    this.encryptionKey = config.encryptionKey || config.FLW_ENCRYPTION_KEY || process.env.FLW_ENCRYPTION_KEY || '';

    // Webhook Secret Hash (from Webhooks tab for verif-hash / flutterwave-signature verification)
    this.webhookSecretHash = (
      config.FLW_WEBHOOK_SECRET_HASH ||
      config.webhookSecretHash ||
      process.env.FLW_WEBHOOK_SECRET_HASH ||
      config.WEBHOOK_SECRET_HASH ||
      config.secretHash ||
      process.env.WEBHOOK_SECRET_HASH ||
      config.FLW_SECRET_HASH ||
      process.env.FLW_SECRET_HASH ||
      config.PAYMENT_WEBHOOK_SECRET ||
      ''
    );
    // Backward-compatible alias
    this.secretHash = this.webhookSecretHash;

    this.baseUrl = config.baseUrl || 'https://api.flutterwave.com/v3';
  }

  /**
   * Returns true only when running in an explicit test environment with ALLOW_TEST_PAYMENT_STUB=true
   * and a mock key or FLW_MOCK=true is configured.
   * @returns {boolean}
   */
  _isTestMockAllowed() {
    const isTestEnv = process.env.NODE_ENV === 'test';
    const isStubAllowed = process.env.ALLOW_TEST_PAYMENT_STUB === 'true';
    return Boolean(
      isTestEnv &&
      isStubAllowed &&
      ((typeof this.secretKey === 'string' && this.secretKey.includes('mock')) || process.env.FLW_MOCK === 'true')
    );
  }

  /**
   * Create a checkout session (Standard Hosted Payment Link)
   * @param {string} accountId 
   * @param {string} planId 
   * @param {string} returnUrl 
   * @param {string} [billingInterval='monthly']
   * @param {{ reference?: string, amountMinor?: number, currency?: string, customerEmail?: string }} [extra]
   * @returns {Promise<string>} Checkout hosted link
   */
  async createCheckoutSession(accountId, planId, returnUrl, billingInterval = 'monthly', extra = {}) {
    let email = extra?.customerEmail || `${accountId}@bettingautomation.io`;
    let amount = Number.isInteger(extra?.amountMinor) && extra.amountMinor > 0
      ? Number((extra.amountMinor / 100).toFixed(2))
      : null;

    if (!amount) {
      try {
        const { findById } = await import('../../domain/account/repository.mjs');
        const acc = await findById(undefined, accountId);
        if (acc?.email && !extra?.customerEmail) {
          email = acc.email;
        }

        const { getPool } = await import('../../persistence/connection.mjs');
        const pool = getPool();
        const planRes = await pool.query('SELECT monthly_price, annual_price FROM subscription_plans WHERE LOWER(plan_id) = LOWER($1) AND is_active = true', [planId]);
        if (planRes.rows.length > 0) {
          const resolved = billingInterval === 'annual' ? Number(planRes.rows[0].annual_price) : Number(planRes.rows[0].monthly_price);
          if (Number.isFinite(resolved) && resolved > 0) {
            amount = resolved;
          }
        }
      } catch {
        // Handled by fail-closed check below (unless in explicit unit-test mock mode)
      }
    }

    if (!amount) {
      if (this._isTestMockAllowed()) {
        amount = 10000;
      } else {
        throw new Error(`Unable to resolve valid checkout price for plan "${planId}"`);
      }
    }

    const txRef = extra?.reference ? String(extra.reference) : `flw_${accountId}_${planId}_${Date.now()}`;
    const currency = String(extra?.currency || 'NGN').toUpperCase();

    if (this._isTestMockAllowed()) {
      return `https://checkout.flutterwave.com/v3/hosted/pay/${txRef}?account=${accountId}&plan=${planId}&amount=${amount}`;
    }

    if (!this.secretKey || this.secretKey.includes('mock')) {
      throw new Error('FlutterwaveAdapter mock checkout URL generation is forbidden: secretKey is missing or uses a mock placeholder outside NODE_ENV=test with ALLOW_TEST_PAYMENT_STUB=true');
    }

    // Defense-in-depth: Cloudflare WAF on api.flutterwave.com flags raw IP literals (127.0.0.1) as SSRF.
    // Normalize loopback IP literals to 'localhost' while leaving public domains untouched.
    let sanitizedReturnUrl = returnUrl;
    if (typeof sanitizedReturnUrl === 'string' && sanitizedReturnUrl.includes('127.0.0.1')) {
      sanitizedReturnUrl = sanitizedReturnUrl.replace('127.0.0.1', 'localhost');
    }

    const payload = {
      tx_ref: txRef,
      amount,
      currency,
      redirect_url: sanitizedReturnUrl,
      meta: {
        account_id: accountId,
        plan_id: planId,
        billing_interval: billingInterval
      },
      customer: {
        email
      },
      customizations: {
        title: 'Betting Automation Subscription'
      }
    };

    const start = performance.now();
    let res;
    try {
      res = await fetch(`${this.baseUrl}/payments`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Number(process.env.FLW_TIMEOUT_MS) || 15000)
      });
    } catch (fetchErr) {
      const elapsed = performance.now() - start;
      const isTimeout = fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError';
      metrics.recordExternalFailure('flutterwave', '/payments', isTimeout ? 'TIMEOUT' : 'ERROR');
      flwLogger.error({
        event: 'external_call_failed',
        provider: 'flutterwave',
        endpoint: '/payments',
        isTimeout,
        durationMs: Math.round(elapsed * 100) / 100,
        txRef,
        errMessage: fetchErr.message
      }, `Flutterwave /payments call failed (${isTimeout ? 'TIMEOUT' : fetchErr.message})`);
      throw fetchErr;
    }

    const elapsed = performance.now() - start;
    metrics.recordExternalCall('flutterwave', '/payments', res.status, elapsed);
    flwLogger.info({
      event: 'external_call_completed',
      provider: 'flutterwave',
      endpoint: '/payments',
      statusCode: res.status,
      durationMs: Math.round(elapsed * 100) / 100,
      txRef
    }, `Flutterwave /payments HTTP ${res.status} (${elapsed.toFixed(1)}ms)`);

    if (!res.ok) {
      const errText = await res.text();
      const contentType = res.headers.get('content-type') || '';

      // Guard against raw HTML error pages from Cloudflare, reverse proxies, or edge WAFs
      if (contentType.includes('text/html') || errText.trim().startsWith('<')) {
        const titleMatch = errText.match(/<title>([^<]+)<\/title>/i);
        const rayMatch = errText.match(/Cloudflare Ray ID:\s*<strong>([^<]+)<\/strong>/i) || errText.match(/cf-ray:\s*([^\s<]+)/i);
        const title = titleMatch ? titleMatch[1].trim() : 'Firewall / Edge Block';
        const rayId = rayMatch ? ` (Ray ID: ${rayMatch[1].trim()})` : (res.headers.get('cf-ray') ? ` (Ray ID: ${res.headers.get('cf-ray')})` : '');
        throw new Error(`Flutterwave payments API error HTTP_${res.status}: Edge gateway blocked request with "${title}"${rayId}. Verify network access and callback URL.`);
      }

      throw new Error(`Flutterwave payments API error HTTP_${res.status}: ${errText}`);
    }

    const data = await res.json();
    if (data.status !== 'success' || !data.data?.link) {
      throw new Error(`Flutterwave payment initialization failed: ${data.message || 'Unknown error'}`);
    }

    const hostedLink = data.data.link;
    const separator = hostedLink.includes('?') ? '&' : '?';
    return `${hostedLink}${separator}tx_ref=${encodeURIComponent(txRef)}`;
  }

  /**
   * Verify webhook secret hash.
   * Flutterwave sends the configured secret hash in the `verif-hash` HTTP header.
   * We hash both with SHA-256 before timingSafeEqual to guarantee equal length and avoid RangeError.
   * @param {string | Buffer} payload 
   * @param {string} signature 
   * @returns {boolean}
   */
  verifyWebhookSignature(payload, signature) {
    if (!signature || !this.secretHash) {
      return false;
    }
    if (!this._isTestMockAllowed() && isPlaceholderSecret(this.secretHash)) {
      return false;
    }

    // 1. Basic Verification via verif-hash (Secret Hash match in constant time)
    const sigHash = crypto.createHash('sha256').update(String(signature).trim()).digest();
    const expectedHash = crypto.createHash('sha256').update(String(this.secretHash).trim()).digest();

    if (crypto.timingSafeEqual(sigHash, expectedHash)) {
      return true;
    }

    // 2. Advanced Verification via flutterwave-signature (HMAC-SHA256)
    try {
      const raw = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
      const hmacBase64 = crypto.createHmac('sha256', this.secretHash).update(raw).digest('base64');
      const hmacHex = crypto.createHmac('sha256', this.secretHash).update(raw).digest('hex');

      const hmacBase64Buf = crypto.createHash('sha256').update(hmacBase64).digest();
      const hmacHexBuf = crypto.createHash('sha256').update(hmacHex).digest();

      if (crypto.timingSafeEqual(sigHash, hmacBase64Buf) || crypto.timingSafeEqual(sigHash, hmacHexBuf)) {
        return true;
      }
    } catch {
      // Fallback
    }

    return false;
  }

  /**
   * Verify a transaction on Flutterwave v3
   * Supports both numeric transaction IDs (GET /v3/transactions/:id/verify)
   * and string transaction references (GET /v3/transactions/verify_by_reference?tx_ref=:ref).
   * @param {string | number} transactionIdOrRef 
   * @returns {Promise<any>}
   */
  async verifyTransaction(transactionIdOrRef) {
    if (this._isTestMockAllowed()) {
      return {
        status: 'success',
        data: {
          id: transactionIdOrRef,
          tx_ref: String(transactionIdOrRef),
          status: 'successful',
          amount: 100000,
          currency: 'NGN'
        }
      };
    }

    if (!this.secretKey || this.secretKey.includes('mock')) {
      throw new Error('Flutterwave secretKey is missing or uses a mock placeholder outside NODE_ENV=test with ALLOW_TEST_PAYMENT_STUB=true');
    }

    const paramStr = String(transactionIdOrRef).trim();
    const isReference = isNaN(Number(paramStr)) || paramStr.startsWith('flw_') || paramStr.startsWith('FLW');
    const verifyUrl = isReference
      ? `${this.baseUrl}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(paramStr)}`
      : `${this.baseUrl}/transactions/${paramStr}/verify`;

    const start = performance.now();
    let res;
    try {
      res = await fetch(verifyUrl, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json'
        },
        signal: AbortSignal.timeout(Number(process.env.FLW_TIMEOUT_MS) || 15000)
      });
    } catch (fetchErr) {
      const elapsed = performance.now() - start;
      const isTimeout = fetchErr.name === 'TimeoutError' || fetchErr.name === 'AbortError';
      metrics.recordExternalFailure('flutterwave', '/transactions/verify', isTimeout ? 'TIMEOUT' : 'ERROR');
      flwLogger.error({
        event: 'external_call_failed',
        provider: 'flutterwave',
        endpoint: '/transactions/verify',
        isTimeout,
        durationMs: Math.round(elapsed * 100) / 100,
        transactionIdOrRef: paramStr,
        errMessage: fetchErr.message
      }, `Flutterwave verify call failed (${isTimeout ? 'TIMEOUT' : fetchErr.message})`);
      throw fetchErr;
    }

    const elapsed = performance.now() - start;
    metrics.recordExternalCall('flutterwave', '/transactions/verify', res.status, elapsed);
    flwLogger.info({
      event: 'external_call_completed',
      provider: 'flutterwave',
      endpoint: '/transactions/verify',
      statusCode: res.status,
      durationMs: Math.round(elapsed * 100) / 100,
      transactionIdOrRef: paramStr
    }, `Flutterwave verify HTTP ${res.status} (${elapsed.toFixed(1)}ms)`);

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Flutterwave verify API error HTTP_${res.status}: ${errText}`);
    }

    return res.json();
  }

  /**
   * @param {string} email 
   */
  async createCustomer(email) {
    return `flw_cust_${Date.now()}`;
  }

  /**
   * @param {string} accountId 
   */
  async getCustomer(accountId) {
    return null;
  }

  /**
   * @param {string} customerId 
   * @param {string} planId 
   */
  async createSubscription(customerId, planId) {
    return { id: `flw_sub_${Date.now()}` };
  }

  /**
   * @param {string} subscriptionId 
   */
  async cancelSubscription(subscriptionId) {
    return { id: subscriptionId, status: 'cancelled' };
  }

  /**
   * @param {string} subscriptionId 
   * @param {string} newPlanId 
   */
  async changeSubscriptionPlan(subscriptionId, newPlanId) {
    return { id: subscriptionId, plan: newPlanId };
  }
}
