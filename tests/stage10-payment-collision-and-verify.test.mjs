import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const dotenv = require('dotenv');
const pg = require('pg');
const express = require('express');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

test('Stage 10: Abandoned checkout error semantics & cross-account transaction collision integrity', async (t) => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, 'DATABASE_URL must be configured');

  const tempDbName = `handel_stage10_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const adminUrlObj = new URL(baseUrl);
  adminUrlObj.pathname = '/postgres';
  const adminClient = new pg.Client({ connectionString: adminUrlObj.toString() });
  await adminClient.connect();

  let dbCreated = false;
  let poolMod = null;
  let httpServer = null;
  const origEnv = { ...process.env };
  const origFetch = globalThis.fetch;

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = testUrl.toString();
    process.env.PAYMENT_PROVIDER = 'flutterwave';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'false';
    process.env.FLW_SECRET_KEY = 'FLWSECK_TEST-a1b2c3d4e5f6a1b2c3d4e5f6-X';
    process.env.FLW_PUBLIC_KEY = 'FLWPUBK_TEST-a1b2c3d4e5f6a1b2c3d4e5f6-X';
    process.env.FLW_ENCRYPTION_KEY = 'stage10_enc_key';
    process.env.FLW_WEBHOOK_SECRET_HASH = 'stage10_webhook_secret';
    process.env.KMS_PROVIDER = 'local';
    process.env.KMS_LOCAL_SECRET = `s10_kms_${crypto.randomBytes(24).toString('hex')}`;
    process.env.OTP_HMAC_SECRET = `s10_otp_${crypto.randomBytes(24).toString('hex')}`;

    const setupClient = new pg.Client({ connectionString: testUrl.toString() });
    await setupClient.connect();
    try {
      const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
      for (const f of files) {
        const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
        await setupClient.query('BEGIN');
        await setupClient.query(sql);
        await setupClient.query('COMMIT');
      }
    } finally {
      await setupClient.end();
    }

    const { loadConfig, resetConfigCache } = await import('../src/config/index.mjs');
    resetConfigCache();
    loadConfig();

    poolMod = await import('../src/persistence/connection.mjs');
    const pool = poolMod.getPool();

    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();

    const { FlutterwaveAdapter } = await import('../src/adapters/payment/flutterwave-adapter.mjs');
    const { setProvider } = await import('../src/domain/payment/provider.mjs');
    const { createCheckoutSnapshot } = await import('../src/domain/payment/service.mjs');
    const { verifyAndRecordPayment } = await import('../src/domain/payment/verification-service.mjs');
    const {
      upsertPaymentTransaction,
      PaymentTransactionCollisionError
    } = await import('../src/domain/payment/transaction-repository.mjs');
    const { redeemPayment } = await import('../src/domain/payment/redemption-service.mjs');
    const { handleWebhook } = await import('../src/domain/payment/webhook-handler.mjs');
    const { claimNextEvent, processOutboxEvent, completeEvent } = await import('../src/outbox/worker.mjs');
    const { authenticate } = await import('../src/app/authenticate.mjs');
    const { hashPassword } = await import('../src/crypto/hashing.mjs');
    const billingRouter = (await import('../src/api/routes/billing.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    let nextFlwFetchResponse = async () => new Response(JSON.stringify({ status: 'success', data: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });

    globalThis.fetch = async (url, init) => {
      if (String(url).includes('api.flutterwave.com') || String(url).includes('/transactions/')) {
        return nextFlwFetchResponse(String(url), init);
      }
      return origFetch(url, init);
    };

    const flwAdapter = new FlutterwaveAdapter();
    setProvider({
      name: 'flutterwave',
      _isTestMockAllowed: () => false,
      async createCheckoutSession(_acc, _plan, _ret, _int, extra) {
        return `https://checkout.sandbox.test/${encodeURIComponent(extra.reference)}`;
      },
      verifyTransaction: (idOrRef) => flwAdapter.verifyTransaction(idOrRef),
      verifyWebhookSignature: (raw, sig) => flwAdapter.verifyWebhookSignature(raw, sig)
    });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/billing', billingRouter);
    app.use(errorHandler);
    httpServer = await new Promise((resolve) => {
      const s = http.createServer(app);
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    // @ts-ignore
    const port = httpServer.address().port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    async function createAuthedUser(label) {
      const email = `${label}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}@handel.test`;
      const pw = 'StrongPassword!99';
      const pwHash = await hashPassword(pw);
      const accRes = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, email_verified_at, status)
         VALUES ($1, $2, now(), 'ACTIVE')
         RETURNING account_id, email`,
        [email, pwHash]
      );
      const accountId = accRes.rows[0].account_id;
      await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`, [accountId, `User ${label}`]);
      const sessRes = await pool.query(
        `INSERT INTO sessions (account_id, session_type, status, renew_after, expires_at)
         VALUES ($1, 'WEB', 'AUTHENTICATED', now() + interval '1 hour', now() + interval '1 day')
         RETURNING session_id`,
        [accountId]
      );
      return { accountId, email, token: sessRes.rows[0].session_id };
    }

    await t.test('Part A: Flutterwave adapter marks HTTP 400/404 tx-not-found as providerNotFound, keeps 5xx/WAF as outage', async () => {
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({ status: 'error', message: 'No transaction was found for this id', data: null }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      );
      await assert.rejects(
        () => flwAdapter.verifyTransaction('hdl_abandoned_ref_1'),
        (err) => err.httpStatus === 400 && err.providerNotFound === true
      );

      nextFlwFetchResponse = async () => new Response(
        '<html><title>503 Service Unavailable</title></html>',
        { status: 503, headers: { 'content-type': 'text/html' } }
      );
      await assert.rejects(
        () => flwAdapter.verifyTransaction('hdl_outage_ref_1'),
        (err) => err.httpStatus === 503 && err.providerNotFound === false
      );
    });

    await t.test('Part A: Closed/abandoned checkout returns CHECKOUT_NOT_COMPLETED (409) instead of 502 outage and stays retryable until paid or expired', async () => {
      const user = await createAuthedUser('abandoned_flow');
      const chk = await createCheckoutSnapshot({
        accountId: user.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });

      // 1. User closes popup before paying -> Flutterwave returns HTTP 400 No transaction was found
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({ status: 'error', message: 'No transaction was found for this id', data: null }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      );
      const abandonRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: chk.reference })
      });
      assert.strictEqual(abandonRes.status, 409);
      const abandonJson = await abandonRes.json();
      assert.strictEqual(abandonJson.verified, false);
      assert.strictEqual(abandonJson.code, 'CHECKOUT_NOT_COMPLETED');
      assert.strictEqual(abandonJson.checkoutNotCompleted, true);
      assert.notStrictEqual(abandonJson.code, 'PROVIDER_VERIFICATION_FAILED');

      // Checkout remains REQUIRES_ACTION (popup close alone is NOT treated as permanent payment failure)
      const sessRow = (await pool.query('SELECT status FROM checkout_sessions WHERE session_id = $1', [chk.sessionId])).rows[0];
      assert.strictEqual(sessRow.status, 'REQUIRES_ACTION');

      // 2. Genuine 503 provider outage still produces 502 PROVIDER_VERIFICATION_FAILED
      nextFlwFetchResponse = async () => new Response('Service Unavailable', { status: 503 });
      const outageRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: chk.reference })
      });
      assert.strictEqual(outageRes.status, 502);
      const outageJson = await outageRes.json();
      assert.strictEqual(outageJson.code, 'PROVIDER_VERIFICATION_FAILED');
      assert.strictEqual(outageJson.retryable, true);

      // 3. Payment later settles at provider -> same checkout still verifies cleanly
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: 910001,
            tx_ref: chk.reference,
            flw_ref: 'FLW-STAGE10-910001',
            status: 'successful',
            amount: 10000,
            currency: 'NGN'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
      const settledRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: chk.reference })
      });
      assert.strictEqual(settledRes.status, 200);
      const settledJson = await settledRes.json();
      assert.strictEqual(settledJson.verified, true);
      assert.strictEqual(settledJson.license?.planId, 'starter');

      // Idempotent duplicate verify does not grant another period or invoice
      const dupVerifyRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: chk.reference })
      });
      assert.strictEqual(dupVerifyRes.status, 200);
      const periods = await pool.query('SELECT * FROM subscription_periods WHERE account_id = $1', [user.accountId]);
      assert.strictEqual(periods.rows.length, 1);
      const invoices = await pool.query('SELECT * FROM invoices WHERE account_id = $1', [user.accountId]);
      assert.strictEqual(invoices.rows.length, 1);
    });

    await t.test('Part B: Cross-account & cross-checkout provider_tx_id collisions are rejected without corrupting original transaction or granting entitlement', async () => {
      const accountA = await createAuthedUser('victim_a');
      const accountB = await createAuthedUser('attacker_b');

      const chkA1 = await createCheckoutSnapshot({
        accountId: accountA.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });

      const sharedProviderTxId = '920001';
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: Number(sharedProviderTxId),
            tx_ref: chkA1.reference,
            flw_ref: 'FLW-COLL-920001',
            status: 'successful',
            amount: 10000,
            currency: 'NGN',
            customer: { email: accountA.email }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );

      const settleARes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accountA.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: chkA1.reference })
      });
      assert.strictEqual(settleARes.status, 200);

      const origTxBefore = (await pool.query(
        `SELECT * FROM payment_transactions WHERE provider = 'flutterwave' AND provider_tx_id = $1`,
        [sharedProviderTxId]
      )).rows[0];
      assert.strictEqual(origTxBefore.account_id, accountA.accountId);
      assert.strictEqual(origTxBefore.checkout_session_id, chkA1.sessionId);
      assert.strictEqual(origTxBefore.redemption_status, 'REDEEMED');

      // 1. Account B initiates its own checkout chkB and provider/colliding response returns Account A's provider_tx_id
      const chkB = await createCheckoutSnapshot({
        accountId: accountB.accountId,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });

      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: Number(sharedProviderTxId),
            tx_ref: chkB.reference,
            flw_ref: 'FLW-COLL-ATTACK-B',
            status: 'successful',
            amount: 25000,
            currency: 'NGN',
            meta: { account_id: accountB.accountId }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );

      const collisionRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accountB.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: chkB.reference })
      });
      assert.strictEqual(collisionRes.status, 409);
      const collisionJson = await collisionRes.json();
      assert.strictEqual(collisionJson.verified, false);
      assert.strictEqual(collisionJson.code, 'PROVIDER_TX_COLLISION');
      assert.strictEqual(collisionJson.requiresReview, true);

      // Account B got zero entitlement
      const subB = await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [accountB.accountId]);
      const licB = await pool.query('SELECT * FROM licenses WHERE account_id = $1', [accountB.accountId]);
      const invB = await pool.query('SELECT * FROM invoices WHERE account_id = $1', [accountB.accountId]);
      assert.strictEqual(subB.rows.length, 0);
      assert.strictEqual(licB.rows.length, 0);
      assert.strictEqual(invB.rows.length, 0);

      // Account A's transaction row was NOT mutated or overwritten in any field
      const origTxAfter = (await pool.query(
        `SELECT * FROM payment_transactions WHERE payment_id = $1`,
        [origTxBefore.payment_id]
      )).rows[0];
      assert.strictEqual(origTxAfter.account_id, accountA.accountId);
      assert.strictEqual(origTxAfter.checkout_session_id, chkA1.sessionId);
      assert.strictEqual(origTxAfter.provider_reference, chkA1.reference);
      assert.deepStrictEqual(origTxAfter.provider_payload, origTxBefore.provider_payload);
      assert.deepStrictEqual(origTxAfter.verification_metadata, origTxBefore.verification_metadata);

      // Durable review case & security event were recorded
      const reviewCases = await pool.query(
        `SELECT * FROM payment_review_cases WHERE case_type = 'PROVIDER_TX_COLLISION' AND account_id = $1`,
        [accountB.accountId]
      );
      assert.strictEqual(reviewCases.rows.length, 1);
      assert.strictEqual(reviewCases.rows[0].details.existingAccountId, accountA.accountId);

      const secEvents = await pool.query(
        `SELECT * FROM security_events WHERE event_type = 'PROVIDER_TX_COLLISION' AND account_id = $1`,
        [accountB.accountId]
      );
      assert.strictEqual(secEvents.rows.length, 1);

      // 2. Direct upsertPaymentTransaction collision across accounts throws and does not mutate existing row
      await assert.rejects(
        () => upsertPaymentTransaction(pool, {
          provider: 'flutterwave',
          providerTxId: sharedProviderTxId,
          providerReference: chkB.reference,
          checkoutSessionId: chkB.sessionId,
          accountId: accountB.accountId,
          planId: 'pro',
          billingInterval: 'monthly',
          expectedAmountMinor: 2500000,
          paidAmountMinor: 2500000,
          currency: 'NGN',
          financialStatus: 'SUCCESSFUL',
          verificationStatus: 'VERIFIED',
          redemptionStatus: 'PENDING',
          providerPayload: { hijacked: true }
        }),
        (err) => err instanceof PaymentTransactionCollisionError && err.code === 'PROVIDER_TX_COLLISION'
      );

      // 3. Same-account different-checkout collision (reusing one tx across two checkouts) also rejected
      const chkA2 = await createCheckoutSnapshot({
        accountId: accountA.accountId,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });
      await assert.rejects(
        () => upsertPaymentTransaction(pool, {
          provider: 'flutterwave',
          providerTxId: sharedProviderTxId,
          providerReference: chkA2.reference,
          checkoutSessionId: chkA2.sessionId,
          accountId: accountA.accountId,
          planId: 'pro',
          billingInterval: 'monthly',
          expectedAmountMinor: 2500000,
          paidAmountMinor: 2500000,
          currency: 'NGN',
          financialStatus: 'SUCCESSFUL',
          verificationStatus: 'VERIFIED',
          redemptionStatus: 'PENDING',
          providerPayload: { replay: true }
        }),
        (err) => err instanceof PaymentTransactionCollisionError && err.code === 'PROVIDER_TX_COLLISION'
      );

      // 4. Direct redeemPayment with wrong expectedAccountId must NEVER return alreadyRedeemed: true
      const txClient = await pool.connect();
      try {
        await txClient.query('BEGIN');
        await assert.rejects(
          () => redeemPayment(txClient, {
            paymentId: origTxBefore.payment_id,
            expectedAccountId: accountB.accountId
          }),
          (err) => err.code === 'PROVIDER_TX_COLLISION'
        );
        await txClient.query('ROLLBACK');
      } finally {
        txClient.release();
      }

      // 5. DB trigger blocks direct SQL ownership mutation even outside app repository
      await assert.rejects(
        () => pool.query(
          `UPDATE payment_transactions SET account_id = $1 WHERE payment_id = $2`,
          [accountB.accountId, origTxBefore.payment_id]
        ),
        (err) => /immutable once assigned/i.test(err.message)
      );
    });

    await t.test('Part B: Concurrent upsertPaymentTransaction calls reject cross-account loser and persist only winner', async () => {
      const user1 = await createAuthedUser('conc_1');
      const user2 = await createAuthedUser('conc_2');
      const c1 = await createCheckoutSnapshot({
        accountId: user1.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });
      const c2 = await createCheckoutSnapshot({
        accountId: user2.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });

      const raceTxId = '930001';
      const [r1, r2] = await Promise.allSettled([
        upsertPaymentTransaction(pool, {
          provider: 'flutterwave',
          providerTxId: raceTxId,
          providerReference: c1.reference,
          checkoutSessionId: c1.sessionId,
          accountId: user1.accountId,
          planId: 'starter',
          billingInterval: 'monthly',
          expectedAmountMinor: 1000000,
          paidAmountMinor: 1000000,
          currency: 'NGN',
          financialStatus: 'SUCCESSFUL',
          verificationStatus: 'VERIFIED',
          redemptionStatus: 'PENDING'
        }),
        upsertPaymentTransaction(pool, {
          provider: 'flutterwave',
          providerTxId: raceTxId,
          providerReference: c2.reference,
          checkoutSessionId: c2.sessionId,
          accountId: user2.accountId,
          planId: 'starter',
          billingInterval: 'monthly',
          expectedAmountMinor: 1000000,
          paidAmountMinor: 1000000,
          currency: 'NGN',
          financialStatus: 'SUCCESSFUL',
          verificationStatus: 'VERIFIED',
          redemptionStatus: 'PENDING'
        })
      ]);

      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      assert.strictEqual(fulfilled.length, 1);
      assert.strictEqual(rejected.length, 1);
      assert.strictEqual(rejected[0].reason.code, 'PROVIDER_TX_COLLISION');
    });

    await t.test('Part B: Webhook outbox collision marks payment_event FAILED_PERMANENT; valid overpayment & underpayment policies stay intact', async () => {
      const owner = await createAuthedUser('ovp_owner');
      const underUser = await createAuthedUser('und_owner');

      const ovpChk = await createCheckoutSnapshot({
        accountId: owner.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });

      // Valid overpayment -> grants tier AND opens OVERPAID review case
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: 940001,
            tx_ref: ovpChk.reference,
            flw_ref: 'FLW-OVP-940001',
            status: 'successful',
            amount: 15000,
            currency: 'NGN'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
      const ovpOut = await verifyAndRecordPayment({
        reference: ovpChk.reference,
        callerAccountId: owner.accountId,
        providerName: 'flutterwave',
        source: 'verify_endpoint',
        requireCheckoutSession: true
      });
      assert.strictEqual(ovpOut.verified, true);
      assert.strictEqual(ovpOut.requiresReview, true);
      const ovpCase = await pool.query(`SELECT case_type FROM payment_review_cases WHERE payment_id = $1`, [ovpOut.payment.payment_id]);
      assert.strictEqual(ovpCase.rows[0].case_type, 'OVERPAID');

      async function drainOutbox() {
        let ev;
        while ((ev = await claimNextEvent())) {
          await completeEvent(ev.event_id, await processOutboxEvent(ev));
        }
      }

      // Duplicate webhook for SAME account/checkout remains idempotent and PROCESSED
      await handleWebhook(
        'flutterwave',
        'evt_dup_940001',
        'charge.completed',
        owner.accountId,
        'flw:evt_dup_940001',
        { event: 'charge.completed', _provider: 'flutterwave', data: { id: 940001, tx_ref: ovpChk.reference, status: 'successful' } },
        { checkoutReference: ovpChk.reference, providerTxId: '940001' }
      );
      await drainOutbox();
      const dupEv = (await pool.query(`SELECT status FROM payment_events WHERE provider_event_id = 'evt_dup_940001'`)).rows[0];
      assert.strictEqual(dupEv.status, 'PROCESSED');

      // Colliding webhook on underUser's checkout pointing to owner's 940001 marks FAILED_PERMANENT, zero entitlement for underUser
      const otherChk = await createCheckoutSnapshot({
        accountId: underUser.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave'
      });
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: 940001,
            tx_ref: otherChk.reference,
            flw_ref: 'FLW-COLL-WH',
            status: 'successful',
            amount: 10000,
            currency: 'NGN'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
      await handleWebhook(
        'flutterwave',
        'evt_coll_940001',
        'charge.completed',
        underUser.accountId,
        'flw:evt_coll_940001',
        { event: 'charge.completed', _provider: 'flutterwave', data: { id: 940001, tx_ref: otherChk.reference, status: 'successful' } },
        { checkoutReference: otherChk.reference, providerTxId: '940001' }
      );
      await drainOutbox();
      const collEv = (await pool.query(`SELECT status, error_message FROM payment_events WHERE provider_event_id = 'evt_coll_940001'`)).rows[0];
      assert.strictEqual(collEv.status, 'FAILED_PERMANENT');

      // Underpayment on underUser -> withholds entitlement and opens UNDERPAID review case
      const underMajorAmount = Math.max(1, Math.floor((otherChk.amountMinor / 100) / 2));
      nextFlwFetchResponse = async () => new Response(
        JSON.stringify({
          status: 'success',
          data: {
            id: 940002,
            tx_ref: otherChk.reference,
            flw_ref: 'FLW-UND-940002',
            status: 'successful',
            amount: underMajorAmount,
            currency: 'NGN'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
      const undRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${underUser.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: otherChk.reference })
      });
      assert.strictEqual(undRes.status, 402);
      const underSubs = await pool.query('SELECT * FROM subscriptions WHERE account_id = $1', [underUser.accountId]);
      assert.strictEqual(underSubs.rows.length, 0);
    });
  } finally {
    globalThis.fetch = origFetch;
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    if (poolMod?.closePool) {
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
    Object.keys(process.env).forEach((k) => {
      if (!(k in origEnv)) delete process.env[k];
    });
    Object.assign(process.env, origEnv);
  }
});
