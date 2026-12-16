// @ts-check
import { Router } from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import {
  getBillingSnapshot,
  cancelSubscription,
  resumeSubscription,
  previewSubscriptionChange,
  changeSubscriptionPlan,
  applyPaymentSuccess
} from '../../domain/billing/service.mjs';
import { getSubscriptionPlansCatalog } from '../../domain/plans/service.mjs';
import { createCheckoutSnapshot } from '../../domain/payment/service.mjs';
import { verifyAndRecordPayment } from '../../domain/payment/verification-service.mjs';
import { getPool } from '../../persistence/connection.mjs';
import { signLicensePayload } from '../../domain/licensing/service.mjs';
import { buildEnvelope } from '../../protocol/envelope.mjs';

const router = Router();

// GET /api/v1/billing - Snapshot
router.get('/', operatorAuth, async (req, res, next) => {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const snapshot = await getBillingSnapshot(accountId);
    res.json(snapshot);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/billing/complete - Desktop payment completion landing (persisted state only, never trusts query status)
router.get('/complete', async (req, res, next) => {
  try {
    const rawRef = String(req.query.reference || req.query.trxref || req.query.tx_ref || '').trim();
    let title = 'Payment Verification Pending';
    let message = 'Returning to SportyBet Multiview Workstation. Verification is in progress...';
    let accent = '#f59e0b';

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
          title = 'Payment Authorized';
          message = 'Your subscription is active. Returning to SportyBet Multiview Workstation...';
          accent = '#00d664';
        } else if (tx.redemption_status === 'REQUIRES_REVIEW') {
          title = 'Payment Under Review';
          message = 'Your payment was received and is awaiting manual review before activation.';
          accent = '#f59e0b';
        } else if (tx.financial_status === 'FAILED' || tx.financial_status === 'REVERSED') {
          title = 'Payment Not Completed';
          message = 'The payment could not be completed.';
          accent = '#ef4444';
        }
      }
    }

    res.type('html').send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0c0d12; color: #f0f2f5; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; }
    .card { background: #161822; border: 1px solid #282c3f; border-radius: 12px; padding: 32px 48px; }
    h2 { color: ${accent}; margin-top: 0; }
    p { color: #8a90a5; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${title}</h2>
    <p>${message}</p>
  </div>
</body>
</html>`);
  } catch (err) {
    next(err);
  }
});

// GET /api/v1/billing/plans - Dynamic Server-Driven Subscription Plans Catalog (CNT-BILL-PLANS-01)
router.get('/plans', async (req, res, next) => {
  try {
    const catalog = await getSubscriptionPlansCatalog();
    res.json(catalog);
  } catch (err) {
    next(err);
  }
});

// Checkout handler supporting Contract Section 8.1 #13 and backward compatibility
async function handleCheckout(req, res, next) {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const idempotencyKey = req.headers['idempotency-key'] || req.body?.idempotencyKey;
    if (!idempotencyKey) {
      return res.status(400).json({
        error: {
          code: 'BE_VALIDATION_MISSING_IDEMPOTENCY_KEY',
          message: 'Missing required Idempotency-Key header for checkout request'
        }
      });
    }
    const { planId, planName, billingInterval = 'monthly', returnUrl, amount, amountMinor } = req.body || {};
    if (amount !== undefined || amountMinor !== undefined) {
      return res.status(400).json({
        error: {
          code: 'CLIENT_AMOUNT_FORBIDDEN',
          message: 'Client-supplied checkout amount is not permitted'
        }
      });
    }
    const targetPlanId = (planId || planName || 'pro').toLowerCase();
    const interval = (billingInterval || 'monthly').toLowerCase();

    const configuredSiteUrl = typeof process.env.SITE_URL === 'string' ? process.env.SITE_URL.trim().replace(/\/+$/, '') : '';
    const fallbackReturnUrl = configuredSiteUrl
      ? `${configuredSiteUrl}/checkout/success`
      : (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:3000/workspace/billing');
    const effectiveReturnUrl = returnUrl || fallbackReturnUrl;
    if (!effectiveReturnUrl) {
      return res.status(400).json({
        error: {
          code: 'INVALID_RETURN_URL',
          message: 'returnUrl is required when SITE_URL is not configured'
        }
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
      planId: targetPlanId,
      billingInterval: interval,
      returnUrl: effectiveReturnUrl,
      idempotencyKey: idempotencyKey.toString()
    });

    res.json({
      sessionId: result.sessionId,
      checkoutUrl: result.checkoutUrl,
      authorizationUrl: result.authorizationUrl,
      reference: result.reference,
      accessCode: result.accessCode,
      amount: result.amount,
      currency: result.currency,
      currencySymbol: result.currencySymbol,
      planName: result.planName,
      billingInterval: result.billingInterval,
      ...(result.replayed ? { status: result.status } : {})
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/billing/checkout & /checkout/initialize
router.post('/checkout', operatorAuth, handleCheckout);
router.post('/checkout/initialize', operatorAuth, handleCheckout);

// Verification handler supporting /checkout/verify and /verify with durable transaction recording
async function handleVerify(req, res, next) {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const { reference, planId, billingInterval } = req.body || {};

    if (!reference) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'Missing transaction reference' } });
    }

    let outcome;
    try {
      outcome = await verifyAndRecordPayment({
        reference: String(reference).trim(),
        callerAccountId: accountId,
        source: 'verify_endpoint',
        requireCheckoutSession: true
      });
    } catch (verifyErr) {
      const status = verifyErr?.status || 400;
      const safeError = String(verifyErr?.message || 'Payment provider verification failed')
        .replace(/<[^>]*>/g, ' ')
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
      return res.status(status).json({
        verified: false,
        ...(verifyErr?.retryable ? { retryable: true } : {}),
        ...(verifyErr?.code ? { code: verifyErr.code } : {}),
        error: safeError || 'Payment provider verification failed'
      });
    }

    if (!outcome.verified) {
      const snapshot = await getBillingSnapshot(accountId);
      let httpStatus = 400;
      if (outcome.pending || outcome.code === 'PAYMENT_PENDING') {
        httpStatus = 202;
      } else if (outcome.code === 'LICENSE_REVOKED') {
        httpStatus = 403;
      } else if (outcome.code === 'PAYMENT_AMOUNT_MISMATCH') {
        httpStatus = 402;
      } else if (
        outcome.code === 'CHECKOUT_NOT_COMPLETED' ||
        outcome.code === 'DUPLICATE_CHECKOUT_PAYMENT' ||
        outcome.code === 'PROVIDER_TX_ID_MISMATCH' ||
        outcome.code === 'PROVIDER_TX_COLLISION' ||
        outcome.code === 'NO_CHECKOUT_ASSOCIATION' ||
        outcome.code === 'CURRENCY_MISMATCH' ||
        outcome.code === 'INACTIVE_PLAN'
      ) {
        httpStatus = 409;
      }
      return res.status(httpStatus).json({
        verified: false,
        ...(outcome.pending ? { pending: true } : {}),
        ...(outcome.checkoutNotCompleted ? { checkoutNotCompleted: true } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        ...(outcome.requiresReview ? { requiresReview: true } : {}),
        error: outcome.error || 'Payment transaction was not successful or has not been completed',
        snapshot
      });
    }

    const paymentResult = outcome.redemption;
    const snapshot = await getBillingSnapshot(accountId);
    const responseCapabilities = paymentResult?.capabilities || [
      'CAP_EXECUTE',
      'CAP_OFFLINE_GRACE',
      'CAP_TELEMETRY_WRITE',
      'CAP_CONFIG_MODIFY',
      'CAP_AUTOMATION_START',
      'CAP_AUTOMATION_STOP',
      'CAP_ACCOUNT_MANAGE',
      'CAP_FILE_UPLOAD',
      'CAP_TACTICAL_BET',
      'CAP_CASH_OUT'
    ];
    const rawLicense = paymentResult ? {
      id: paymentResult.licenseId,
      licenseId: paymentResult.licenseId,
      accountId,
      status: paymentResult.licenseStatus || 'VALID',
      planId: paymentResult.planId,
      expiresAt: paymentResult.expiresAt || snapshot?.expirationDate || null,
      capabilities: paymentResult.capabilities,
      limits: paymentResult.limits
    } : {
      id: snapshot?.subscription?.id || `lic-${accountId}`,
      licenseId: snapshot?.subscription?.id || `lic-${accountId}`,
      accountId,
      status: 'VALID',
      planId: snapshot?.subscription?.planId || 'pro',
      expiresAt: snapshot?.expirationDate || null,
      capabilities: responseCapabilities
    };
    const signedLicense = rawLicense.status === 'VALID'
      ? await signLicensePayload(rawLicense)
      : rawLicense;

    const responsePayload = {
      verified: true,
      status: 'Authorized',
      ...(outcome.requiresReview ? { requiresReview: true } : {}),
      snapshot,
      license: signedLicense,
      capabilities: responseCapabilities
    };
    const signedEnvelope = await buildEnvelope(responsePayload, 1);

    res.json({
      ...signedEnvelope,
      ...responsePayload
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/billing/checkout/verify & /verify
router.post('/checkout/verify', operatorAuth, handleVerify);
router.post('/verify', operatorAuth, handleVerify);

// Cancellation handlers
async function handleCancel(req, res, next) {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const result = await cancelSubscription(accountId);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

router.post('/subscription/cancel', operatorAuth, handleCancel);
router.post('/cancel', operatorAuth, handleCancel);

// Resume handlers
async function handleResume(req, res, next) {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const result = await resumeSubscription(accountId);
    res.json(result);
  } catch (err) {
    next(err);
  }
}

router.post('/subscription/resume', operatorAuth, handleResume);
router.post('/resume', operatorAuth, handleResume);

// POST /api/v1/billing/session - Manage cards portal session
router.post('/session', operatorAuth, async (req, res, next) => {
  try {
    res.json({ portalUrl: 'https://flutterwave.com' });
  } catch (err) {
    next(err);
  }
});

// Read-only checkout session polling endpoint (INT-007)
router.get('/checkout/sessions/:id', operatorAuth, async (req, res, next) => {
  try {
    const pool = getPool();
    const idOrRef = req.params.id;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrRef);
    const { rows } = await pool.query(
      `SELECT session_id, status, action, receipt_id, failure_code, failure_message, charged
       FROM checkout_sessions
       WHERE account_id = $1 AND (${isUuid ? 'session_id = $2::uuid OR ' : ''}reference = $2::text)
       LIMIT 1`,
      [req.accountId, idOrRef]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Checkout session not found' } });
    }
    const s = rows[0];
    return res.json({
      id: s.session_id,
      status: s.status.toLowerCase(),
      ...(s.action ? { action: s.action } : {}),
      ...(s.receipt_id ? { receipt_id: s.receipt_id } : {}),
      ...(s.status === 'FAILED'
        ? {
            failure: {
              code: s.failure_code || 'PAYMENT_DECLINED',
              message: s.failure_message || 'Payment could not be completed.',
              charged: Boolean(s.charged),
            },
          }
        : {}),
    });
  } catch (err) {
    return next(err);
  }
});

// Available payment methods for NGN checkout (INT-008)
router.get('/payment-methods', (_req, res) => {
  return res.json([
    { id: 'pm-card', kind: 'card', label: 'Debit or credit card (NGN)' },
    { id: 'pm-transfer', kind: 'bank_transfer', label: 'Bank transfer' },
    { id: 'pm-wallet', kind: 'wallet', label: 'Mobile wallet' },
  ]);
});

// Plan change proration preview (INT-009)
router.get('/subscription/change-preview', operatorAuth, async (req, res, next) => {
  try {
    const rawPlanId = String(req.query.planId || '').trim();
    // @ts-ignore
    const preview = await previewSubscriptionChange(req.accountId, rawPlanId);
    return res.json(preview);
  } catch (err) {
    return next(err);
  }
});

// Plan change commit (INT-009)
router.post('/subscription/change', operatorAuth, async (req, res, next) => {
  try {
    const idempotencyKey = req.headers['idempotency-key'];
    if (!idempotencyKey) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'Idempotency-Key header is required' } });
    }
    const rawPlanId = String(req.body?.plan_id || req.body?.planId || '').trim();
    // @ts-ignore
    const result = await changeSubscriptionPlan(req.accountId, rawPlanId, String(idempotencyKey));
    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

// Cursor-paginated invoices (INT-009)
router.get('/invoices', operatorAuth, async (req, res, next) => {
  try {
    const limit = 20;
    const cursor = req.query.cursor ? String(req.query.cursor) : null;
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, reference, amount, currency, status, paid_at, receipt_url, created_at
       FROM invoices
       WHERE account_id = $1
         AND ($2::timestamptz IS NULL OR created_at < $2::timestamptz)
       ORDER BY created_at DESC
       LIMIT $3`,
      [req.accountId, cursor, limit + 1]
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = pageRows.map((inv) => ({
      id: inv.id,
      number: inv.reference,
      issuedAt: (inv.paid_at || inv.created_at).toISOString(),
      amount: Number(inv.amount),
      currency: inv.currency || 'NGN',
      status: inv.status.toLowerCase(),
      ...(inv.receipt_url ? { pdfUrl: inv.receipt_url } : {}),
      refundable: inv.status === 'Paid',
    }));
    const nextCursor = hasMore ? pageRows[pageRows.length - 1].created_at.toISOString() : undefined;
    return res.json({ items, ...(nextCursor ? { nextCursor } : {}) });
  } catch (err) {
    return next(err);
  }
});

// Refund request submission (INT-009)
router.post('/invoices/:id/refund-requests', operatorAuth, async (req, res, next) => {
  try {
    const invoiceId = req.params.id;
    const reason = String(req.body?.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'reason is required' } });
    }
    const pool = getPool();
    const invRes = await pool.query(
      `SELECT id, status FROM invoices WHERE id = $1 AND account_id = $2 LIMIT 1`,
      [invoiceId, req.accountId]
    );
    if (invRes.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Invoice not found' } });
    }
    await pool.query(
      `INSERT INTO refund_requests (invoice_id, account_id, reason, status)
       VALUES ($1, $2, $3, 'requested')`,
      [invoiceId, req.accountId, reason]
    );
    return res.status(201).json({ invoice_id: invoiceId, status: 'requested' });
  } catch (err) {
    return next(err);
  }
});

export default router;
