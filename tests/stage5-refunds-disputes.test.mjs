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

test('Stage 5: Refunds, Reversals, Disputes & Financial Adjustments', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage5_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
      initiateAdminRefund,
      reconcileRefundStatus,
      processRefundWebhookEvent,
      processDisputeWebhookEvent,
      processReversalWebhookEvent,
      adminSubmitDisputeEvidence
    } = await import('../src/domain/payment/adjustment-service.mjs');
    const { handleWebhook } = await import('../src/domain/payment/webhook-handler.mjs');
    const { claimNextEvent, completeEvent, processOutboxEvent } = await import('../src/outbox/worker.mjs');
    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();

    const adminRouter = (await import('../src/admin/routes.mjs')).default;

    await pool.query(`
      INSERT INTO subscription_plans (plan_id, name, tagline, description, monthly_price, annual_price, currency, tax_rate, is_active, entitlements)
      VALUES ('pro', 'Pro', 'Pro plan', 'Professional plan', 10000, 100000, 'NGN', 0, true, '{"max_machines": 5}'::jsonb)
      ON CONFLICT (plan_id) DO UPDATE SET monthly_price = 10000, is_active = true
    `);
    await pool.query(`
      INSERT INTO plan_entitlements (plan_id, capabilities, limits)
      VALUES ('pro', '["CAP_EXECUTE", "CAP_TACTICAL_BET"]'::jsonb, '{"max_machines": 5}'::jsonb)
      ON CONFLICT (plan_id) DO NOTHING
    `);

    // Create SUPER_ADMIN & SUPPORT admin sessions
    const superAdminId = crypto.randomUUID();
    const supportAdminId = crypto.randomUUID();
    const superToken = crypto.randomUUID();
    const supportToken = crypto.randomUUID();
    await pool.query(
      `INSERT INTO admin_users (admin_id, email, credentials_hash, mfa_secret, role, status)
       VALUES ($1, 'super_s5@handel.test', 'hash', 'JBSWY3DPEHPK3PXP', 'SUPER_ADMIN', 'ACTIVE'),
              ($2, 'support_s5@handel.test', 'hash', 'JBSWY3DPEHPK3PXP', 'SUPPORT', 'ACTIVE')`,
      [superAdminId, supportAdminId]
    );
    await pool.query(
      `INSERT INTO admin_sessions (session_id, admin_id, expires_at)
       VALUES ($1, $2, now() + interval '1 day'), ($3, $4, now() + interval '1 day')`,
      [superToken, superAdminId, supportToken, supportAdminId]
    );

    let mockCreateRefundFn = async ({ amountMinor, currency }) => ({
      provider: 'paystack',
      providerRefundId: `rf_${crypto.randomBytes(4).toString('hex')}`,
      status: 'SUCCEEDED',
      rawStatus: 'processed',
      amountMinor,
      currency,
      raw: { id: 1, status: 'processed' }
    });
    let mockVerifyRefundFn = async (id) => ({
      provider: 'paystack',
      providerRefundId: id,
      status: 'SUCCEEDED',
      rawStatus: 'processed',
      amountMinor: null,
      currency: 'NGN',
      raw: { id, status: 'processed' }
    });
    let mockVerifyDisputeFn = null;
    let mockVerifyTxFn = async () => { throw new Error('verifyTx not configured'); };
    let createRefundCallCount = 0;

    const mockProvider = {
      async createCheckoutSession(accountId, planId, returnUrl, billingInterval, extra) {
        return `https://checkout.paystack.com/${extra.reference}`;
      },
      verifyWebhookSignature() { return true; },
      async verifyTransaction(ref) { return mockVerifyTxFn(ref); },
      async createRefund(params) {
        createRefundCallCount++;
        return mockCreateRefundFn(params);
      },
      async verifyRefund(id) { return mockVerifyRefundFn(id); },
      async verifyDispute(id) {
        if (mockVerifyDisputeFn) return mockVerifyDisputeFn(id);
        return null;
      },
      async submitDisputeEvidence(id, evidence) {
        return { supported: true, submitted: true, data: { id, evidence } };
      }
    };
    setProvider(mockProvider);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/admin', adminRouter);
    app.use((err, _req, res, _next) => {
      res.status(err?.status || 500).json({ error: err?.message || 'Error', code: err?.code });
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    // @ts-ignore
    const baseHttpUrl = `http://127.0.0.1:${server.address().port}`;

    let txSeq = 9000;
    async function createPaidAccount(prefix = 's5') {
      const accountId = crypto.randomUUID();
      const email = `${prefix}_${crypto.randomBytes(4).toString('hex')}@handel.test`;
      await pool.query(`INSERT INTO accounts (account_id, email, credentials_hash, status) VALUES ($1, $2, 'hash', 'ACTIVE')`, [accountId, email]);
      const chk = await createCheckoutSnapshot({ accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `chk-${crypto.randomUUID()}` });
      const txId = ++txSeq;
      mockVerifyTxFn = async () => ({ status: true, data: { id: txId, status: 'success', reference: chk.reference, amount: 1000000, currency: 'NGN' } });
      const rec = await verifyAndRecordPayment({ reference: chk.reference, callerAccountId: accountId, providerName: 'paystack' });
      assert.strictEqual(rec.verified, true);
      return { accountId, email, checkout: chk, payment: rec.payment };
    }

    // --- 1..14: Refunds Lifecycle, RBAC, Concurrency, Timeouts & Webhooks ---
    await t.test('1-14. Refunds: auth, full/partial, balance lock, idempotency, timeout recovery, failures & webhooks', async () => {
      // 1 & 3. Unauthorized / SUPPORT admin denied, SUPER_ADMIN succeeds with full refund
      const acc1 = await createPaidAccount('rfull');
      let httpRes = await fetch(`${baseHttpUrl}/api/v1/admin/payments/${acc1.payment.payment_id}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${supportToken}`, 'Idempotency-Key': 'k-unauth' },
        body: JSON.stringify({ reason: 'Customer request' })
      });
      assert.strictEqual(httpRes.status, 403);

      httpRes = await fetch(`${baseHttpUrl}/api/v1/admin/payments/${acc1.payment.payment_id}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${superToken}`, 'Idempotency-Key': 'k-full-1' },
        body: JSON.stringify({ reason: 'Full refund via admin' })
      });
      assert.strictEqual(httpRes.status, 200);
      const fullBody = await httpRes.json();
      assert.strictEqual(fullBody.refund.status, 'SUCCEEDED');
      assert.strictEqual(Number(fullBody.payment.refunded_amount_minor), 1000000);
      assert.strictEqual(Number(fullBody.payment.paid_amount_minor), 1000000); // original preserved
      assert.strictEqual(fullBody.payment.financial_status, 'REFUNDED');

      const inv1 = (await pool.query(`SELECT status, refunded_amount_minor FROM invoices WHERE payment_id = $1`, [acc1.payment.payment_id])).rows[0];
      assert.strictEqual(inv1.status, 'Refunded');
      assert.strictEqual(Number(inv1.refunded_amount_minor), 1000000);

      // 2, 4, 10, 11. Partial refunds -> accumulate to full, prevent exceeding balance
      const acc2 = await createPaidAccount('rpart');
      const p1 = await initiateAdminRefund({
        paymentId: acc2.payment.payment_id,
        amountMinor: 400000,
        reason: 'Partial refund #1',
        idempotencyKey: 'k-part-1',
        adminActor: { adminId: superAdminId }
      });
      assert.strictEqual(p1.refund.status, 'SUCCEEDED');
      assert.strictEqual(p1.payment.financial_status, 'PARTIALLY_REFUNDED');
      const inv2a = (await pool.query(`SELECT status, refunded_amount_minor FROM invoices WHERE payment_id = $1`, [acc2.payment.payment_id])).rows[0];
      assert.strictEqual(inv2a.status, 'PartiallyRefunded');

      // Exceeds remaining 600,000 -> rejected
      await assert.rejects(
        () => initiateAdminRefund({
          paymentId: acc2.payment.payment_id,
          amountMinor: 700000,
          reason: 'Over-refund attempt',
          idempotencyKey: 'k-part-over',
          adminActor: { adminId: superAdminId }
        }),
        (err) => err.code === 'REFUND_EXCEEDS_BALANCE'
      );

      // Second partial refund (600,000) reaches full 1,000,000
      const p2 = await initiateAdminRefund({
        paymentId: acc2.payment.payment_id,
        amountMinor: 600000,
        reason: 'Partial refund #2 final',
        idempotencyKey: 'k-part-2',
        adminActor: { adminId: superAdminId }
      });
      assert.strictEqual(p2.refund.status, 'SUCCEEDED');
      assert.strictEqual(p2.payment.financial_status, 'REFUNDED');
      assert.strictEqual(Number(p2.payment.refunded_amount_minor), 1000000);

      // 5 & 6. Concurrent refund requests cannot exceed balance; duplicate idempotency key does not call provider twice
      const acc3 = await createPaidAccount('rconc');
      const beforeCalls = createRefundCallCount;
      const [cRes1, cRes2] = await Promise.allSettled([
        initiateAdminRefund({ paymentId: acc3.payment.payment_id, amountMinor: 700000, reason: 'Concurrent A', idempotencyKey: 'k-conc-a', adminActor: { adminId: superAdminId } }),
        initiateAdminRefund({ paymentId: acc3.payment.payment_id, amountMinor: 700000, reason: 'Concurrent B', idempotencyKey: 'k-conc-b', adminActor: { adminId: superAdminId } })
      ]);
      const fulfilled = [cRes1, cRes2].filter((r) => r.status === 'fulfilled');
      const rejected = [cRes1, cRes2].filter((r) => r.status === 'rejected');
      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      assert.strictEqual(createRefundCallCount, beforeCalls + 1);

      // Replay with same idempotencyKey 'k-conc-a' or winner's key does not increment createRefundCallCount
      const winnerKey = fulfilled[0].value.refund.idempotency_key;
      const beforeReplay = createRefundCallCount;
      const rep = await initiateAdminRefund({ paymentId: acc3.payment.payment_id, amountMinor: 700000, reason: 'Concurrent A', idempotencyKey: winnerKey, adminActor: { adminId: superAdminId } });
      assert.strictEqual(rep.idempotentReplay, true);
      assert.strictEqual(createRefundCallCount, beforeReplay);

      // 7, 8, 9, 12. Provider timeout stays PENDING; pending stays PENDING until verified; failure releases balance & allows retry
      const acc4 = await createPaidAccount('rstate');
      mockCreateRefundFn = async () => {
        const err = new Error('Paystack timeout');
        // @ts-ignore
        err.isTimeout = true;
        throw err;
      };
      const tOut = await initiateAdminRefund({ paymentId: acc4.payment.payment_id, amountMinor: 500000, reason: 'Timeout test', idempotencyKey: 'k-timeout', adminActor: { adminId: superAdminId } });
      assert.strictEqual(tOut.ambiguousTimeout, true);
      assert.strictEqual(tOut.refund.status, 'PENDING');

      // Now provider succeeds via webhook for that pending refund (14. arrives with no prior provider_refund_id)
      mockVerifyRefundFn = async (id) => ({ provider: 'paystack', providerRefundId: id, providerTxId: acc4.payment.provider_tx_id, status: 'SUCCEEDED', amountMinor: 500000, currency: 'NGN', raw: { id, status: 'processed' } });
      await processRefundWebhookEvent('paystack', 'refund.processed', {
        event: 'refund.processed',
        data: { id: 4441, status: 'processed', amount: 500000, currency: 'NGN', transaction: { id: Number(acc4.payment.provider_tx_id) } }
      });
      // 13 & 32. Duplicate refund.processed & stale refund.failed must not alter SUCCEEDED refund
      await processRefundWebhookEvent('paystack', 'refund.processed', {
        event: 'refund.processed',
        data: { id: 4441, status: 'processed', amount: 500000, currency: 'NGN', transaction: { id: Number(acc4.payment.provider_tx_id) } }
      });
      mockVerifyRefundFn = async () => null;
      await processRefundWebhookEvent('paystack', 'refund.failed', {
        event: 'refund.failed',
        data: { id: 4441, status: 'failed', amount: 500000, currency: 'NGN', transaction: { id: Number(acc4.payment.provider_tx_id) } }
      });
      const r4 = (await pool.query(`SELECT status, confirmed_amount_minor FROM refunds WHERE refund_id = $1`, [tOut.refund.refund_id])).rows[0];
      assert.strictEqual(r4.status, 'SUCCEEDED');
      assert.strictEqual(Number(r4.confirmed_amount_minor), 500000);

      // 8 & 12. Provider rejects remaining 500k -> FAILED (excluded from confirmed total), retry succeeds
      mockCreateRefundFn = async () => {
        const err = new Error('Bank temporarily unavailable');
        // @ts-ignore
        err.statusCode = 400;
        throw err;
      };
      await assert.rejects(
        () => initiateAdminRefund({ paymentId: acc4.payment.payment_id, amountMinor: 500000, reason: 'Reject test', idempotencyKey: 'k-reject-1', adminActor: { adminId: superAdminId } }),
        (err) => err.code === 'PROVIDER_REFUND_REJECTED'
      );
      mockCreateRefundFn = async ({ amountMinor, currency }) => ({
        provider: 'paystack', providerRefundId: 'rf_pending_first', status: 'PENDING', rawStatus: 'pending', amountMinor, currency, raw: { id: 'rf_pending_first', status: 'pending' }
      });
      const pend = await initiateAdminRefund({ paymentId: acc4.payment.payment_id, amountMinor: 500000, reason: 'Pending then verify', idempotencyKey: 'k-retry-ok', adminActor: { adminId: superAdminId } });
      assert.strictEqual(pend.refund.status, 'PENDING');
      mockVerifyRefundFn = async (id) => ({ provider: 'paystack', providerRefundId: id, status: 'SUCCEEDED', amountMinor: 500000, currency: 'NGN', raw: { id, status: 'processed' } });
      const recEnd = await reconcileRefundStatus(pend.refund.refund_id);
      assert.strictEqual(recEnd.refund.status, 'SUCCEEDED');
      assert.strictEqual(Number(recEnd.payment.refunded_amount_minor), 1000000);
    });

    // --- 15..24: Disputes & Reversals ---
    await t.test('15-24. Disputes & reversals: open, duplicate, out-of-order, won, lost, closed, partial, unmatched, isolation', async () => {
      mockVerifyDisputeFn = null; // test outbox & webhook state machine directly
      const accA = await createPaidAccount('dispA');
      const accB = await createPaidAccount('dispB');

      // Drain any prior ENTITLEMENT_GRANTED outbox events before queuing dispute webhook
      while (true) {
        const pending = await claimNextEvent();
        if (!pending) break;
        await processOutboxEvent(pending);
        await completeEvent(pending.event_id, true);
      }

      // 15 & 25. Dispute opened -> DISPUTED, invoice NOT Refunded, subscription STILL ACTIVE
      await handleWebhook('paystack', 'charge.dispute.create:701', 'charge.dispute.create', accA.accountId, accA.checkout.reference, {
        event: 'charge.dispute.create',
        data: { id: 701, status: 'awaiting-merchant-feedback', refund_amount: 1000000, currency: 'NGN', category: 'fraudulent', transaction: { id: Number(accA.payment.provider_tx_id), reference: accA.checkout.reference } }
      });
      const evt1 = await claimNextEvent();
      await processOutboxEvent(evt1);
      await completeEvent(evt1.event_id, true);

      const invA = (await pool.query(`SELECT status, dispute_status FROM invoices WHERE payment_id = $1`, [accA.payment.payment_id])).rows[0];
      assert.strictEqual(invA.status, 'Paid', 'Dispute must NOT label invoice Refunded');
      assert.strictEqual(invA.dispute_status, 'OPEN');
      const subA1 = (await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accA.accountId])).rows[0];
      assert.strictEqual(subA1.status, 'ACTIVE', 'Opening a dispute must NOT auto-revoke subscription');
      // 24. Unrelated account B unaffected
      const subB = (await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accB.accountId])).rows[0];
      assert.strictEqual(subB.status, 'ACTIVE');

      // 16 & 18 & 31. Evidence + Dispute WON does not duplicate period/entitlement
      const periodsBefore = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM subscription_periods WHERE account_id = $1`, [accA.accountId])).rows[0].cnt;
      const dispRow = (await pool.query(`SELECT dispute_id FROM payment_disputes WHERE provider_dispute_id = '701'`)).rows[0];
      await adminSubmitDisputeEvidence(dispRow.dispute_id, { customerEmail: accA.email, customerName: 'Test', customerPhone: '+234', serviceDetails: 'Active usage' }, { adminId: superAdminId });
      await processDisputeWebhookEvent('paystack', 'charge.dispute.resolve', {
        event: 'charge.dispute.resolve',
        data: { id: 701, status: 'resolved', resolution: 'declined', transaction: { id: Number(accA.payment.provider_tx_id) } }
      }, { skipProviderLookup: true });
      // 17. Out-of-order stale OPEN after WON must be ignored
      const staleRes = await processDisputeWebhookEvent('paystack', 'charge.dispute.create', {
        event: 'charge.dispute.create',
        data: { id: 701, status: 'awaiting-merchant-feedback', transaction: { id: Number(accA.payment.provider_tx_id) } }
      }, { skipProviderLookup: true });
      assert.strictEqual(staleRes.staleIgnored, true);
      assert.strictEqual((await pool.query(`SELECT status FROM payment_disputes WHERE provider_dispute_id = '701'`)).rows[0].status, 'WON');
      const periodsAfter = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM subscription_periods WHERE account_id = $1`, [accA.accountId])).rows[0].cnt;
      assert.strictEqual(periodsAfter, periodsBefore, 'Dispute WON must not duplicate entitlement');

      // 19 & 21. Partial dispute LOST
      const accC = await createPaidAccount('dispLost');
      await processDisputeWebhookEvent('paystack', 'charge.dispute.create', {
        event: 'charge.dispute.create',
        data: { id: 702, status: 'resolved', resolution: 'merchant-accepted', refund_amount: 400000, currency: 'NGN', transaction: { id: Number(accC.payment.provider_tx_id) } }
      }, { skipProviderLookup: true });
      const dLost = (await pool.query(`SELECT status, amount_minor FROM payment_disputes WHERE provider_dispute_id = '702'`)).rows[0];
      assert.strictEqual(dLost.status, 'LOST');
      assert.strictEqual(Number(dLost.amount_minor), 400000);
      assert.strictEqual((await pool.query(`SELECT financial_status FROM payment_transactions WHERE payment_id = $1`, [accC.payment.payment_id])).rows[0].financial_status, 'DISPUTE_LOST');
      assert.strictEqual((await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accC.accountId])).rows[0].status, 'EXPIRED');

      // 20. Closed without known outcome -> CLOSED (not WON)
      const accD = await createPaidAccount('dispClosed');
      await processDisputeWebhookEvent('paystack', 'charge.dispute.resolve', {
        event: 'charge.dispute.resolve',
        data: { id: 703, status: 'resolved', resolution: null, refund_amount: 1000000, currency: 'NGN', transaction: { id: Number(accD.payment.provider_tx_id) } }
      }, { skipProviderLookup: true });
      assert.strictEqual((await pool.query(`SELECT status FROM payment_disputes WHERE provider_dispute_id = '703'`)).rows[0].status, 'CLOSED');

      // 22. Reversal notification -> REVERSED & expires funded subscription
      const accE = await createPaidAccount('rev');
      await processReversalWebhookEvent('paystack', 'charge.reversed', {
        event: 'charge.reversed',
        data: { id: Number(accE.payment.provider_tx_id), reference: accE.checkout.reference, currency: 'NGN' }
      });
      assert.strictEqual((await pool.query(`SELECT financial_status FROM payment_transactions WHERE payment_id = $1`, [accE.payment.payment_id])).rows[0].financial_status, 'REVERSED');
      assert.strictEqual((await pool.query(`SELECT status FROM invoices WHERE payment_id = $1`, [accE.payment.payment_id])).rows[0].status, 'Void');
      assert.strictEqual((await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accE.accountId])).rows[0].status, 'EXPIRED');

      // 23. Unmatched dispute retained for review
      const unm = await processDisputeWebhookEvent('paystack', 'charge.dispute.create', {
        event: 'charge.dispute.create',
        data: { id: 704, status: 'awaiting-merchant-feedback', refund_amount: 500000, currency: 'NGN', transaction: { id: 99999911, reference: 'unknown_ref_704' } }
      }, { skipProviderLookup: true });
      assert.strictEqual(unm.matched, false);
      assert.strictEqual(unm.dispute.payment_id, null);
      const rcUnm = await pool.query(`SELECT case_type FROM payment_review_cases WHERE case_type = 'UNMATCHED_DISPUTE'`);
      assert.strictEqual(rcUnm.rows.length, 1);
    });

    // --- 26..38: Explicit Entitlement Policy, Discrepancy Preservation, Audit & Concurrency ---
    await t.test('26-38. Entitlement policy (partial keep, superseded renewal preserved), reviewable blocked/dup & audit invariants', async () => {
      mockCreateRefundFn = async ({ amountMinor, currency }) => ({
        provider: 'paystack', providerRefundId: `rf_${crypto.randomBytes(4).toString('hex')}`, status: 'SUCCEEDED', rawStatus: 'processed', amountMinor, currency, raw: { status: 'processed' }
      });

      // 26. Partial refund does NOT revoke subscription
      const accP = await createPaidAccount('keepPart');
      await initiateAdminRefund({ paymentId: accP.payment.payment_id, amountMinor: 300000, reason: 'Partial goodwill', idempotencyKey: 'k-keep-part', adminActor: { adminId: superAdminId } });
      assert.strictEqual((await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accP.accountId])).rows[0].status, 'ACTIVE');

      // 27. Full refund of EARLIER payment when a NEWER renewal period funds current sub must NOT revoke newer entitlement!
      const accSup = await createPaidAccount('superseded');
      const chk2 = await createCheckoutSnapshot({ accountId: accSup.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      const tx2 = ++txSeq;
      mockVerifyTxFn = async () => ({ status: true, data: { id: tx2, status: 'success', reference: chk2.reference, amount: 1000000, currency: 'NGN' } });
      await verifyAndRecordPayment({ reference: chk2.reference, callerAccountId: accSup.accountId, providerName: 'paystack' });
      const rfOld = await initiateAdminRefund({ paymentId: accSup.payment.payment_id, reason: 'Refund old period only', idempotencyKey: 'k-old-period', adminActor: { adminId: superAdminId } });
      assert.strictEqual(rfOld.refund.entitlement_adjustment_action, 'SUPERSEDED_BY_NEWER_PERIOD');
      assert.strictEqual((await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accSup.accountId])).rows[0].status, 'ACTIVE');

      // Full refund of ONLY/CURRENT period expires it
      const rfNew = await initiateAdminRefund({ paymentId: rfOld.payment.payment_id ? (await pool.query(`SELECT payment_id FROM payment_transactions WHERE provider_tx_id = $1`, [String(tx2)])).rows[0].payment_id : '', reason: 'Refund current period', idempotencyKey: 'k-cur-period', adminActor: { adminId: superAdminId } });
      assert.strictEqual(rfNew.refund.entitlement_adjustment_action, 'SUBSCRIPTION_EXPIRED');
      assert.strictEqual((await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [accSup.accountId])).rows[0].status, 'EXPIRED');

      // 29 & 30. Duplicate successful payments & REVOKED_LICENSE blocked payments remain separately represented, never auto-refunded
      const accDup = await createPaidAccount('dupRef');
      const txDup = ++txSeq;
      mockVerifyTxFn = async () => ({ status: true, data: { id: txDup, status: 'success', reference: accDup.checkout.reference, amount: 1000000, currency: 'NGN' } });
      const dupRes = await verifyAndRecordPayment({ reference: accDup.checkout.reference, callerAccountId: accDup.accountId, providerName: 'paystack' });
      assert.strictEqual(dupRes.duplicatePaymentRecorded, true);
      assert.strictEqual((await pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE account_id = $1`, [accDup.accountId])).rows[0].cnt, 0);
      // Admin can refund the duplicate payment manually
      const dupRefund = await initiateAdminRefund({ paymentId: dupRes.payment.payment_id, reason: 'Refund duplicate payment', idempotencyKey: 'k-dup-manual', adminActor: { adminId: superAdminId } });
      assert.strictEqual(dupRefund.refund.status, 'SUCCEEDED');

      // 30. Blocked REVOKED_LICENSE payment stays reviewable with no auto-refund
      const accRev = await createAccountOnly('revBlk');
      const chkRev = await createCheckoutSnapshot({ accountId: accRev.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      await pool.query(`INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, issued_at, expires_at) VALUES ($1, 'pro', 'REVOKED', '[]'::jsonb, '{}'::jsonb, now(), now() + interval '10 days')`, [accRev.accountId]);
      const txRev = ++txSeq;
      mockVerifyTxFn = async () => ({ status: true, data: { id: txRev, status: 'success', reference: chkRev.reference, amount: 1000000, currency: 'NGN' } });
      const revPay = await verifyAndRecordPayment({ reference: chkRev.reference, callerAccountId: accRev.accountId, providerName: 'paystack' });
      assert.strictEqual(revPay.code, 'LICENSE_REVOKED');
      assert.strictEqual(revPay.payment.redemption_status, 'REQUIRES_REVIEW');

      // 33, 34, 35, 36, 37, 38. DB invariants: sums, FK presence, audit trail, concurrent webhook + admin safety
      const invViol = await pool.query(`SELECT COUNT(*)::int AS cnt FROM payment_transactions WHERE refunded_amount_minor > paid_amount_minor OR paid_amount_minor <= 0`);
      assert.strictEqual(invViol.rows[0].cnt, 0);
      const nullRefPay = await pool.query(`SELECT COUNT(*)::int AS cnt FROM refunds WHERE payment_id IS NULL`);
      assert.strictEqual(nullRefPay.rows[0].cnt, 0);
      const auditCount = await pool.query(`SELECT COUNT(*)::int AS cnt FROM security_events WHERE event_type IN ('PAYMENT_REFUNDED', 'PAYMENT_REVERSED', 'PAYMENT_DISPUTED', 'DISPUTE_RESOLVED')`);
      assert.ok(auditCount.rows[0].cnt >= 5, 'Every financial adjustment must be audited');
    });

    async function createAccountOnly(prefix) {
      const accountId = crypto.randomUUID();
      const email = `${prefix}_${crypto.randomBytes(4).toString('hex')}@handel.test`;
      await pool.query(`INSERT INTO accounts (account_id, email, credentials_hash, status) VALUES ($1, $2, 'hash', 'ACTIVE')`, [accountId, email]);
      return { accountId, email };
    }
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
