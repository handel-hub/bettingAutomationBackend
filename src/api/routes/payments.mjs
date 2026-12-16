// @ts-check
import { Router } from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import { createCheckoutSnapshot } from '../../domain/payment/service.mjs';
import { handleWebhook, deriveWebhookEventIdentity } from '../../domain/payment/webhook-handler.mjs';
import { getProvider } from '../../domain/payment/provider.mjs';
import { getPool } from '../../persistence/connection.mjs';

const router = Router();

/**
 * @param {any} str
 * @returns {string}
 */
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Canonical checkout initiation (delegates directly to createCheckoutSnapshot; rejects client-supplied amounts)
router.post('/checkout', operatorAuth, async (req, res, next) => {
  try {
    // @ts-ignore
    const authenticatedAccountId = req.accountId;
    const { accountId: bodyAccountId, planId, planName, billingInterval = 'monthly', returnUrl, amount, amountMinor } = req.body || {};
    if (bodyAccountId && bodyAccountId !== authenticatedAccountId) {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'Cannot initiate checkout for a different account' }
      });
    }
    if (amount !== undefined || amountMinor !== undefined) {
      return res.status(400).json({
        error: { code: 'CLIENT_AMOUNT_FORBIDDEN', message: 'Client-supplied checkout amount is not permitted' }
      });
    }
    const accountId = authenticatedAccountId;
    const idempotencyKey = req.headers['idempotency-key'] || req.body?.idempotencyKey;
    if (!idempotencyKey) {
      return res.status(400).json({
        error: {
          code: 'BE_VALIDATION_MISSING_IDEMPOTENCY_KEY',
          message: 'Missing required Idempotency-Key header for checkout request'
        }
      });
    }

    const targetPlanId = planId || planName;
    if (!accountId || !targetPlanId) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'Missing accountId or planId' }
      });
    }

    const configuredSiteUrl = typeof process.env.SITE_URL === 'string' ? process.env.SITE_URL.trim().replace(/\/+$/, '') : '';
    const fallbackReturnUrl = configuredSiteUrl
      ? `${configuredSiteUrl}/checkout/success`
      : (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000/checkout/success');
    const effectiveReturnUrl = returnUrl || fallbackReturnUrl;
    if (!effectiveReturnUrl) {
      return res.status(400).json({
        error: { code: 'INVALID_RETURN_URL', message: 'returnUrl is required when SITE_URL is not configured' }
      });
    }
    try {
      const parsedReturnUrl = new URL(String(effectiveReturnUrl));
      if (parsedReturnUrl.protocol !== 'http:' && parsedReturnUrl.protocol !== 'https:') {
        return res.status(400).json({ error: { code: 'INVALID_RETURN_URL', message: 'returnUrl must use http or https protocol' } });
      }
    } catch {
      return res.status(400).json({ error: { code: 'INVALID_RETURN_URL', message: 'Invalid returnUrl format' } });
    }

    const result = await createCheckoutSnapshot({
      accountId,
      planId: String(targetPlanId),
      billingInterval: String(billingInterval || 'monthly'),
      returnUrl: effectiveReturnUrl,
      idempotencyKey: idempotencyKey.toString()
    });

    res.json({
      sessionId: result.sessionId,
      checkoutUrl: result.checkoutUrl,
      reference: result.reference,
      amount: result.amount,
      currency: result.currency,
      billingInterval: result.billingInterval
    });
  } catch (err) {
    next(err);
  }
});

