// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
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

test('Stage 2: Durable Payment Transactions, Verification, Discrepancy Policy & Redemption', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage2_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (tempDbName === configuredDbName) {
    throw new Error('ABORT: Test DB name collided with configured DB.');
  }

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  let dbCreated = false;
  let poolMod = null;

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;
    process.env.NODE_ENV = 'test';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'true';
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
    const { redeemPayment } = await import('../src/domain/payment/redemption-service.mjs');
    const { processOutboxEvent } = await import('../src/outbox/worker.mjs');

    async function createAccount(prefix) {
      const res = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, status)
         VALUES ($1, 'hash_test', 'ACTIVE')
         RETURNING account_id, email`,
        [`${prefix}_${crypto.randomUUID().slice(0, 8)}@handel.test`]
      );
      return res.rows[0];
    }

    // 1. Correct Paystack payment
    await t.test('1. Correct Paystack payment records durable tx, period, invoice, and license', async () => {
      const acc = await createAccount('ps_ok');
      let capturedRef = null;
      setProvider({
        async createCheckoutSession(accountId, planId, returnUrl, interval, extra) {
          capturedRef = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction(ref) {
          return {
            status: true,
            message: 'Verification successful',
            data: {
              id: 500001,
              domain: 'test',
              status: 'success',
              reference: capturedRef,
              amount: 1000000, // 10,000 NGN in kobo
              fees: 15000,
              currency: 'NGN',
              channel: 'card',
              paid_at: new Date().toISOString(),
              customer: { email: acc.email },
              authorization: { brand: 'visa', last4: '4081', exp_month: '12', exp_year: '2029', authorization_code: 'AUTH_SECRET' },
              metadata: { account_id: acc.account_id, plan_id: 'pro', billing_interval: 'monthly' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      const outcome = await verifyAndRecordPayment({
        reference: chk.reference,
        providerName: 'paystack',
        callerAccountId: acc.account_id
      });

      assert.strictEqual(outcome.verified, true);
      assert.strictEqual(outcome.payment.financial_status, 'SUCCESSFUL');
      assert.strictEqual(outcome.payment.verification_status, 'VERIFIED');
      assert.strictEqual(outcome.payment.redemption_status, 'REDEEMED');
      assert.strictEqual(Number(outcome.payment.paid_amount_minor), 1000000);
      assert.strictEqual(Number(outcome.payment.expected_amount_minor), 1000000);
      assert.strictEqual(Number(outcome.payment.provider_fee_minor), 15000);
      assert.ok(!JSON.stringify(outcome.payment.provider_payload).includes('AUTH_SECRET'), 'Must strip sensitive authorization_code');

      const periods = await pool.query('SELECT * FROM subscription_periods WHERE payment_id = $1', [outcome.payment.payment_id]);
      assert.strictEqual(periods.rows.length, 1);
      assert.strictEqual(periods.rows[0].change_type, 'INITIAL');

      const invs = await pool.query('SELECT * FROM invoices WHERE payment_id = $1', [outcome.payment.payment_id]);
      assert.strictEqual(invs.rows.length, 1);
      assert.strictEqual(Number(invs.rows[0].amount_minor), 1000000);
    });

    // 2. Correct Flutterwave payment
    await t.test('2. Correct Flutterwave payment normalizes major units and fee into minor units', async () => {
      const acc = await createAccount('flw_ok');
      let capturedRef = null;
      setProvider({
        async createCheckoutSession(accountId, planId, returnUrl, interval, extra) {
          capturedRef = extra.reference;
          return `https://checkout.flutterwave.com/v3/hosted/pay/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: 'success',
            data: {
              id: 778899,
              tx_ref: capturedRef,
              flw_ref: 'FLW-MOCK-778899',
              status: 'successful',
              amount: 10000,
              charged_amount: 10150,
              currency: 'NGN',
              payment_type: 'card',
              created_at: new Date().toISOString(),
              customer: { email: acc.email },
              meta: { account_id: acc.account_id, plan_id: 'pro', billing_interval: 'monthly' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });

      const outcome = await verifyAndRecordPayment({
        reference: chk.reference,
        providerName: 'flutterwave',
        callerAccountId: acc.account_id
      });

      assert.strictEqual(outcome.verified, true);
      assert.strictEqual(Number(outcome.payment.paid_amount_minor), 1000000);
      assert.strictEqual(Number(outcome.payment.provider_fee_minor), 15000);
      assert.strictEqual(outcome.payment.redemption_status, 'REDEEMED');
    });

    // 3. Provider verification failure
    await t.test('3. Provider verification failure rejects without granting entitlement', async () => {
      const acc = await createAccount('prov_fail');
      setProvider({
        async verifyTransaction() {
          throw new Error('Upstream 504 Gateway Timeout');
        }
      });

      await assert.rejects(
        () => verifyAndRecordPayment({
          reference: 'hdl_missing_tx',
          providerName: 'paystack',
          callerAccountId: acc.account_id
        }),
        (err) => err.code === 'PROVIDER_VERIFICATION_FAILED' && err.retryable === true
      );

      const subs = await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(subs.rows.length, 0);
    });

    // 4. Provider transaction identity mismatch
    await t.test('4. Provider transaction identity mismatch holds for review without entitlement', async () => {
      const acc = await createAccount('id_mismatch');
      setProvider({
        async createCheckoutSession(accountId, planId, returnUrl, interval, extra) {
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600001,
              domain: 'test',
              status: 'success',
              reference: 'different_provider_ref_999',
              amount: 1000000,
              currency: 'NGN',
              metadata: { account_id: acc.account_id, plan_id: 'pro' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      const outcome = await verifyAndRecordPayment({
        reference: chk.reference,
        providerName: 'paystack',
        callerAccountId: acc.account_id
      });

      assert.strictEqual(outcome.verified, false);
      assert.strictEqual(outcome.code, 'PROVIDER_TX_ID_MISMATCH');
      assert.strictEqual(outcome.payment.redemption_status, 'REQUIRES_REVIEW');

      const cases = await pool.query('SELECT * FROM payment_review_cases WHERE payment_id = $1', [outcome.payment.payment_id]);
      assert.strictEqual(cases.rows.length, 1);
      assert.strictEqual(cases.rows[0].case_type, 'PROVIDER_TX_ID_MISMATCH');
    });

    // 5. Currency mismatch
    await t.test('5. Currency mismatch records durable transaction and review case without entitlement', async () => {
      const acc = await createAccount('curr_mismatch');
      let refVal = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600002,
              domain: 'test',
              status: 'success',
              reference: refVal,
              amount: 1000000,
              currency: 'USD',
              metadata: { account_id: acc.account_id, plan_id: 'pro' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      const outcome = await verifyAndRecordPayment({
        reference: chk.reference,
        providerName: 'paystack',
        callerAccountId: acc.account_id
      });

      assert.strictEqual(outcome.verified, false);
      assert.strictEqual(outcome.code, 'CURRENCY_MISMATCH');
      assert.strictEqual(outcome.payment.currency, 'USD');
      assert.strictEqual(outcome.payment.redemption_status, 'REQUIRES_REVIEW');

      const subs = await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(subs.rows.length, 0);
    });

    // 6. Underpayment blocks entitlement & cannot be bypassed
    await t.test('6. Underpayment preserves tx, creates review case, blocks entitlement, and resists retries', async () => {
      const acc = await createAccount('underpaid');
      let refVal = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600003,
              domain: 'test',
              status: 'success',
              reference: refVal,
              amount: 750000, // 7,500 NGN instead of 10,000 NGN
              currency: 'NGN',
              metadata: { account_id: acc.account_id, plan_id: 'pro' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      const outcome1 = await verifyAndRecordPayment({ reference: chk.reference, providerName: 'paystack', callerAccountId: acc.account_id });
      const outcome2 = await verifyAndRecordPayment({ reference: chk.reference, providerName: 'paystack', callerAccountId: acc.account_id });

      assert.strictEqual(outcome1.verified, false);
      assert.strictEqual(outcome2.verified, false);
      assert.strictEqual(outcome1.payment.financial_status, 'SUCCESSFUL');
      assert.strictEqual(outcome1.payment.verification_status, 'VERIFIED');
      assert.strictEqual(outcome1.payment.redemption_status, 'REQUIRES_REVIEW');
      assert.strictEqual(Number(outcome1.payment.paid_amount_minor), 750000);

      // Even direct manual call to redeemPayment must refuse underpayment
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const direct = await redeemPayment(client, { paymentId: outcome1.payment.payment_id });
        await client.query('COMMIT');
        assert.strictEqual(direct.redeemed, false);
        assert.strictEqual(direct.reason, 'UNDERPAID');
      } finally {
        client.release();
      }

      const cases = await pool.query('SELECT * FROM payment_review_cases WHERE payment_id = $1', [outcome1.payment.payment_id]);
      assert.strictEqual(cases.rows.length, 1);
      assert.strictEqual(cases.rows[0].case_type, 'UNDERPAID');
      assert.strictEqual(Number(cases.rows[0].expected_amount_minor), 1000000);
      assert.strictEqual(Number(cases.rows[0].actual_amount_minor), 750000);

      const subs = await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(subs.rows.length, 0);
    });

    // 7, 8, 9. Overpayment grants purchased entitlement, does NOT extend duration, and creates review case
    await t.test('7-9. Overpayment grants purchased plan only, does not extend duration, and opens review case', async () => {
      const acc = await createAccount('overpaid');
      let refVal = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600004,
              domain: 'test',
              status: 'success',
              reference: refVal,
              amount: 1500000, // 15,000 NGN for 10,000 NGN pro monthly
              currency: 'NGN',
              metadata: { account_id: acc.account_id, plan_id: 'pro', billing_interval: 'monthly' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      const outcome = await verifyAndRecordPayment({ reference: chk.reference, providerName: 'paystack', callerAccountId: acc.account_id });

      assert.strictEqual(outcome.verified, true);
      assert.strictEqual(outcome.payment.financial_status, 'SUCCESSFUL');
      assert.strictEqual(outcome.payment.verification_status, 'VERIFIED');
      assert.strictEqual(outcome.payment.redemption_status, 'REDEEMED');
      assert.strictEqual(outcome.redemption.planId, 'pro');

      const periodRes = await pool.query(
        'SELECT EXTRACT(EPOCH FROM (period_end - period_start)) / 86400 AS days FROM subscription_periods WHERE payment_id = $1',
        [outcome.payment.payment_id]
      );
      const days = Number(periodRes.rows[0].days);
      assert.ok(days >= 29.9 && days <= 30.1, `Overpayment must grant exactly 30 days, got ${days}`);

      const cases = await pool.query('SELECT * FROM payment_review_cases WHERE payment_id = $1', [outcome.payment.payment_id]);
      assert.strictEqual(cases.rows.length, 1);
      assert.strictEqual(cases.rows[0].case_type, 'OVERPAID');
      assert.strictEqual(Number(cases.rows[0].expected_amount_minor), 1000000);
      assert.strictEqual(Number(cases.rows[0].actual_amount_minor), 1500000);
    });

    // 10, 11. Duplicate successful transactions on same checkout remain recorded and do not double-grant
    await t.test('10-11. Duplicate successful transactions for same checkout stay recorded and grant once', async () => {
      const acc = await createAccount('dup_tx');
      let refVal = null;
      let txIdToReturn = 600010;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: txIdToReturn,
              domain: 'test',
              status: 'success',
              reference: refVal,
              amount: 1000000,
              currency: 'NGN',
              metadata: { account_id: acc.account_id, plan_id: 'pro', billing_interval: 'monthly' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      const first = await verifyAndRecordPayment({ reference: chk.reference, providerName: 'paystack', callerAccountId: acc.account_id });
      assert.strictEqual(first.verified, true);

      // Second distinct provider transaction ID for the same checkout reference
      txIdToReturn = 600011;
      const second = await verifyAndRecordPayment({ reference: chk.reference, providerTxId: 600011, providerName: 'paystack', callerAccountId: acc.account_id });
      assert.strictEqual(second.duplicatePaymentRecorded, true);
      assert.strictEqual(second.payment.financial_status, 'SUCCESSFUL');
      assert.strictEqual(second.payment.redemption_status, 'REQUIRES_REVIEW');

      const allTx = await pool.query('SELECT * FROM payment_transactions WHERE checkout_session_id = $1', [chk.sessionId]);
      assert.strictEqual(allTx.rows.length, 2, 'Both genuine financial transactions must be recorded');

      const periods = await pool.query('SELECT * FROM subscription_periods WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(periods.rows.length, 1, 'Entitlement must be granted at most once');

      const cases = await pool.query('SELECT * FROM payment_review_cases WHERE payment_id = $1', [second.payment.payment_id]);
      assert.strictEqual(cases.rows[0].case_type, 'DUPLICATE_CHECKOUT_PAYMENT');
    });

    // 12, 13. Repeated delivery & concurrent webhook + verify converge on one transaction
    await t.test('12-13. Repeated and concurrent webhook + verify converge on single tx & period', async () => {
      const acc = await createAccount('race_conv');
      let refVal = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600020,
              domain: 'test',
              status: 'success',
              reference: refVal,
              amount: 1000000,
              currency: 'NGN',
              metadata: { account_id: acc.account_id, plan_id: 'pro', billing_interval: 'monthly' }
            }
          };
        }
      });

      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'paystack'
      });

      await Promise.all([
        verifyAndRecordPayment({ reference: chk.reference, providerName: 'paystack', callerAccountId: acc.account_id, source: 'verify_endpoint' }),
        verifyAndRecordPayment({ reference: chk.reference, providerTxId: 600020, providerName: 'paystack', source: 'webhook_worker' }),
        verifyAndRecordPayment({ reference: chk.reference, providerTxId: 600020, providerName: 'paystack', source: 'webhook_worker' })
      ]);

      const txs = await pool.query("SELECT * FROM payment_transactions WHERE provider = 'paystack' AND provider_tx_id = '600020'");
      assert.strictEqual(txs.rows.length, 1);

      const periods = await pool.query('SELECT * FROM subscription_periods WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(periods.rows.length, 1);

      const invs = await pool.query('SELECT * FROM invoices WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(invs.rows.length, 1);
    });

    // 14. Concurrent redemption cannot create duplicate subscription periods
    await t.test('14. Concurrent redeemPayment calls on same payment_id grant at most once', async () => {
      const acc = await createAccount('redeem_race');
      const payRes = await pool.query(
        `INSERT INTO payment_transactions (
           provider, provider_tx_id, provider_reference, account_id, plan_id, billing_interval,
           expected_amount_minor, paid_amount_minor, currency, financial_status, verification_status, redemption_status
         ) VALUES ('paystack', '600030', 'ref_600030', $1, 'pro', 'monthly', 1000000, 1000000, 'NGN', 'SUCCESSFUL', 'VERIFIED', 'PENDING')
         RETURNING payment_id`,
        [acc.account_id]
      );
      const paymentId = payRes.rows[0].payment_id;

      const runRedeem = async () => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const res = await redeemPayment(c, { paymentId });
          await c.query('COMMIT');
          return res;
        } finally {
          c.release();
        }
      };

      const [r1, r2] = await Promise.all([runRedeem(), runRedeem()]);
      assert.strictEqual(r1.redeemed, true);
      assert.strictEqual(r2.redeemed, true);
      assert.strictEqual(r1.alreadyRedeemed !== r2.alreadyRedeemed, true, 'One must redeem and the other must return alreadyRedeemed');

      const periods = await pool.query('SELECT * FROM subscription_periods WHERE payment_id = $1', [paymentId]);
      assert.strictEqual(periods.rows.length, 1);
    });

    // 15. Checkout price changes do not change an existing checkout's expected amount
    await t.test('15. Admin plan price change after checkout does not invalidate existing checkout snapshot', async () => {
      const acc = await createAccount('price_drift');
      let refVal = null;
      setProvider({
        async createCheckoutSession(_a, _p, _r, _i, extra) {
          refVal = extra.reference;
          return `https://checkout.paystack.com/${extra.reference}`;
        },
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600040,
              domain: 'test',
              status: 'success',
              reference: refVal,
              amount: 500000, // 5,000 NGN starter price at checkout time
              currency: 'NGN',
              metadata: { account_id: acc.account_id, plan_id: 'starter', billing_interval: 'monthly' }
            }
          };
        }
      });

      const idemKey = `idem-drift-${crypto.randomUUID()}`;
      const chk = await createCheckoutSnapshot({
        accountId: acc.account_id,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'https://app.handel.test/return',
        idempotencyKey: idemKey,
        providerName: 'paystack'
      });

      // Admin doubles starter monthly price mid-checkout
      await pool.query("UPDATE subscription_plans SET monthly_price = 10000.00 WHERE plan_id = 'starter'");
      try {
        // Idempotent replay must still return original 5000 NGN snapshot
        const replay = await createCheckoutSnapshot({
          accountId: acc.account_id,
          planId: 'starter',
          billingInterval: 'monthly',
          returnUrl: 'https://app.handel.test/return',
          idempotencyKey: idemKey,
          providerName: 'paystack'
        });
        assert.strictEqual(replay.amount, 5000);

        // Verification compares against 5000 NGN snapshot and succeeds
        const outcome = await verifyAndRecordPayment({ reference: chk.reference, providerName: 'paystack', callerAccountId: acc.account_id });
        assert.strictEqual(outcome.verified, true);
        assert.strictEqual(Number(outcome.payment.expected_amount_minor), 500000);
      } finally {
        await pool.query("UPDATE subscription_plans SET monthly_price = 5000.00 WHERE plan_id = 'starter'");
      }
    });

    // 16 & 17. Recurring renewal association & extension; failed renewal does not grant period
    await t.test('16-17. Recurring renewal extends active sub and failed renewal sets PAST_DUE without granting period', async () => {
      const acc = await createAccount('recurring');
      const subRes = await pool.query(
        `INSERT INTO subscriptions (account_id, provider_subscription_id, plan_id, billing_interval, status, current_period_start, current_period_end)
         VALUES ($1, 'SUB_PROV_999', 'pro', 'monthly', 'ACTIVE', now() - interval '20 days', now() + interval '10 days')
         RETURNING subscription_id, current_period_end`,
        [acc.account_id]
      );
      const subId = subRes.rows[0].subscription_id;
      const originalEnd = new Date(subRes.rows[0].current_period_end);

      // 16. Successful recurring renewal webhook (no checkout_sessions row)
      setProvider({
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600050,
              domain: 'test',
              status: 'success',
              reference: 'rec_ren_50',
              amount: 1000000,
              currency: 'NGN',
              subscription_code: 'SUB_PROV_999',
              metadata: { account_id: acc.account_id }
            }
          };
        }
      });

      const okRenewal = await verifyAndRecordPayment({
        reference: 'rec_ren_50',
        providerTxId: 600050,
        providerName: 'paystack',
        source: 'webhook_worker'
      });
      assert.strictEqual(okRenewal.verified, true);
      assert.strictEqual(okRenewal.payment.subscription_id, subId);

      const updatedSub = await pool.query('SELECT * FROM subscriptions WHERE subscription_id = $1', [subId]);
      const newEnd = new Date(updatedSub.rows[0].current_period_end);
      const addedDays = (newEnd.getTime() - originalEnd.getTime()) / 86400000;
      assert.ok(addedDays >= 29.9 && addedDays <= 30.1, `Renewal must extend from original end by 30d, got ${addedDays}d`);

      // 17. Failed recurring renewal does not grant a new period
      setProvider({
        async verifyTransaction() {
          return {
            status: true,
            data: {
              id: 600051,
              domain: 'test',
              status: 'failed',
              reference: 'rec_ren_51',
              amount: 1000000,
              currency: 'NGN',
              subscription_code: 'SUB_PROV_999',
              metadata: { account_id: acc.account_id }
            }
          };
        }
      });

      const failedRenewal = await verifyAndRecordPayment({
        reference: 'rec_ren_51',
        providerTxId: 600051,
        providerName: 'paystack',
        source: 'webhook_worker'
      });
      assert.strictEqual(failedRenewal.verified, false);
      assert.strictEqual(failedRenewal.payment.financial_status, 'FAILED');
      assert.strictEqual(failedRenewal.payment.redemption_status, 'NOT_ELIGIBLE');

      const subAfterFail = await pool.query('SELECT status FROM subscriptions WHERE subscription_id = $1', [subId]);
      assert.strictEqual(subAfterFail.rows[0].status, 'PAST_DUE');

      const periods = await pool.query('SELECT * FROM subscription_periods WHERE subscription_id = $1', [subId]);
      assert.strictEqual(periods.rows.length, 1, 'Failed renewal must not create a second period');
    });

    // 18 & 19. Consistency on simulated failure & outbox events not published before COMMIT
    await t.test('18-19. Simulated redemption rollback leaves state consistent and publishes zero outbox events', async () => {
      const acc = await createAccount('tx_rollback');
      const payRes = await pool.query(
        `INSERT INTO payment_transactions (
           provider, provider_tx_id, provider_reference, account_id, plan_id, billing_interval,
           expected_amount_minor, paid_amount_minor, currency, financial_status, verification_status, redemption_status
         ) VALUES ('paystack', '600060', 'ref_600060', $1, 'pro', 'monthly', 1000000, 1000000, 'NGN', 'SUCCESSFUL', 'VERIFIED', 'PENDING')
         RETURNING payment_id`,
        [acc.account_id]
      );
      const paymentId = payRes.rows[0].payment_id;

      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await redeemPayment(c, { paymentId });
        // Simulate failure right before COMMIT
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }

      const outboxBefore = await pool.query(
        `SELECT * FROM outbox_events WHERE idempotency_key = $1`,
        [`entitlement-granted-${paymentId}`]
      );
      assert.strictEqual(outboxBefore.rows.length, 0, 'Outbox event must not exist if transaction rolled back');

      const payAfterRollback = await pool.query('SELECT redemption_status FROM payment_transactions WHERE payment_id = $1', [paymentId]);
      assert.strictEqual(payAfterRollback.rows[0].redemption_status, 'PENDING');

      const subsAfterRollback = await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [acc.account_id]);
      assert.strictEqual(subsAfterRollback.rows.length, 0);

      // Now commit cleanly and verify outbox event is persisted and processable
      const c2 = await pool.connect();
      try {
        await c2.query('BEGIN');
        await redeemPayment(c2, { paymentId });
        await c2.query('COMMIT');
      } finally {
        c2.release();
      }

      const outboxAfter = await pool.query(
        `SELECT * FROM outbox_events WHERE idempotency_key = $1`,
        [`entitlement-granted-${paymentId}`]
      );
      assert.strictEqual(outboxAfter.rows.length, 1);
      const processed = await processOutboxEvent(outboxAfter.rows[0]);
      assert.strictEqual(processed, true);
    });
  } finally {
    if (poolMod) {
      await poolMod.closePool().catch(() => {});
    }
    if (dbCreated) {
      await adminClient.query(`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = $1 AND pid <> pg_backend_pid()
      `, [tempDbName]).catch(() => {});
      await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`).catch(() => {});
    }
    await adminClient.end().catch(() => {});
  }
});
