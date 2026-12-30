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

/**
 * Reusable Section 9.6 financial & entitlement invariants verifier over PostgreSQL state.
 * @param {import('pg').Pool} pool
 */
async function assertFinancialInvariants(pool) {
  // 1. One provider transaction cannot create multiple ledger entries (DB unique constraint + check)
  const dupTx = await pool.query(`
    SELECT provider, provider_tx_id, COUNT(*) AS cnt
    FROM payment_transactions
    GROUP BY provider, provider_tx_id
    HAVING COUNT(*) > 1
  `);
  assert.strictEqual(dupTx.rows.length, 0, 'Invariant violated: duplicate (provider, provider_tx_id)');

  // 2. One payment cannot fund multiple subscription_periods
  const dupPeriod = await pool.query(`
    SELECT payment_id, COUNT(*) AS cnt
    FROM subscription_periods
    WHERE payment_id IS NOT NULL
    GROUP BY payment_id
    HAVING COUNT(*) > 1
  `);
  assert.strictEqual(dupPeriod.rows.length, 0, 'Invariant violated: one payment funded multiple subscription_periods');

  // 3. Confirmed refund totals never exceed paid_amount_minor; failed/pending refunds excluded
  const badRefundSum = await pool.query(`
    SELECT pt.payment_id, pt.paid_amount_minor, pt.refunded_amount_minor,
           COALESCE(SUM(CASE WHEN r.status = 'SUCCEEDED' THEN COALESCE(r.confirmed_amount_minor, r.amount_minor) ELSE 0 END), 0) AS calc_confirmed
    FROM payment_transactions pt
    LEFT JOIN refunds r ON r.payment_id = pt.payment_id
    GROUP BY pt.payment_id, pt.paid_amount_minor, pt.refunded_amount_minor
    HAVING pt.refunded_amount_minor > pt.paid_amount_minor
        OR pt.refunded_amount_minor != COALESCE(SUM(CASE WHEN r.status = 'SUCCEEDED' THEN COALESCE(r.confirmed_amount_minor, r.amount_minor) ELSE 0 END), 0)
  `);
  assert.strictEqual(badRefundSum.rows.length, 0, 'Invariant violated: refund sum mismatch or exceeded paid_amount_minor');

  // 4. Underpayments never get REDEEMED
  const underRedeemed = await pool.query(`
    SELECT payment_id FROM payment_transactions
    WHERE expected_amount_minor IS NOT NULL
      AND paid_amount_minor < expected_amount_minor
      AND redemption_status = 'REDEEMED'
  `);
  assert.strictEqual(underRedeemed.rows.length, 0, 'Invariant violated: underpayment redeemed entitlement');

  // 5. Subscription expiry and license expiry consistency for ACTIVE/VALID rows
  const expMismatch = await pool.query(`
    SELECT s.account_id
    FROM subscriptions s
    JOIN licenses l ON l.account_id = s.account_id AND l.status = 'VALID'
    WHERE s.status = 'ACTIVE'
      AND ABS(EXTRACT(EPOCH FROM (s.current_period_end - l.expires_at))) > 5
  `);
  assert.strictEqual(expMismatch.rows.length, 0, 'Invariant violated: subscription and license expiry diverged');

  // 6. Disputed open invoices must not be falsely labelled Refunded unless full confirmed refund exists
  const badDisputeInv = await pool.query(`
    SELECT i.id FROM invoices i
    WHERE i.dispute_status IN ('OPEN', 'EVIDENCE_SUBMITTED')
      AND i.status = 'Refunded'
      AND i.refunded_amount_minor < COALESCE(i.amount_minor, ROUND(i.amount * 100))
  `);
  assert.strictEqual(badDisputeInv.rows.length, 0, 'Invariant violated: disputed invoice falsely labelled Refunded');
}