// Callback redirect target for customer browser after payment.
// Never trusts query ?status=success; reads persisted transaction/checkout state only.
router.get('/callback', async (req, res, next) => {
  try {
    const rawRef = String(req.query.reference || req.query.trxref || req.query.tx_ref || '').trim();
    const reference = escapeHtml(rawRef || 'N/A');
    let persistedStatus = 'pending_verification';
    let heading = 'Payment Verification Pending';

    if (rawRef) {
      const pool = getPool();
      const txRes = await pool.query(
        `SELECT financial_status, redemption_status
         FROM payment_transactions
         WHERE provider_reference = $1
         ORDER BY created_at DESC LIMIT 1`,
        [rawRef]
      );
      if (txRes.rows.length > 0) {
        const tx = txRes.rows[0];
        if (tx.redemption_status === 'REDEEMED') {
          persistedStatus = 'verified_and_active';
          heading = 'Payment Verified!';
        } else if (tx.redemption_status === 'REQUIRES_REVIEW') {
          persistedStatus = 'under_review';
          heading = 'Payment Under Review';
        } else if (tx.financial_status === 'FAILED' || tx.financial_status === 'REVERSED') {
          persistedStatus = 'failed';
          heading = 'Payment Failed';
        } else {
          persistedStatus = 'pending';
        }
      } else {
        const chkRes = await pool.query(
          `SELECT status FROM checkout_sessions WHERE reference = $1 ORDER BY created_at DESC LIMIT 1`,
          [rawRef]
        );
        if (chkRes.rows.length > 0 && chkRes.rows[0].status === 'FAILED') {
          persistedStatus = 'failed';
          heading = 'Payment Failed';
        }
      }
    }

    res.send(`
    <html>
      <body style="font-family: sans-serif; text-align: center; padding-top: 50px;">
        <h2>${heading}</h2>
        <p>Reference: ${reference}</p>
        <p>Status: ${escapeHtml(persistedStatus)}</p>
        <p>You can close this window and return to your application.</p>
      </body>
    </html>
  `);
  } catch (err) {
    next(err);
  }
});

// Endpoint for webhooks (async mutation via outbox)
router.post('/webhook', async (req, res, next) => {
  try {
    const signature = (
      req.headers['verif-hash'] ||
      req.headers['verif_hash'] ||
      req.headers['flutterwave-signature'] ||
      req.headers['x-flutterwave-signature'] ||
      req.headers['x-paystack-signature'] || 
      req.headers['x-provider-signature'] || 
      ''
    ).toString();
    
    const rawPayload = req.rawBody || JSON.stringify(req.body);
    
    const provider = getProvider();
    if (!provider.verifyWebhookSignature(rawPayload, signature)) {
      console.warn('Payment webhook signature verification failed');
      return res.status(400).json({ error: { code: 'INVALID_SIGNATURE', message: 'Invalid signature' } });
    }
    
    // Identify provider
    const hasFlwHeader = Boolean(
      req.headers['verif-hash'] ||
      req.headers['verif_hash'] ||
      req.headers['flutterwave-signature'] ||
      req.headers['x-flutterwave-signature']
    );
    const hasPaystackHeader = Boolean(req.headers['x-paystack-signature']);
    const isFlw = hasFlwHeader || (Boolean(req.body.data?.flw_ref) && !hasPaystackHeader);
    const providerName = isFlw ? 'flutterwave' : 'paystack';

    let eventType = String(req.body.event || 'UNKNOWN_EVENT');

    // Normalize Flutterwave charge.completed based on data.status
    if (eventType === 'charge.completed') {
      const chargeStatus = String(req.body.data?.status || '').toLowerCase();
      if (chargeStatus === 'successful' || chargeStatus === '') {
        eventType = 'charge.completed';
      } else {
        eventType = 'charge.failed';
      }
    }

    const { providerEventId, providerTxId, checkoutReference } = deriveWebhookEventIdentity(
      providerName,
      eventType,
      req.body,
      rawPayload
    );

    // Best-effort accountId resolution (never blocks or rejects accountless webhooks)
    let accountId = req.body.data?.meta?.account_id || req.body.data?.metadata?.account_id || req.body.account_id || null;

    if (!accountId && checkoutReference) {
      const uuidMatch = checkoutReference.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i);
      if (uuidMatch) {
        accountId = uuidMatch[1];
      } else {
        try {
          const pool = getPool();
          const sessRes = await pool.query(
            'SELECT account_id FROM checkout_sessions WHERE reference = $1 OR provider_reference = $1 LIMIT 1',
            [checkoutReference]
          );
          if (sessRes.rows[0]?.account_id) {
            accountId = sessRes.rows[0].account_id;
          }
        } catch {
          // Non-fatal: worker resolves attribution authoritatively after provider verification
        }
      }
    }

    const webhookPayload = { ...req.body, _provider: providerName };

    await handleWebhook(
      providerName,
      providerEventId,
      eventType,
      accountId,
      `${providerName}:${providerEventId}`,
      webhookPayload,
      { checkoutReference, providerTxId }
    );

    // Return 200 immediately; outbox worker performs authoritative provider verification
    res.status(200).send('OK');
  } catch (err) {
    next(err);
  }
});

export default router;
