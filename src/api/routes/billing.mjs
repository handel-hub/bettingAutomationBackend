// @ts-check
import { Router } from 'express';
import { operatorAuth } from '../middleware/operator-auth.mjs';
import {
  getBillingSnapshot,
  cancelSubscription,
  resumeSubscription,
  applyPaymentSuccess
} from '../../domain/billing/service.mjs';
import { getSubscriptionPlansCatalog } from '../../domain/plans/service.mjs';
import { initiateCheckout, recordCheckoutBinding, getCheckoutBinding } from '../../domain/payment/service.mjs';
import { getProvider } from '../../domain/payment/provider.mjs';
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

// GET /api/v1/billing/complete - Desktop payment completion landing
router.get('/complete', (req, res) => {
  res.type('html').send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Payment Complete</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0c0d12; color: #f0f2f5; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; }
    .card { background: #161822; border: 1px solid #282c3f; border-radius: 12px; padding: 32px 48px; }
    h2 { color: #00d664; margin-top: 0; }
    p { color: #8a90a5; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Payment Authorized</h2>
    <p>Returning to SportyBet Multiview Workstation...</p>
  </div>
</body>
</html>`);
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
        code: 'BE_VALIDATION_MISSING_IDEMPOTENCY_KEY',
        error: 'Missing required Idempotency-Key header for checkout request'
      });
    }
    const { planId, planName, billingInterval = 'monthly', returnUrl } = req.body || {};
    const targetPlanId = (planId || planName || 'pro').toLowerCase();
    const interval = (billingInterval || 'monthly').toLowerCase();

    const pool = getPool();
    const planRes = await pool.query('SELECT * FROM subscription_plans WHERE LOWER(plan_id) = $1 AND is_active = true', [targetPlanId]);
    const plan = planRes.rows[0];
    if (!plan) {
      return res.status(400).json({
        code: 'INVALID_PLAN',
        error: `Unknown or inactive subscription plan: ${targetPlanId}`
      });
    }

    const amount = interval === 'annual' ? Number(plan.annual_price) : Number(plan.monthly_price);
    const resolvedPlanName = plan.name;
    const resolvedPlanId = plan.plan_id;

    const effectiveReturnUrl = returnUrl || 'http://localhost:3000/workspace/billing';
    try {
      const parsedReturnUrl = new URL(String(effectiveReturnUrl));
      if (parsedReturnUrl.protocol !== 'http:' && parsedReturnUrl.protocol !== 'https:') {
        return res.status(400).json({ code: 'INVALID_RETURN_URL', error: 'returnUrl must use http or https protocol' });
      }
    } catch {
      return res.status(400).json({ code: 'INVALID_RETURN_URL', error: 'Invalid returnUrl format' });
    }

    // Check persisted idempotency key first (INT-007)
    const existingSess = await pool.query(
      `SELECT session_id, status, action, reference
       FROM checkout_sessions
       WHERE account_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [accountId, idempotencyKey.toString()]
    );
    if (existingSess.rows.length > 0) {
      const s = existingSess.rows[0];
      return res.json({
        sessionId: s.session_id,
        checkoutUrl: s.action?.url || null,
        authorizationUrl: s.action?.url || null,
        reference: s.reference,
        accessCode: s.reference,
        amount,
        currency: 'NGN',
        currencySymbol: '₦',
        planName: resolvedPlanName,
        billingInterval: interval,
        status: s.status.toLowerCase(),
      });
    }

    const checkoutUrl = await initiateCheckout(
      accountId,
      resolvedPlanId,
      effectiveReturnUrl,
      idempotencyKey.toString(),
      interval
    );

    const txRefMatch = checkoutUrl.match(/[?&]tx_ref=([^&#]+)/);
    const payMatch = checkoutUrl.match(/\/pay\/([^?&#]+)/);
    const reference = txRefMatch ? decodeURIComponent(txRefMatch[1]) : (payMatch ? payMatch[1] : `flw_${accountId}_${Date.now()}`);

    const actionPayload = { kind: 'redirect', url: checkoutUrl };
    const insertedSess = await pool.query(
      `INSERT INTO checkout_sessions (
         account_id, plan_id, billing_interval, idempotency_key,
         provider, reference, status, action
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'REQUIRES_ACTION', $7)
       ON CONFLICT (account_id, idempotency_key) DO UPDATE SET updated_at = now()
       RETURNING session_id`,
      [
        accountId,
        resolvedPlanId,
        interval,
        idempotencyKey.toString(),
        process.env.PAYMENT_PROVIDER || 'paystack',
        reference,
        JSON.stringify(actionPayload),
      ]
    );

    recordCheckoutBinding(reference, {
      accountId,
      planId: resolvedPlanId,
      billingInterval: interval,
      expectedAmount: amount
    });

    res.json({
      sessionId: insertedSess.rows[0]?.session_id,
      checkoutUrl,
      authorizationUrl: checkoutUrl, // backward compatibility
      reference,
      accessCode: reference, // backward compatibility
      amount,
      currency: 'NGN',
      currencySymbol: '₦',
      planName: resolvedPlanName,
      billingInterval: interval
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/v1/billing/checkout & /checkout/initialize
router.post('/checkout', operatorAuth, handleCheckout);
router.post('/checkout/initialize', operatorAuth, handleCheckout);

// Verification handler supporting /checkout/verify and /verify with dual-path instant activation
async function handleVerify(req, res, next) {
  try {
    // @ts-ignore
    const accountId = req.accountId;
    const { reference } = req.body;

    if (!reference) {
      return res.status(400).json({ error: 'Missing transaction reference' });
    }

    const provider = getProvider();
    let tx = null;
    try {
      if (provider.verifyTransaction) {
        tx = await provider.verifyTransaction(reference);
      }
    } catch (providerErr) {
      return res.status(400).json({
        verified: false,
        error: providerErr.message || 'Payment provider verification failed'
      });
    }

    // Determine verification success (supporting both Flutterwave 'successful' and Paystack 'success')
    const isSuccess = Boolean(
      tx &&
      (tx.status === 'success' || tx.status === true) &&
      (!tx.data || tx.data.status === 'successful' || tx.data.status === 'success' || !tx.data.status)
    );

    if (!isSuccess) {
      const snapshot = await getBillingSnapshot(accountId);
      return res.status(400).json({
        verified: false,
        error: 'Payment transaction was not successful or has not been completed',
        snapshot
      });
    }

    let paymentResult = null;
    if (isSuccess && accountId) {
      const txMeta = tx.data?.meta || tx.data?.metadata || {};
      const providerRef = String(tx.data?.tx_ref || tx.data?.reference || reference).trim();
      const providerTxId = String(tx.data?.id || reference).trim();
      const boundCheckout = getCheckoutBinding(String(reference).trim()) || getCheckoutBinding(providerRef);

      // 1. Authoritative checkout initiation binding check
      if (boundCheckout && boundCheckout.accountId && boundCheckout.accountId !== accountId) {
        return res.status(403).json({
          verified: false,
          code: 'CROSS_TENANT_REFERENCE_DENIED',
          error: 'Transaction reference was initiated by a different account'
        });
      }

      // 2. Tenant isolation guard: if account_id is embedded in payment metadata, verify it matches
      if (txMeta.account_id && txMeta.account_id !== accountId) {
        return res.status(403).json({ error: 'Transaction belongs to a different account' });
      }

      // 3. Embedded UUID guard in reference / providerRef (e.g. flw_<uuid>_ or account=<uuid>)
      const embeddedFlwMatch = providerRef.match(/^flw_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_/i) ||
        String(reference).match(/^flw_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_/i);
      const embeddedQueryMatch = providerRef.match(/[?&]account=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i) ||
        String(reference).match(/[?&]account=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      const embeddedAccId = embeddedFlwMatch?.[1] || embeddedQueryMatch?.[1] || null;
      if (embeddedAccId && embeddedAccId.toLowerCase() !== String(accountId).toLowerCase()) {
        return res.status(403).json({
          verified: false,
          code: 'CROSS_TENANT_REFERENCE_DENIED',
          error: 'Transaction reference is bound to a different account'
        });
      }

      const pool = getPool();

      // 4. Fallback tenant isolation guard: If metadata, checkout binding, and tx_ref lacked account_id, enforce customer email match
      const hasAuthoritativeAccountBinding = Boolean(
        (txMeta.account_id && txMeta.account_id === accountId) ||
        (boundCheckout && boundCheckout.accountId === accountId) ||
        (embeddedAccId && embeddedAccId.toLowerCase() === String(accountId).toLowerCase())
      );

      const txCustomerEmail = tx.data?.customer?.email ? String(tx.data.customer.email).trim().toLowerCase() : null;
      if (!hasAuthoritativeAccountBinding && txCustomerEmail) {
        const accRes = await pool.query('SELECT email FROM accounts WHERE account_id = $1', [accountId]);
        const callerEmail = accRes.rows[0]?.email ? String(accRes.rows[0].email).trim().toLowerCase() : null;
        if (callerEmail && txCustomerEmail !== callerEmail) {
          return res.status(403).json({
            verified: false,
            code: 'CUSTOMER_EMAIL_MISMATCH',
            error: 'Transaction customer email does not match authenticated account'
          });
        }
      }

      // 5. Prevent plan upgrade spoofing against initiated checkout binding
      if (boundCheckout?.planId && !txMeta.plan_id && req.body.planId && String(req.body.planId).toLowerCase() !== boundCheckout.planId) {
        return res.status(400).json({
          verified: false,
          code: 'PLAN_METADATA_MISMATCH',
          error: `Requested plan (${req.body.planId}) does not match initiated checkout plan (${boundCheckout.planId})`
        });
      }

      const planId = (txMeta.plan_id || boundCheckout?.planId || req.body.planId || 'pro').toLowerCase();
      const billingInterval = (txMeta.billing_interval || boundCheckout?.billingInterval || req.body.billingInterval || 'monthly').toLowerCase();
      const hasVerifiedPlanMeta = Boolean(txMeta.plan_id || boundCheckout?.planId);

      // Verify transaction currency is NGN
      const currency = String(tx.data?.currency || 'NGN').trim().toUpperCase();
      if (currency !== 'NGN') {
        return res.status(400).json({
          verified: false,
          code: 'CURRENCY_MISMATCH',
          error: `Unsupported transaction currency: expected NGN, received ${currency}`
        });
      }

      // Reject missing payment amounts (zero-trust: never default to 10000)
      const rawAmountVal = tx.data?.charged_amount ?? tx.data?.amount;
      if (rawAmountVal === undefined || rawAmountVal === null || Number.isNaN(Number(rawAmountVal)) || Number(rawAmountVal) <= 0) {
        return res.status(400).json({
          verified: false,
          code: 'MISSING_PAYMENT_AMOUNT',
          error: 'Verified transaction is missing a valid positive payment amount'
        });
      }

      // Normalize Paystack minor units (Kobo: 100 Kobo = 1 NGN) vs Flutterwave major units
      const isPaystack = Boolean(
        tx.data?.authorization ||
        tx.data?.domain ||
        (!tx.data?.flw_ref && !tx.data?.charged_amount && tx.data?.status === 'success')
      );
      const rawAmount = Number(rawAmountVal);
      const amount = isPaystack ? (rawAmount / 100) : rawAmount;
      const receiptUrl = tx.data?.receipt_url || null;

      const planRes = await pool.query('SELECT * FROM subscription_plans WHERE LOWER(plan_id) = $1 AND is_active = true', [planId]);
      const plan = planRes.rows[0];

      if (!plan) {
        return res.status(400).json({
          verified: false,
          error: `Unknown or inactive subscription plan: ${planId}`
        });
      }

      const expectedPrice = billingInterval === 'annual' ? Number(plan.annual_price) : Number(plan.monthly_price);
      if (amount < expectedPrice) {
        return res.status(400).json({
          verified: false,
          code: 'PAYMENT_AMOUNT_MISMATCH',
          error: `Payment amount (${amount}) is insufficient for requested plan (${planId}: ${expectedPrice})`
        });
      }
      // Prevent cross-tier plan spoofing (e.g. using a Starter Annual payment to claim Pro Monthly when provider metadata omits plan_id)
      if (!hasVerifiedPlanMeta && amount !== expectedPrice) {
        return res.status(400).json({
          verified: false,
          code: 'PLAN_METADATA_MISMATCH',
          error: `Payment amount (${amount}) does not match exact price (${expectedPrice}) for unverified plan ${planId}`
        });
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        paymentResult = await applyPaymentSuccess(client, {
          accountId,
          planId,
          billingInterval,
          amount,
          reference: providerRef,
          providerTxId,
          receiptUrl
        });
        await client.query('COMMIT');
      } catch (dbErr) {
        await client.query('ROLLBACK');
        if (dbErr && dbErr.code === 'PAYMENT_ALREADY_REDEEMED') {
          return res.status(409).json({
            verified: false,
            code: 'PAYMENT_ALREADY_REDEEMED',
            error: dbErr.message
          });
        }
        throw dbErr;
      } finally {
        client.release();
      }
    }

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
    if (!rawPlanId) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'planId is required' } });
    }
    const [basePlanId, intervalHint] = rawPlanId.split(':');
    const pool = getPool();
    const subRes = await pool.query(
      `SELECT plan_id, billing_interval, current_period_end
       FROM subscriptions WHERE account_id = $1 ORDER BY updated_at DESC LIMIT 1`,
      [req.accountId]
    );
    const planRes = await pool.query(
      `SELECT plan_id, monthly_price, annual_price FROM subscription_plans WHERE LOWER(plan_id) = LOWER($1) AND is_active = true`,
      [basePlanId]
    );
    if (planRes.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Target plan not found' } });
    }
    const target = planRes.rows[0];
    const targetPrice = intervalHint === 'annual' ? Number(target.annual_price) : Number(target.monthly_price);
    const current = subRes.rows[0];
    return res.json({
      fromPlanId: current?.plan_id || 'none',
      toPlanId: rawPlanId,
      prorationAmount: targetPrice,
      nextCharge: targetPrice,
      effectiveAt: new Date().toISOString(),
    });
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
    if (!rawPlanId) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'plan_id is required' } });
    }
    const [basePlanId, intervalHint] = rawPlanId.split(':');
    const pool = getPool();
    const updated = await pool.query(
      `UPDATE subscriptions
       SET plan_id = $2,
           billing_interval = COALESCE($3, billing_interval),
           updated_at = now()
       WHERE account_id = $1 AND status = 'ACTIVE'
       RETURNING subscription_id, plan_id, status, current_period_end`,
      [req.accountId, basePlanId, intervalHint === 'annual' ? 'annual' : intervalHint === 'month' ? 'monthly' : null]
    );
    if (updated.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No active subscription found' } });
    }
    const row = updated.rows[0];
    return res.json({
      id: row.subscription_id,
      planId: row.plan_id,
      status: row.status.toLowerCase(),
      currentPeriodEnd: row.current_period_end,
      cancelAtPeriodEnd: false,
    });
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
