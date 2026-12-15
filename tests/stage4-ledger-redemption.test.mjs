// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import dotenv from 'dotenv';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

dotenv.config({ path: path.resolve(__dirname, '../.env') });

function getIsolatedAdminConnection() {
  const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
  if (!baseUrl) {
    throw new Error('ABORT: Neither TEST_DATABASE_URL nor DATABASE_URL is configured.');
  }
  const parsed = new URL(baseUrl);
  if (parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    throw new Error(`ABORT: Refusing to run disposable DB test against non-local host "${parsed.hostname}".`);
  }
  const configuredDbName = parsed.pathname.replace(/^\//, '');
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';
  return { baseUrl, adminUrl: adminUrl.toString(), configuredDbName };
}

test('Stage 4: Durable Payment Ledger, Redemption, Billing Snapshot & Lifecycle', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage4_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (tempDbName === configuredDbName) {
    throw new Error('ABORT: Test DB name collided with configured DB.');
  }

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  let dbCreated = false;
  let poolMod = null;
  let server = null;

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'true';
    process.env.PAYMENT_PROVIDER = 'paystack';
    process.env.DATABASE_URL = testUrl.toString();

    const setupClient = new pg.Client({ connectionString: testUrl.toString() });
    await setupClient.connect();
    try {
      const migrationFiles = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
      for (const file of migrationFiles) {
        const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
        await setupClient.query('BEGIN');
        await setupClient.query(sql);
        await setupClient.query('COMMIT');
      }
    } finally {
      await setupClient.end();
    }

    poolMod = await import('../src/persistence/connection.mjs');
    const pool = poolMod.getPool();
    const { setProvider } = await import('../src/domain/payment/provider.mjs');
    const { createCheckoutSnapshot } = await import('../src/domain/payment/service.mjs');
    const { verifyAndRecordPayment } = await import('../src/domain/payment/verification-service.mjs');
    const {
      getBillingSnapshot,
      cancelSubscription,
      resumeSubscription,
      changeSubscriptionPlan
    } = await import('../src/domain/billing/service.mjs');
    const { handleWebhook } = await import('../src/domain/payment/webhook-handler.mjs');
    const { claimNextEvent, completeEvent, processOutboxEvent } = await import('../src/outbox/worker.mjs');
    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();

    const billingRouter = (await import('../src/api/routes/billing.mjs')).default;
    const paymentsRouter = (await import('../src/api/routes/payments.mjs')).default;

    // Seed active plans: pro (10,000 monthly / 100,000 annual, tax_rate=0) & starter (5,000 monthly / 50,000 annual, tax_rate=0.05)
    await pool.query(`
      INSERT INTO subscription_plans (plan_id, name, tagline, description, monthly_price, annual_price, currency, tax_rate, is_active, entitlements)
      VALUES
        ('pro', 'Pro', 'Pro plan', 'Professional plan', 10000, 100000, 'NGN', 0, true, '{"max_machines": 5}'::jsonb),
        ('starter', 'Starter', 'Starter plan', 'Starter plan', 5000, 50000, 'NGN', 0.05, true, '{"max_machines": 2}'::jsonb),
        ('enterprise', 'Enterprise', 'Enterprise plan', 'Enterprise plan', 25000, 250000, 'NGN', 0, true, '{"max_machines": 20}'::jsonb)
      ON CONFLICT (plan_id) DO UPDATE SET
        monthly_price = EXCLUDED.monthly_price,
        annual_price = EXCLUDED.annual_price,
        tax_rate = EXCLUDED.tax_rate,
        is_active = EXCLUDED.is_active
    `);
    await pool.query(`
      INSERT INTO plan_entitlements (plan_id, capabilities, limits)
      VALUES
        ('pro', '["CAP_EXECUTE", "CAP_TACTICAL_BET"]'::jsonb, '{"max_machines": 5}'::jsonb),
        ('starter', '["CAP_EXECUTE"]'::jsonb, '{"max_machines": 2}'::jsonb),
        ('enterprise', '["CAP_EXECUTE", "CAP_TACTICAL_BET", "CAP_CASH_OUT"]'::jsonb, '{"max_machines": 20}'::jsonb)
      ON CONFLICT (plan_id) DO NOTHING
    `);

    let currentVerifyFn = async () => {
      throw new Error('currentVerifyFn not configured');
    };

    const mockProvider = {
      async createCheckoutSession(accountId, planId, returnUrl, billingInterval, extra) {
        return `https://checkout.paystack.com/${extra.reference}`;
      },
      verifyWebhookSignature() { return true; },
      async verifyTransaction(ref) { return currentVerifyFn(ref); }
    };
    setProvider(mockProvider);

    // Mount Express test app for HTTP route tests
    const app = express();
    app.use(express.json());
    app.use('/api/v1/billing', billingRouter);
    app.use('/api/v1/payments', paymentsRouter);
    app.use((err, _req, res, _next) => {
      res.status(err?.status || 500).json({ error: err?.message || 'Error', code: err?.code });
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    // @ts-ignore
    const baseHttpUrl = `http://127.0.0.1:${server.address().port}`;

    async function createAccount(prefix = 's4') {
      const accountId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const email = `${prefix}_${crypto.randomBytes(4).toString('hex')}@handel.test`;
      await pool.query(
        `INSERT INTO accounts (account_id, email, credentials_hash, status) VALUES ($1, $2, 'hash', 'ACTIVE')`,
        [accountId, email]
      );
      await pool.query(
        `INSERT INTO sessions (session_id, account_id, renew_after, expires_at) VALUES ($1, $2, now() + interval '12 hours', now() + interval '1 day')`,
        [sessionId, accountId]
      );
      return { account_id: accountId, email, token: sessionId };
    }

    // --- 1..10: Financial Discrepancy Policy ---
    await t.test('1-10. Financial discrepancy policy: exact, underpaid, overpaid, duplicate, renewal, no auto-refund', async () => {
      const acc = await createAccount('disc');

      // 1. Correct payment grants entitlement
      const c1 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8001, status: 'success', reference: c1.reference, amount: 1000000, currency: 'NGN', fees: 15000 } });
      const r1 = await verifyAndRecordPayment({ reference: c1.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.strictEqual(r1.verified, true);
      assert.strictEqual(r1.payment.redemption_status, 'REDEEMED');
      assert.strictEqual(Number(r1.payment.provider_fee_minor), 15000);

      // 2 & 3. Underpayment records payment, withholds entitlement, creates review case
      const c2 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8002, status: 'success', reference: c2.reference, amount: 700000, currency: 'NGN' } });
      const r2 = await verifyAndRecordPayment({ reference: c2.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.strictEqual(r2.verified, false);
      assert.strictEqual(r2.code, 'PAYMENT_AMOUNT_MISMATCH');
      assert.strictEqual(r2.payment.redemption_status, 'REQUIRES_REVIEW');
      const rc2 = await pool.query(`SELECT case_type, expected_amount_minor, actual_amount_minor FROM payment_review_cases WHERE payment_id = $1`, [r2.payment.payment_id]);
      assert.strictEqual(rc2.rows[0].case_type, 'UNDERPAID');
      assert.strictEqual(Number(rc2.rows[0].expected_amount_minor), 1000000);
      assert.strictEqual(Number(rc2.rows[0].actual_amount_minor), 700000);

      // 4, 5, 6. Overpayment grants purchased entitlement, does NOT extend duration, records excess
      const subBefore = (await pool.query(`SELECT current_period_end FROM subscriptions WHERE account_id = $1`, [acc.account_id])).rows[0].current_period_end;
      const c3 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8003, status: 'success', reference: c3.reference, amount: 1500000, currency: 'NGN', fees: 20000 } });
      const r3 = await verifyAndRecordPayment({ reference: c3.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.strictEqual(r3.verified, true);
      assert.strictEqual(r3.requiresReview, true);
      const subAfter = (await pool.query(`SELECT current_period_end FROM subscriptions WHERE account_id = $1`, [acc.account_id])).rows[0].current_period_end;
      const diffDays = (new Date(subAfter).getTime() - new Date(subBefore).getTime()) / 86400000;
      assert.ok(Math.abs(diffDays - 30) < 0.01, `Overpayment must grant only 30 days, got ${diffDays}`);
      const rc3 = await pool.query(`SELECT case_type, details FROM payment_review_cases WHERE payment_id = $1`, [r3.payment.payment_id]);
      assert.strictEqual(rc3.rows[0].case_type, 'OVERPAID');
      assert.strictEqual(rc3.rows[0].details.excessMinor, 500000);

      // 7, 8, 10. Duplicate successful payment on same checkout remains separate & does not grant entitlement or auto-refund
      currentVerifyFn = async () => ({ status: true, data: { id: 8004, status: 'success', reference: c3.reference, amount: 1500000, currency: 'NGN' } });
      const r4 = await verifyAndRecordPayment({ reference: c3.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.strictEqual(r4.duplicatePaymentRecorded, true);
      assert.strictEqual(r4.payment.redemption_status, 'REQUIRES_REVIEW');
      const refunds = await pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE account_id = $1`, [acc.account_id]);
      assert.strictEqual(refunds.rows[0].cnt, 0, 'No automatic refund must be created');

      // 9. Legitimate separate renewal extends subscription
      const c4 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8005, status: 'success', reference: c4.reference, amount: 1000000, currency: 'NGN' } });
      const r5 = await verifyAndRecordPayment({ reference: c4.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.strictEqual(r5.verified, true);
      const periods = await pool.query(`SELECT COUNT(*)::int AS cnt FROM subscription_periods WHERE account_id = $1`, [acc.account_id]);
      assert.strictEqual(periods.rows[0].cnt, 3);
    });

    // --- 11..15: Subscription Periods ---
    await t.test('11-15. Subscription periods: active extends from end, expired starts from now, annual=365d, concurrent safe', async () => {
      const acc = await createAccount('periods');
      // Seed expired subscription
      await pool.query(
        `INSERT INTO subscriptions (account_id, plan_id, billing_interval, status, current_period_start, current_period_end)
         VALUES ($1, 'pro', 'monthly', 'EXPIRED', now() - interval '60 days', now() - interval '30 days')`,
        [acc.account_id]
      );

      // 12. Renewal after expiry starts from now
      const c1 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8101, status: 'success', reference: c1.reference, amount: 1000000, currency: 'NGN' } });
      const r1 = await verifyAndRecordPayment({ reference: c1.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.ok(new Date(r1.redemption.expiresAt).getTime() > Date.now() + 29 * 86400000);

      // 11 & 15. Annual renewal while active extends from existing current_period_end by 365 days
      const endBefore = new Date(r1.redemption.expiresAt).getTime();
      const c2 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'annual', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8102, status: 'success', reference: c2.reference, amount: 10000000, currency: 'NGN' } });
      const r2 = await verifyAndRecordPayment({ reference: c2.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      const endAfter = new Date(r2.redemption.expiresAt).getTime();
      assert.ok(Math.abs((endAfter - endBefore) / 86400000 - 365) < 0.01);

      // 13 & 14. Concurrent verification of the same checkout converges without duplicate periods
      const c3 = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8103, status: 'success', reference: c3.reference, amount: 1000000, currency: 'NGN' } });
      await Promise.all([
        verifyAndRecordPayment({ reference: c3.reference, callerAccountId: acc.account_id, providerName: 'paystack' }),
        verifyAndRecordPayment({ reference: c3.reference, callerAccountId: acc.account_id, providerName: 'paystack' })
      ]);
      const pCount = await pool.query(`SELECT COUNT(*)::int AS cnt FROM subscription_periods WHERE account_id = $1`, [acc.account_id]);
      assert.strictEqual(pCount.rows[0].cnt, 3);
    });

    // --- 16..20: Checkout Association ---
    await t.test('16-20. Checkout association: rejects unassociated, email-only, cross-tenant, and post-checkout price changes', async () => {
      const acc1 = await createAccount('assoc1');
      const acc2 = await createAccount('assoc2');

      // 17. Mismatched account association rejected
      const c1 = await createCheckoutSnapshot({ accountId: acc1.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8201, status: 'success', reference: c1.reference, amount: 1000000, currency: 'NGN' } });
      await assert.rejects(
        () => verifyAndRecordPayment({ reference: c1.reference, callerAccountId: acc2.account_id, providerName: 'paystack' }),
        (err) => err.status === 403
      );

      // 18 & 19. Payment without HANDEL checkout association (even with matching email) is NOT redeemed, preserved for review
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 8202, status: 'success', reference: 'ext_shared_merchant_ref', amount: 1000000, currency: 'NGN', customer: { email: acc1.email } }
      });
      const rUnassoc = await verifyAndRecordPayment({
        reference: 'ext_shared_merchant_ref',
        callerAccountId: acc1.account_id,
        requestedPlanId: 'enterprise',
        providerName: 'paystack'
      });
      assert.strictEqual(rUnassoc.verified, false);
      assert.strictEqual(rUnassoc.code, 'NO_CHECKOUT_ASSOCIATION');
      assert.strictEqual(rUnassoc.payment.redemption_status, 'REQUIRES_REVIEW');

      // 16 & 20. Plan price change after checkout does not alter expected amount or entitlement
      const c2 = await createCheckoutSnapshot({ accountId: acc1.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      try {
        await pool.query(`UPDATE subscription_plans SET monthly_price = 20000 WHERE plan_id = 'pro'`);
        currentVerifyFn = async () => ({ status: true, data: { id: 8203, status: 'success', reference: c2.reference, amount: 1000000, currency: 'NGN' } });
        const rSnap = await verifyAndRecordPayment({ reference: c2.reference, callerAccountId: acc1.account_id, requestedPlanId: 'enterprise', providerName: 'paystack' });
        assert.strictEqual(rSnap.verified, true);
        assert.strictEqual(rSnap.redemption.planId, 'pro');
      } finally {
        await pool.query(`UPDATE subscription_plans SET monthly_price = 10000 WHERE plan_id = 'pro'`);
      }
    });

    // --- 21..25: Verification API Semantics ---
    await t.test('21-25. Verification API HTTP semantics: pending=202, timeout/outage=502 without HTML, FLW & Paystack', async () => {
      const acc = await createAccount('vapi');
      const chk = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });

      // 21. Pending -> 202
      currentVerifyFn = async () => ({ status: true, data: { id: 8301, status: 'pending', reference: chk.reference, amount: 1000000, currency: 'NGN' } });
      let res = await fetch(`${baseHttpUrl}/api/v1/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.token}` },
        body: JSON.stringify({ reference: chk.reference })
      });
      assert.strictEqual(res.status, 202);
      const pendingBody = await res.json();
      assert.strictEqual(pendingBody.pending, true);

      // 22, 23, 24. Provider timeout/outage with HTML -> 502 retryable without raw HTML tags
      currentVerifyFn = async () => { throw new Error('<html><body>503 Service Unavailable</body></html>'); };
      res = await fetch(`${baseHttpUrl}/api/v1/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.token}` },
        body: JSON.stringify({ reference: chk.reference })
      });
      assert.strictEqual(res.status, 502);
      const errBody = await res.json();
      assert.strictEqual(errBody.retryable, true);
      assert.ok(!errBody.error.includes('<html>'), 'Raw HTML must be stripped');

      // 25. Flutterwave reference works via checkout verification
      const chkFlw = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}`, providerName: 'flutterwave' });
      currentVerifyFn = async () => ({ status: 'success', data: { id: 8302, status: 'successful', tx_ref: chkFlw.reference, flw_ref: 'FLW-8302', amount: 10000, currency: 'NGN' } });
      res = await fetch(`${baseHttpUrl}/api/v1/billing/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.token}` },
        body: JSON.stringify({ reference: chkFlw.reference })
      });
      assert.strictEqual(res.status, 200);
      const okBody = await res.json();
      assert.strictEqual(okBody.verified, true);
    });

    // --- 26..35: Subscription Lifecycle, Snapshot, Cancel/Resume, Revoked License ---
    await t.test('26-35. Lifecycle: failed isolation, plan change guard, snapshot accuracy, cancel/resume, revoked license', async () => {
      const acc = await createAccount('life');
      const chk = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'annual', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({
        status: true,
        data: { id: 8401, status: 'success', reference: chk.reference, amount: 10000000, currency: 'NGN' }
      });
      await verifyAndRecordPayment({ reference: chk.reference, callerAccountId: acc.account_id, providerName: 'paystack' });

      // 26. Unrelated failed checkout webhook does NOT move active sub to PAST_DUE
      const failChk = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8402, status: 'failed', reference: failChk.reference, amount: 1000000, currency: 'NGN' } });
      await handleWebhook('paystack', 'charge.failed:8402', 'charge.failed', acc.account_id, failChk.reference, { event: 'charge.failed', data: { id: 8402, reference: failChk.reference } });
      const evt = await claimNextEvent();
      if (evt) {
        await processOutboxEvent(evt);
        await completeEvent(evt.event_id, true);
      }
      const subAfterFail = (await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [acc.account_id])).rows[0];
      assert.strictEqual(subAfterFail.status, 'ACTIVE');

      // 28 & 29. Invalid or unbilled plan change is rejected
      await assert.rejects(() => changeSubscriptionPlan(acc.account_id, 'nonexistent', 'k1'), (e) => e.status === 400);
      await assert.rejects(() => changeSubscriptionPlan(acc.account_id, 'enterprise:monthly', 'k2'), (e) => e.status === 402);

      // 30 & 31. Billing snapshot returns actual plan/annual interval and does NOT fabricate Mastercard/4081
      const snap = await getBillingSnapshot(acc.account_id);
      assert.strictEqual(snap.currentPlanId, 'pro');
      assert.strictEqual(snap.billingInterval, 'Annual');
      assert.strictEqual(snap.price, 100000);
      assert.strictEqual(snap.paymentMethod, null);

      // 32 & 33. Cancel & resume on provider-managed subscription requires provider confirmation
      await pool.query(`UPDATE subscriptions SET provider_subscription_id = 'SUB_REAL_1' WHERE account_id = $1`, [acc.account_id]);
      await assert.rejects(() => cancelSubscription(acc.account_id), (e) => e.status === 501);
      const cRes = await cancelSubscription(acc.account_id, {
        provider: { cancelSubscription: async () => ({ status: 'cancelled' }) }
      });
      assert.strictEqual(cRes.providerCancelled, true);
      await assert.rejects(() => resumeSubscription(acc.account_id), (e) => e.status === 501);
      const stillCancelled = (await pool.query(`SELECT status, cancelled_at FROM subscriptions WHERE account_id = $1`, [acc.account_id])).rows[0];
      assert.strictEqual(stillCancelled.status, 'CANCELLED');
      assert.ok(stillCancelled.cancelled_at !== null);

      // 34 & 35. Revoked local license preserves payment for review and ignores stale Keygen ID
      const accRev = await createAccount('rev');
      const chkRev = await createCheckoutSnapshot({ accountId: accRev.account_id, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      await pool.query(
        `INSERT INTO licenses (account_id, plan_id, status, keygen_license_id, capabilities, limits, issued_at, expires_at)
         VALUES ($1, 'pro', 'REVOKED', 'stale-keygen-id', '[]'::jsonb, '{}'::jsonb, now() - interval '10 days', now() + interval '10 days')`,
        [accRev.account_id]
      );
      currentVerifyFn = async () => ({ status: true, data: { id: 8403, status: 'success', reference: chkRev.reference, amount: 1000000, currency: 'NGN' } });
      const revOutcome = await verifyAndRecordPayment({ reference: chkRev.reference, callerAccountId: accRev.account_id, providerName: 'paystack' });
      assert.strictEqual(revOutcome.verified, false);
      assert.strictEqual(revOutcome.code, 'LICENSE_REVOKED');
      assert.strictEqual(revOutcome.payment.redemption_status, 'REQUIRES_REVIEW');
    });

    // --- 36..40: Accounting & Callbacks ---
    await t.test('36-40. Accounting (fees/tax/minor units) and callback ignores forged ?status=success', async () => {
      const acc = await createAccount('acct');
      const chk = await createCheckoutSnapshot({ accountId: acc.account_id, planId: 'starter', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      currentVerifyFn = async () => ({ status: true, data: { id: 8501, status: 'success', reference: chk.reference, amount: 500000, currency: 'NGN', fees: 7500 } });
      const res = await verifyAndRecordPayment({ reference: chk.reference, callerAccountId: acc.account_id, providerName: 'paystack' });
      assert.strictEqual(res.verified, true);
      const inv = (await pool.query(`SELECT amount_minor, tax_rate FROM invoices WHERE payment_id = $1`, [res.payment.payment_id])).rows[0];
      assert.strictEqual(Number(inv.amount_minor), 500000);
      assert.strictEqual(Number(inv.tax_rate), 0.05);

      // 39 & 40. Forged ?status=success on unverified ref must NOT show success
      const cbForged = await fetch(`${baseHttpUrl}/api/v1/payments/callback?reference=unverified_ref_999&status=success`);
      assert.strictEqual(cbForged.status, 200);
      const cbHtml = await cbForged.text();
      assert.ok(cbHtml.includes('Payment Verification Pending'));
      assert.ok(cbHtml.includes('pending_verification'));

      const compForged = await fetch(`${baseHttpUrl}/api/v1/billing/complete?reference=unverified_ref_999&status=success`);
      assert.strictEqual(compForged.status, 200);
      const compHtml = await compForged.text();
      assert.ok(compHtml.includes('Payment Verification Pending'));

      // Persisted redeemed ref shows Payment Verified!
      const cbOk = await fetch(`${baseHttpUrl}/api/v1/payments/callback?reference=${encodeURIComponent(chk.reference)}`);
      const cbOkHtml = await cbOk.text();
      assert.ok(cbOkHtml.includes('Payment Verified!'));
    });
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (poolMod) {
      await poolMod.closePool();
    }
    if (dbCreated) {
      await adminClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tempDbName]
      );
      await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`);
    }
    await adminClient.end();
  }
});