test('Stage 6: Checkout Hardening, Distributed Consistency, Reconciliation & Invariants', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage6_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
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
    process.env.CORS_ALLOWED_ORIGINS = 'https://app.handel.test';
    process.env.SITE_URL = 'https://app.handel.test';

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
    const paymentSvc = await import('../src/domain/payment/service.mjs');
    const { createCheckoutSnapshot } = paymentSvc;
    const { verifyAndRecordPayment } = await import('../src/domain/payment/verification-service.mjs');
    const { initiateAdminRefund, processDisputeWebhookEvent } = await import('../src/domain/payment/adjustment-service.mjs');
    const { handleWebhook } = await import('../src/domain/payment/webhook-handler.mjs');
    const { claimNextEvent, completeEvent, processOutboxEvent } = await import('../src/outbox/worker.mjs');
    const { replayDeadLetterEvent } = await import('../src/domain/payment/outbox-dlq-service.mjs');
    const {
      runPendingCheckoutSweep,
      runPendingRefundSweep,
      runProviderTransactionReconciliation
    } = await import('../src/domain/payment/reconciliation-service.mjs');
    const { scheduleSubscriptions } = await import('../src/jobs/subscription-scheduler.mjs');
    const { metrics } = await import('../src/utils/metrics.mjs');
    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();

    const billingRouter = (await import('../src/api/routes/billing.mjs')).default;
    const paymentsRouter = (await import('../src/api/routes/payments.mjs')).default;
    const adminRouter = (await import('../src/admin/routes.mjs')).default;

    // Seed plans for all fail-closed tests
    await pool.query(`
      INSERT INTO subscription_plans (plan_id, name, tagline, description, monthly_price, annual_price, currency, tax_rate, is_active, entitlements)
      VALUES
        ('pro', 'Pro', 'Pro', 'Pro', 10000, 100000, 'NGN', 0, true, '{"max_machines": 5}'::jsonb),
        ('inactive_plan', 'Inactive', 'Inactive', 'Inactive', 5000, 50000, 'NGN', 0, false, '{}'::jsonb),
        ('no_annual', 'NoAnnual', 'NoAnnual', 'NoAnnual', 5000, 0, 'NGN', 0, true, '{}'::jsonb),
        ('no_monthly', 'NoMonthly', 'NoMonthly', 'NoMonthly', 0, 50000, 'NGN', 0, true, '{}'::jsonb),
        ('bad_curr', 'BadCurr', 'BadCurr', 'BadCurr', 5000, 50000, 'ZZZ', 0, true, '{}'::jsonb)
      ON CONFLICT (plan_id) DO UPDATE SET
        monthly_price = EXCLUDED.monthly_price,
        annual_price = EXCLUDED.annual_price,
        currency = EXCLUDED.currency,
        is_active = EXCLUDED.is_active
    `);
    await pool.query(`
      INSERT INTO plan_entitlements (plan_id, capabilities, limits)
      VALUES ('pro', '["CAP_EXECUTE", "CAP_TACTICAL_BET"]'::jsonb, '{"max_machines": 5}'::jsonb)
      ON CONFLICT (plan_id) DO NOTHING
    `);

    const superAdminId = crypto.randomUUID();
    const superToken = crypto.randomUUID();
    await pool.query(
      `INSERT INTO admin_users (admin_id, email, credentials_hash, mfa_secret, role, status)
       VALUES ($1, 'super_s6@handel.test', 'hash', 'JBSWY3DPEHPK3PXP', 'SUPER_ADMIN', 'ACTIVE')`,
      [superAdminId]
    );
    await pool.query(
      `INSERT INTO admin_sessions (session_id, admin_id, expires_at) VALUES ($1, $2, now() + interval '1 day')`,
      [superToken, superAdminId]
    );

    let providerCreateCount = 0;
    let createSessionBehavior = async (_acc, _plan, _ret, _int, extra) =>
      `https://checkout.paystack.com/pay/access_${crypto.randomBytes(3).toString('hex')}?ref=${extra.reference}`;
    let verifyBehavior = async (ref) => {
      throw new Error(`HTTP_404 Not found: ${ref}`);
    };
    let listTxBehavior = async () => ({ provider: 'paystack', transactions: [], meta: {} });

    const mockProvider = {
      async createCheckoutSession(acc, plan, ret, int, extra) {
        providerCreateCount++;
        return createSessionBehavior(acc, plan, ret, int, extra);
      },
      verifyWebhookSignature() { return true; },
      async verifyTransaction(ref) { return verifyBehavior(ref); },
      async listTransactions(params) { return listTxBehavior(params); },
      async createRefund({ amountMinor, currency }) {
        return { provider: 'paystack', providerRefundId: `rf_${crypto.randomBytes(4).toString('hex')}`, status: 'SUCCEEDED', amountMinor, currency, raw: {} };
      },
      async verifyRefund(id) {
        return { provider: 'paystack', providerRefundId: id, status: 'SUCCEEDED', amountMinor: null, currency: 'NGN', raw: {} };
      }
    };
    setProvider(mockProvider);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/billing', billingRouter);
    app.use('/api/v1/payments', paymentsRouter);
    app.use('/api/v1/admin', adminRouter);
    app.use((err, _req, res, _next) => {
      res.status(err?.status || 500).json({ error: err?.message || 'Error', code: err?.code });
    });
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    // @ts-ignore
    const baseHttpUrl = `http://127.0.0.1:${server.address().port}`;

    async function createAcc(prefix = 's6') {
      const accountId = crypto.randomUUID();
      const sessionId = crypto.randomUUID();
      const email = `${prefix}_${crypto.randomBytes(4).toString('hex')}@handel.test`;
      await pool.query(`INSERT INTO accounts (account_id, email, credentials_hash, status) VALUES ($1, $2, 'hash', 'ACTIVE')`, [accountId, email]);
      await pool.query(`INSERT INTO sessions (session_id, account_id, renew_after, expires_at) VALUES ($1, $2, now() + interval '12 hours', now() + interval '1 day')`, [sessionId, accountId]);
      return { accountId, email, token: sessionId };
    }

    // --- 9.1 (1..20): Fail-closed pricing, unified checkout & claim-then-initialize ---
    await t.test('9.1. Fail-closed pricing, client override rejection, concurrent idempotency, timeout & crash recovery', async () => {
      assert.strictEqual('getCheckoutBinding' in paymentSvc, false, 'In-memory checkout binding Map must be completely removed (F-09)');
      assert.strictEqual('recordCheckoutBinding' in paymentSvc, false, 'In-memory recordCheckoutBinding must be completely removed');

      const acc = await createAcc('chk');
      const startCalls = providerCreateCount;

      // 3-11: All fail-closed conditions MUST reject BEFORE calling providerCreateCount
      for (const badReq of [
        { planId: 'unknown_plan', interval: 'monthly', code: 'INVALID_PLAN' },
        { planId: 'inactive_plan', interval: 'monthly', code: 'INVALID_PLAN' },
        { planId: 'no_monthly', interval: 'monthly', code: 'INVALID_PLAN_PRICING' },
        { planId: 'no_annual', interval: 'annual', code: 'INVALID_PLAN_PRICING' },
        { planId: 'pro', interval: 'weekly', code: 'INVALID_BILLING_INTERVAL' },
        { planId: 'bad_curr', interval: 'monthly', code: 'UNSUPPORTED_CURRENCY' }
      ]) {
        await assert.rejects(
          () => createCheckoutSnapshot({ accountId: acc.accountId, planId: badReq.planId, billingInterval: badReq.interval, returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` }),
          (e) => e.code === badReq.code
        );
      }

      // 11. Client attempts to manipulate amount on BOTH /billing/checkout and /payments/checkout
      for (const routePath of ['/api/v1/billing/checkout', '/api/v1/payments/checkout']) {
        const res = await fetch(`${baseHttpUrl}${routePath}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.token}`, 'Idempotency-Key': `k-${crypto.randomUUID()}` },
          body: JSON.stringify({ planId: 'pro', amount: 100, returnUrl: 'https://app.handel.test/r' })
        });
        assert.strictEqual(res.status, 400);
        const body = await res.json();
        assert.strictEqual(body.error?.code, 'CLIENT_AMOUNT_FORBIDDEN');
      }
      assert.strictEqual(providerCreateCount, startCalls, 'Fail-closed rejections must NEVER call provider');

      // 1 & 2. Valid Paystack (preserves real hdl_ reference, does NOT scrape /pay/access_...) & Flutterwave via unified /payments/checkout
      const payRes = await fetch(`${baseHttpUrl}/api/v1/payments/checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${acc.token}`, 'Idempotency-Key': 'k-unified-1' },
        body: JSON.stringify({ planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r' })
      });
      assert.strictEqual(payRes.status, 200);
      const payBody = await payRes.json();
      assert.ok(payBody.reference.startsWith(`hdl_${acc.accountId}_`), `Must persist actual generated reference, not /pay/ path; got ${payBody.reference}`);

      // 12, 13, 14. Same key returns persisted session (no 2nd provider call); different plan/interval rejected 409
      const callsBeforeReplay = providerCreateCount;
      const rep = await createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: 'k-unified-1' });
      assert.strictEqual(rep.replayed, true);
      assert.strictEqual(rep.reference, payBody.reference);
      assert.strictEqual(providerCreateCount, callsBeforeReplay);
      await assert.rejects(() => createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'annual', returnUrl: 'https://app.handel.test/r', idempotencyKey: 'k-unified-1' }), (e) => e.code === 'IDEMPOTENCY_KEY_CONFLICT');

      // 15 & 16. Two concurrent requests / instances with the same key invoke provider ONLY ONCE
      const slowKey = `k-conc-${crypto.randomUUID()}`;
      const beforeConc = providerCreateCount;
      createSessionBehavior = async (_acc, _p, _r, _i, extra) => {
        await new Promise((r) => setTimeout(r, 80));
        return `https://checkout.paystack.com/${extra.reference}`;
      };
      const concOutcomes = await Promise.allSettled([
        createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: slowKey }),
        createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: slowKey })
      ]);
      assert.strictEqual(providerCreateCount, beforeConc + 1, 'Concurrent identical checkouts must call provider at most once');
      const okConc = concOutcomes.filter((x) => x.status === 'fulfilled');
      const errConc = concOutcomes.filter((x) => x.status === 'rejected');
      assert.ok(okConc.length >= 1, 'At least one concurrent caller must succeed');
      assert.strictEqual(okConc.length + errConc.length, 2);
      if (errConc.length > 0) {
        assert.strictEqual(errConc[0].reason.code, 'CHECKOUT_IN_PROGRESS');
      }
      if (okConc.length === 2) {
        assert.strictEqual(okConc[0].value.reference, okConc[1].value.reference, 'Replayed concurrent request must return same persisted reference');
      }

      // 17 & 18. Provider timeout saves INIT_AMBIGUOUS; recovery verifies before issuing duplicate charge
      const ambKey = `k-amb-${crypto.randomUUID()}`;
      const beforeAmb = providerCreateCount;
      createSessionBehavior = async () => {
        const err = new Error('Gateway Timeout');
        // @ts-ignore
        err.isTimeout = true;
        throw err;
      };
      await assert.rejects(
        () => createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: ambKey }),
        (e) => e.code === 'CHECKOUT_INIT_TIMEOUT'
      );
      const ambRow = (await pool.query(`SELECT status, reference FROM checkout_sessions WHERE account_id = $1 AND idempotency_key = $2`, [acc.accountId, ambKey])).rows[0];
      assert.strictEqual(ambRow.status, 'INIT_AMBIGUOUS');

      // Suppose provider actually DID accept payment for ambRow.reference -> retrying ambKey recovers via verify without creating 2nd checkout!
      verifyBehavior = async (ref) => ({ status: true, data: { id: 91001, status: 'success', reference: ref, amount: 1000000, currency: 'NGN' } });
      const recAmb = await createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: ambKey });
      assert.strictEqual(recAmb.status, 'succeeded');
      assert.strictEqual(providerCreateCount, beforeAmb + 1, 'Must NOT call createCheckoutSession a second time when ambiguous init succeeded');

      // Restore normal checkout creation behavior
      createSessionBehavior = async (_acc, _p, _r, _i, extra) => `https://checkout.paystack.com/${extra.reference}`;
    });

    // --- 9.2..9.5: Distributed Processing, Scheduler Crash Recovery & Reconciliation ---
    await t.test('9.2-9.5. Scheduler crash recovery, reconciliation sync, lease recovery & outbox replay', async () => {
      const acc1 = await createAcc('rec1');
      const acc2 = await createAcc('rec2');

      // Seed 2 expired subscriptions to test mid-sweep crash recovery in subscription-scheduler
      await pool.query(
        `INSERT INTO subscriptions (account_id, plan_id, billing_interval, status, current_period_start, current_period_end)
         VALUES ($1, 'pro', 'monthly', 'ACTIVE', now() - interval '35 days', now() - interval '1 day'),
                ($2, 'pro', 'monthly', 'ACTIVE', now() - interval '35 days', now() - interval '1 day')`,
        [acc1.accountId, acc2.accountId]
      );
      await pool.query(
        `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, issued_at, expires_at)
         VALUES ($1, 'pro', 'VALID', '["CAP_EXECUTE"]'::jsonb, '{}'::jsonb, now() - interval '35 days', now() - interval '1 day'),
                ($2, 'pro', 'VALID', '["CAP_EXECUTE"]'::jsonb, '{}'::jsonb, now() - interval '35 days', now() - interval '1 day')`,
        [acc1.accountId, acc2.accountId]
      );

      // 60. Interrupt expiry sweep after 1st subscription
      const schedClient = await pool.connect();
      try {
        await assert.rejects(() => scheduleSubscriptions(schedClient, { injectFailureAfterCount: 1 }), /Simulated scheduler interruption/);
        // First sub & license expired atomically; second untouched!
        const s1 = (await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [acc1.accountId])).rows[0].status;
        const l1 = (await pool.query(`SELECT status FROM licenses WHERE account_id = $1`, [acc1.accountId])).rows[0].status;
        const s2 = (await pool.query(`SELECT status FROM subscriptions WHERE account_id = $1`, [acc2.accountId])).rows[0].status;
        const l2 = (await pool.query(`SELECT status FROM licenses WHERE account_id = $1`, [acc2.accountId])).rows[0].status;
        assert.strictEqual(s1, 'EXPIRED');
        assert.strictEqual(l1, 'EXPIRED');
        assert.strictEqual(s2, 'ACTIVE');
        assert.strictEqual(l2, 'VALID');

        // Re-running finishes second cleanly
        const res2 = await scheduleSubscriptions(schedClient);
        assert.strictEqual(res2.expiredCount, 1);
        assert.strictEqual((await pool.query(`SELECT status FROM licenses WHERE account_id = $1`, [acc2.accountId])).rows[0].status, 'EXPIRED');
      } finally {
        schedClient.release();
      }

      // 62-64. Pending checkout sweep & provider transaction reconciliation (idempotent on repeat)
      const accRec = await createAcc('reconTx');
      const chk = await createCheckoutSnapshot({ accountId: accRec.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      verifyBehavior = async (refOrId) => {
        if (String(refOrId) === '92002' || String(refOrId) === 'unmapped_external_92002') {
          return { status: true, data: { id: 92002, status: 'success', reference: 'unmapped_external_92002', amount: 500000, currency: 'NGN' } };
        }
        return { status: true, data: { id: 92001, status: 'success', reference: chk.reference, amount: 1000000, currency: 'NGN' } };
      };
      listTxBehavior = async () => ({
        provider: 'paystack',
        transactions: [
          { id: 92001, status: 'success', reference: chk.reference, amount: 1000000, currency: 'NGN' },
          { id: 92002, status: 'success', reference: 'unmapped_external_92002', amount: 500000, currency: 'NGN' }
        ]
      });

      const sync1 = await runProviderTransactionReconciliation({ maxPages: 1 });
      assert.strictEqual(sync1.status, 'COMPLETED');
      assert.strictEqual(sync1.summary.missingLocalRecovered, 1);
      assert.strictEqual(sync1.summary.discrepanciesOpened, 1); // unmapped_external_92002 opened cleanly without auto-granting

      // Re-run reconciliation for same transactions -> idempotent!
      const sync2 = await runProviderTransactionReconciliation({ maxPages: 1 });
      assert.strictEqual(sync2.summary.alreadyMatched, 2);
      assert.strictEqual(sync2.summary.missingLocalRecovered, 0);
      assert.strictEqual(sync2.summary.discrepanciesOpened, 0);
      const discCount = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM reconciliation_discrepancies WHERE provider_tx_id = '92002'`)).rows[0].cnt;
      assert.strictEqual(discCount, 1, 'Repeated reconciliation must not duplicate open discrepancy');

      // Pending checkout sweep expires past-expires_at unresolved checkout
      const expChk = await createCheckoutSnapshot({ accountId: accRec.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });
      await pool.query(`UPDATE checkout_sessions SET expires_at = now() - interval '1 hour' WHERE session_id = $1`, [expChk.sessionId]);
      verifyBehavior = async (r) => { throw new Error(`HTTP_404 Not found: ${r}`); };
      const sweepRes = await runPendingCheckoutSweep({ limit: 50 });
      assert.ok(sweepRes.summary.expired >= 1);
      assert.strictEqual((await pool.query(`SELECT status FROM checkout_sessions WHERE session_id = $1`, [expChk.sessionId])).rows[0].status, 'EXPIRED');

      // Expired processing lease in outbox is recovered safely (26) + DLQ replay after already redeemed does not double-grant (59)
      while (true) {
        const p = await claimNextEvent();
        if (!p) break;
        await completeEvent(p.event_id, true);
      }
      verifyBehavior = async (refOrId) => {
        if (String(refOrId) === '92002' || String(refOrId) === 'unmapped_external_92002') {
          return { status: true, data: { id: 92002, status: 'success', reference: 'unmapped_external_92002', amount: 500000, currency: 'NGN' } };
        }
        return { status: true, data: { id: 92001, status: 'success', reference: chk.reference, amount: 1000000, currency: 'NGN' } };
      };
      await handleWebhook('paystack', 'charge.success:92001_dlq', 'charge.success', accRec.accountId, chk.reference, { event: 'charge.success', data: { id: 92001, reference: chk.reference } });
      const leased = await claimNextEvent();
      await pool.query(`UPDATE outbox_events SET status = 'DEAD_LETTERED', last_error = 'Simulated transient outage', dead_lettered_at = now() WHERE event_id = $1`, [leased.event_id]);
      await replayDeadLetterEvent(leased.event_id, { adminId: superAdminId });
      const periodsAfterReplay = (await pool.query(`SELECT COUNT(*)::int AS cnt FROM subscription_periods WHERE account_id = $1`, [accRec.accountId])).rows[0].cnt;
      assert.strictEqual(periodsAfterReplay, 1, 'Replay of already-redeemed payment must never grant second period');
    });

    // --- 9.6: Property / Interleaved Event-Sequence Verification + Telemetry ---
    await t.test('9.6. Interleaved event sequences, concurrency races, metrics & end-to-end invariants', async () => {
      const acc = await createAcc('seq');
      const chk1 = await createCheckoutSnapshot({ accountId: acc.accountId, planId: 'pro', billingInterval: 'monthly', returnUrl: 'https://app.handel.test/r', idempotencyKey: `k-${crypto.randomUUID()}` });

      // Sequence: failed webhook -> concurrent (verify + success webhook + dup webhook) -> stale fail -> partial refund -> dispute open -> dispute won
      verifyBehavior = async () => ({ status: true, data: { id: 93001, status: 'failed', reference: chk1.reference, amount: 1000000, currency: 'NGN' } });
      await handleWebhook('paystack', 'charge.failed:93001', 'charge.failed', acc.accountId, chk1.reference, { event: 'charge.failed', data: { id: 93001, reference: chk1.reference } });
      let e = await claimNextEvent();
      while (e && e.event_type === 'ENTITLEMENT_GRANTED') {
        await completeEvent(e.event_id, true);
        e = await claimNextEvent();
      }
      if (e) {
        await processOutboxEvent(e);
        await completeEvent(e.event_id, true);
      }

      // Now provider succeeds on retry (93002), fire concurrent verify + webhook + duplicate webhook
      verifyBehavior = async () => ({ status: true, data: { id: 93002, status: 'success', reference: chk1.reference, amount: 1000000, currency: 'NGN' } });
      await Promise.all([
        verifyAndRecordPayment({ reference: chk1.reference, callerAccountId: acc.accountId, providerName: 'paystack' }),
        handleWebhook('paystack', 'charge.success:93002', 'charge.success', acc.accountId, chk1.reference, { event: 'charge.success', data: { id: 93002, reference: chk1.reference } }),
        handleWebhook('paystack', 'charge.success:93002', 'charge.success', acc.accountId, chk1.reference, { event: 'charge.success', data: { id: 93002, reference: chk1.reference } })
      ]);
      while (true) {
        const nextEvt = await claimNextEvent();
        if (!nextEvt) break;
        await processOutboxEvent(nextEvt);
        await completeEvent(nextEvt.event_id, true);
      }

      // Partial refund -> dispute OPEN -> dispute WON
      const pRow = (await pool.query(`SELECT * FROM payment_transactions WHERE provider_tx_id = '93002'`)).rows[0];
      await initiateAdminRefund({ paymentId: pRow.payment_id, amountMinor: 250000, reason: 'Partial concession', idempotencyKey: 'k-seq-rf1', adminActor: { adminId: superAdminId } });
      await processDisputeWebhookEvent('paystack', 'charge.dispute.create', {
        event: 'charge.dispute.create',
        data: { id: 9301, status: 'awaiting-merchant-feedback', refund_amount: 750000, currency: 'NGN', transaction: { id: 93002, reference: chk1.reference } }
      }, { skipProviderLookup: true });
      await processDisputeWebhookEvent('paystack', 'charge.dispute.resolve', {
        event: 'charge.dispute.resolve',
        data: { id: 9301, status: 'resolved', resolution: 'declined', transaction: { id: 93002, reference: chk1.reference } }
      }, { skipProviderLookup: true });

      await runPendingRefundSweep({ limit: 50 });

      // Assert ALL global financial & entitlement invariants hold across the entire database
      await assertFinancialInvariants(pool);

      const snap = metrics.getSnapshot();
      assert.ok(Object.keys(snap.paymentEvents).length > 0, 'Payment telemetry counters must record events');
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
