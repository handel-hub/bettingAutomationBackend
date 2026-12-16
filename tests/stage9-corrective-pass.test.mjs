// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

test('Stage 9 Corrective Pass: Flutterwave Identity, FLW_BASE_URL, Catalog & Password Contract', async (t) => {
  const { baseUrl, adminUrl, configuredDbName } = getIsolatedAdminConnection();
  const tempDbName = `handel_stage9_corr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  if (tempDbName === configuredDbName) {
    throw new Error('ABORT: Test DB name collided with configured DB.');
  }

  // Start real local mock Flutterwave v3 HTTP server (verifies FLW_BASE_URL end-to-end without monkeypatching fetch)
  const flwRecords = new Map();
  let flwHits = 0;
  let flwBaseUrl = '';
  const flwServer = http.createServer((req, res) => {
    flwHits += 1;
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/v3/payments') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const txRef = String(body.tx_ref || `flw_${Date.now()}`);
        flwRecords.set(txRef, {
          id: 77000 + flwRecords.size,
          tx_ref: txRef,
          flw_ref: `FLW-MOCK-${77000 + flwRecords.size}`,
          amount: Number(body.amount),
          currency: body.currency || 'NGN',
          meta: body.meta || {},
          customer: body.customer || {},
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'success',
            message: 'Hosted Link',
            data: { link: `${flwBaseUrl}/hosted/${encodeURIComponent(txRef)}` },
          })
        );
      });
      return;
    }
    if (req.method === 'GET' && (u.pathname === '/v3/transactions/verify_by_reference' || /^\/v3\/transactions\/[^/]+\/verify$/.test(u.pathname))) {
      const ref = u.searchParams.get('tx_ref') || '';
      let rec = ref ? flwRecords.get(ref) : null;
      if (!rec) {
        const idStr = decodeURIComponent(u.pathname.split('/')[3] || '');
        for (const candidate of flwRecords.values()) {
          if (String(candidate.id) === idStr) {
            rec = candidate;
            break;
          }
        }
      }
      if (!rec) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', message: 'Not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'success',
          data: {
            id: rec.id,
            tx_ref: rec.tx_ref,
            flw_ref: rec.flw_ref,
            amount: rec.amount,
            charged_amount: rec.amount,
            currency: rec.currency,
            status: 'successful',
            payment_type: 'card',
            payment_plan: '99812', // Shared payment plan ID must NEVER become unique subscription ID
            card: { type: 'VERVE', last_4digits: '4242', exp_month: '08', exp_year: '2029' },
            created_at: new Date().toISOString(),
            meta: rec.meta,
            customer: rec.customer,
          },
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'error', message: 'Unhandled path' }));
  });
  await new Promise((resolve) => flwServer.listen(0, '127.0.0.1', resolve));
  const flwAddr = flwServer.address();
  flwBaseUrl = `http://127.0.0.1:${flwAddr.port}/v3`;

  const adminClient = new pg.Client({ connectionString: adminUrl });
  await adminClient.connect();

  let dbCreated = false;
  let poolMod = null;
  let httpServer = null;
  const origEnv = { ...process.env };

  try {
    await adminClient.query(`CREATE DATABASE "${tempDbName}"`);
    dbCreated = true;

    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${tempDbName}`;

    process.env.NODE_ENV = 'development';
    process.env.DATABASE_URL = testUrl.toString();
    process.env.PAYMENT_PROVIDER = 'flutterwave';
    process.env.FLW_SECRET_KEY = 'FLWSECK_TEST_stage9_corrective_key';
    process.env.FLW_PUBLIC_KEY = 'FLWPUBK_TEST_stage9_corrective_key';
    process.env.FLW_ENCRYPTION_KEY = 'stage9_enc_key_value';
    process.env.FLW_WEBHOOK_SECRET_HASH = 'stage9_wh_secret_value';
    process.env.FLW_BASE_URL = flwBaseUrl;
    process.env.ALLOW_TEST_PAYMENT_STUB = 'false';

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
    const { configSchema } = await import('../src/config/schema.mjs');
    resetConfigCache();
    const loadedConfig = loadConfig();
    assert.strictEqual(loadedConfig.FLW_BASE_URL, flwBaseUrl, 'loadConfig must retain FLW_BASE_URL');

    const { initializePaymentAdapter } = await import('../src/adapters/payment/adapter.mjs');
    const flwAdapter = initializePaymentAdapter(loadedConfig.PAYMENT_PROVIDER, loadedConfig);
    assert.strictEqual(flwAdapter.baseUrl, flwBaseUrl, 'initializePaymentAdapter must wire FLW_BASE_URL into FlutterwaveAdapter');

    // Invalid FLW_BASE_URL must fail configSchema
    assert.strictEqual(
      configSchema.safeParse({
        NODE_ENV: 'development',
        DATABASE_URL: testUrl.toString(),
        PAYMENT_PROVIDER: 'flutterwave',
        FLW_SECRET_KEY: 'FLWSECK_TEST_stage9_corrective_key',
        FLW_WEBHOOK_SECRET_HASH: 'stage9_wh_secret_value',
        FLW_BASE_URL: 'invalid-url',
      }).success,
      false
    );

    poolMod = await import('../src/persistence/connection.mjs');
    const pool = poolMod.getPool();
    const { hashPassword, verifyPassword } = await import('../src/crypto/hashing.mjs');
    const { getKmsAdapter } = await import('../src/crypto/kms-adapter.mjs');
    await getKmsAdapter().initialize();

    const { createCheckoutSnapshot } = await import('../src/domain/payment/service.mjs');
    const {
      verifyAndRecordPayment,
      extractRecurringSubscriptionId,
      normalizeProviderTransaction,
    } = await import('../src/domain/payment/verification-service.mjs');
    const { cancelSubscription, resumeSubscription, getBillingSnapshot } = await import('../src/domain/billing/service.mjs');
    const { processOutboxEvent, claimNextEvent, completeEvent } = await import('../src/outbox/worker.mjs');

    const billingRouter = (await import('../src/api/routes/billing.mjs')).default;
    const appsRouter = (await import('../src/api/routes/apps.mjs')).default;
    const meRouter = (await import('../src/api/routes/me.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/billing', billingRouter);
    app.use('/api/v1/apps', appsRouter);
    app.use('/api/v1/me', meRouter);
    app.use(errorHandler);
    httpServer = app.listen(0);
    await new Promise((resolve) => httpServer.once('listening', resolve));
    const port = /** @type {import('net').AddressInfo} */ (httpServer.address()).port;
    const apiBase = `http://127.0.0.1:${port}/api/v1`;

    async function createUser(suffix) {
      const pw = 'CorrectivePass123!';
      const pwHash = await hashPassword(pw);
      const email = `corr_${suffix}_${Date.now()}@handel.test`;
      const acc = (
        await pool.query(
          `INSERT INTO accounts (email, credentials_hash, status, email_verified_at)
           VALUES ($1, $2, 'ACTIVE', now()) RETURNING account_id, email`,
          [email, pwHash]
        )
      ).rows[0];
      await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`, [acc.account_id, `User ${suffix}`]);
      const sess = (
        await pool.query(
          `INSERT INTO sessions (account_id, machine_id, session_type, status, renew_after, expires_at)
           VALUES ($1, NULL, 'WEB', 'AUTHENTICATED', now() + interval '12 hours', now() + interval '1 day') RETURNING session_id`,
          [acc.account_id]
        )
      ).rows[0];
      return { accountId: acc.account_id, email, password: pw, token: sess.session_id };
    }

    await t.test('1. Normalization keeps flw_ref & plan codes out of providerSubId while keeping real recurring IDs', () => {
      assert.strictEqual(extractRecurringSubscriptionId({ flw_ref: 'FLW-123', tx_ref: 'hdl_123', payment_plan: '99' }), null);
      assert.strictEqual(extractRecurringSubscriptionId({ flw_ref: 'FLW-123', plan: { plan_code: 'PLN_pro' } }), null);
      assert.strictEqual(extractRecurringSubscriptionId({ subscription_code: 'SUB_PSTK_99', flw_ref: 'ignored' }), 'SUB_PSTK_99');
      assert.strictEqual(extractRecurringSubscriptionId({ subscription_id: 'flw_sub_77' }), 'flw_sub_77');
      assert.strictEqual(extractRecurringSubscriptionId({ subscription_code: 'FLW-123', flw_ref: 'FLW-123' }), null);

      const dto = normalizeProviderTransaction(
        'flutterwave',
        { id: 901, tx_ref: 'hdl_abc', flw_ref: 'FLW-MOCK-901', status: 'successful', amount: 10000, currency: 'NGN', payment_plan: '445' },
        'hdl_abc'
      );
      assert.strictEqual(dto.providerSubId, null);
      assert.strictEqual(dto.flwRef, 'FLW-MOCK-901');
      assert.strictEqual(dto.providerReference, 'hdl_abc');
    });

    await t.test('2. Flutterwave one-time checkout -> verify -> NULL provider_subscription_id -> local cancel & resume + idempotency', async () => {
      const user1 = await createUser('flw1');
      const user2 = await createUser('flw2');
      const hitsBefore = flwHits;

      // Checkout via real FlutterwaveAdapter targeting configured FLW_BASE_URL
      const co1 = await createCheckoutSnapshot({
        accountId: user1.accountId,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `k-${crypto.randomUUID()}`,
        providerName: 'flutterwave',
      });
      assert.ok(flwHits > hitsBefore, 'Expected real HTTP request to mock FLW_BASE_URL');

      const ver1 = await verifyAndRecordPayment({
        reference: co1.reference,
        callerAccountId: user1.accountId,
        providerName: 'flutterwave',
      });
      assert.strictEqual(ver1.verified, true);
      assert.strictEqual(ver1.payment.provider_reference, co1.reference);
      assert.strictEqual(ver1.payment.verification_metadata.flwRef, flwRecords.get(co1.reference).flw_ref);

      const subRow = (
        await pool.query(`SELECT provider_subscription_id, status, cancel_at_period_end, current_period_end FROM subscriptions WHERE account_id = $1`, [user1.accountId])
      ).rows[0];
      assert.strictEqual(subRow.status, 'ACTIVE');
      assert.strictEqual(subRow.provider_subscription_id, null, 'One-time FLW checkout must NEVER store flw_ref/payment_plan as provider_subscription_id');

      // Second user purchasing same plan with shared payment_plan must also succeed cleanly without unique constraint collision
      const co2 = await createCheckoutSnapshot({
        accountId: user2.accountId,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `k-${crypto.randomUUID()}`,
        providerName: 'flutterwave',
      });
      const ver2 = await verifyAndRecordPayment({
        reference: co2.reference,
        callerAccountId: user2.accountId,
        providerName: 'flutterwave',
      });
      assert.strictEqual(ver2.verified, true);

      // Cancel & Resume over HTTP routes must succeed (never 501) and preserve period_end
      const cancelHttp = await fetch(`${apiBase}/billing/subscription/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.strictEqual(cancelHttp.status, 200);
      const cancelJson = await cancelHttp.json();
      assert.strictEqual(cancelJson.status, 'Cancelled');
      assert.strictEqual(cancelJson.billingModel, 'local_prepaid');
      assert.strictEqual(cancelJson.providerCancelled, false);

      const snapCancelled = await getBillingSnapshot(user1.accountId);
      assert.strictEqual(snapCancelled.status, 'Cancelled');
      assert.ok(snapCancelled.availableActions.includes('RESUME_SUBSCRIPTION'));

      const resumeHttp = await fetch(`${apiBase}/billing/subscription/resume`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user1.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.strictEqual(resumeHttp.status, 200);
      const resumeJson = await resumeHttp.json();
      assert.strictEqual(resumeJson.status, 'Active');
      assert.strictEqual(resumeJson.billingModel, 'local_prepaid');
      assert.strictEqual(resumeJson.providerResumed, false);

      // Re-verifying the same checkout must remain idempotent with 1 subscription_period
      const verReplay = await verifyAndRecordPayment({
        reference: co1.reference,
        callerAccountId: user1.accountId,
        providerName: 'flutterwave',
      });
      assert.strictEqual(verReplay.verified, true);
      const periodCount = Number(
        (await pool.query(`SELECT COUNT(*)::int AS cnt FROM subscription_periods WHERE account_id = $1`, [user1.accountId])).rows[0].cnt
      );
      assert.strictEqual(periodCount, 1);
    });

    await t.test('3. Genuine recurring FLW/Paystack & Outbox worker fallback semantics remain safe', async () => {
      const userRec = await createUser('rec');
      const recCo = await createCheckoutSnapshot({
        accountId: userRec.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `k-${crypto.randomUUID()}`,
        providerName: 'paystack',
      });

      const recurringMockProvider = {
        verifyTransaction: async () => ({
          status: true,
          data: {
            id: 551001,
            reference: recCo.reference,
            status: 'success',
            amount: 500000,
            currency: 'NGN',
            subscription_code: 'SUB_GENUINE_1',
          },
        }),
      };
      const verRec = await verifyAndRecordPayment({
        reference: recCo.reference,
        callerAccountId: userRec.accountId,
        providerName: 'paystack',
        providerInstance: recurringMockProvider,
      });
      assert.strictEqual(verRec.verified, true);

      const recSub = (
        await pool.query(`SELECT provider_subscription_id FROM subscriptions WHERE account_id = $1`, [userRec.accountId])
      ).rows[0];
      assert.strictEqual(recSub.provider_subscription_id, 'SUB_GENUINE_1');

      // Genuine recurring subscription requires provider confirmation on cancel & resume
      await assert.rejects(() => cancelSubscription(userRec.accountId), (e) => e.status === 501 && e.code === 'PROVIDER_CANCELLATION_UNSUPPORTED');
      const cancelledRec = await cancelSubscription(userRec.accountId, {
        provider: { cancelSubscription: async (id) => ({ id, status: 'cancelled' }) },
      });
      assert.strictEqual(cancelledRec.providerCancelled, true);
      assert.strictEqual(cancelledRec.billingModel, 'provider_recurring');
      await assert.rejects(() => resumeSubscription(userRec.accountId), (e) => e.status === 501 && e.code === 'PROVIDER_RESUME_UNSUPPORTED');

      // Outbox worker path for FLW one-time charge.completed with flw_ref must also keep provider_subscription_id NULL
      // Clear any earlier ENTITLEMENT_GRANTED outbox events so claimNextEvent() claims our inserted event deterministically
      await pool.query(`DELETE FROM outbox_events WHERE status = 'PENDING'`);
      const userOb = await createUser('ob');
      const obCo = await createCheckoutSnapshot({
        accountId: userOb.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `k-${crypto.randomUUID()}`,
        providerName: 'flutterwave',
      });
      const obEventId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO outbox_events (event_id, event_type, payload, idempotency_key, status, next_attempt_at)
         VALUES ($1, 'charge.completed', $2, $3, 'PENDING', now())`,
        [
          obEventId,
          JSON.stringify({
            provider: 'flutterwave',
            account_id: userOb.accountId,
            data: {
              id: flwRecords.get(obCo.reference).id,
              tx_ref: obCo.reference,
              flw_ref: flwRecords.get(obCo.reference).flw_ref,
              amount: 5000,
              currency: 'NGN',
              status: 'successful',
              meta: { account_id: userOb.accountId, plan_id: 'starter', billing_interval: 'monthly' },
            },
          }),
          `ob_idem_${obCo.reference}`,
        ]
      );
      const evt = await claimNextEvent();
      assert.strictEqual(evt?.event_id, obEventId);
      await processOutboxEvent(evt);
      await completeEvent(evt.event_id, true);
      const obSub = (await pool.query(`SELECT provider_subscription_id FROM subscriptions WHERE account_id = $1`, [userOb.accountId])).rows[0];
      assert.strictEqual(obSub.provider_subscription_id, null);

      // Also verify the outbox worker's fallback applyPaymentSuccess branch (line ~408) does NOT leak flw_ref into provider_subscription_id
      const userFallback = await createUser('obfb');
      const fallbackRef = `HANDEL_FB_${Date.now()}`;
      const prevProviderEnv = process.env.PAYMENT_PROVIDER;
      process.env.PAYMENT_PROVIDER = 'stub';
      try {
        await processOutboxEvent({
          event_id: crypto.randomUUID(),
          event_type: 'charge.completed',
          idempotency_key: `fb_${fallbackRef}`,
          payload: {
            account_id: userFallback.accountId,
            data: {
              id: 991234,
              tx_ref: fallbackRef,
              flw_ref: `FLW-FB-${fallbackRef}`,
              charged_amount: 5000,
              amount: 5000,
              currency: 'NGN',
              status: 'successful',
              payment_plan: '99812',
              meta: { account_id: userFallback.accountId, plan_id: 'starter', billing_interval: 'monthly' },
            },
          },
        });
      } finally {
        process.env.PAYMENT_PROVIDER = prevProviderEnv;
      }
      const fbSub = (await pool.query(`SELECT provider_subscription_id FROM subscriptions WHERE account_id = $1`, [userFallback.accountId])).rows[0];
      assert.strictEqual(fbSub.provider_subscription_id, null);
    });

    await t.test('4. Clean-DB catalog behavior & POST vs PATCH /api/v1/me/password HTTP contract', async () => {
      // Clean DB returns 200 [] without synthetic apps/releases
      const emptyApps = await fetch(`${apiBase}/apps`);
      assert.strictEqual(emptyApps.status, 200);
      assert.deepStrictEqual(await emptyApps.json(), []);

      // Explicitly published catalog row returns cleanly
      await pool.query(
        `INSERT INTO apps (id, slug, name, category, summary, platforms, is_active, sort_order)
         VALUES ('app-handel', 'handel-desktop', 'HANDEL Desktop', 'automation', 'Workstation', ARRAY['windows']::text[], true, 1)`
      );
      const populated = await fetch(`${apiBase}/apps`).then((r) => r.json());
      assert.strictEqual(populated.length, 1);
      assert.strictEqual(populated[0].slug, 'handel-desktop');

      // Password mutation: POST succeeds (200), PATCH returns 404
      const userPw = await createUser('pw');
      const patchRes = await fetch(`${apiBase}/me/password`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${userPw.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: userPw.password, newPassword: 'NewCorrectivePass123!' }),
      });
      assert.strictEqual(patchRes.status, 404);

      const postRes = await fetch(`${apiBase}/me/password`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userPw.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: userPw.password, newPassword: 'NewCorrectivePass123!' }),
      });
      assert.strictEqual(postRes.status, 200);

      const accRow = (await pool.query(`SELECT credentials_hash FROM accounts WHERE account_id = $1`, [userPw.accountId])).rows[0];
      assert.strictEqual(await verifyPassword('NewCorrectivePass123!', accRow.credentials_hash), true);
    });
  } finally {
    process.env = origEnv;
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(() => resolve(null)));
    }
    await new Promise((resolve) => flwServer.close(() => resolve(null)));
    if (poolMod) {
      await poolMod.closePool().catch(() => {});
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
