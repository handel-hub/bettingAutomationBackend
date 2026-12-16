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

test('Final E2E Remediation: Checkout verify ordering, expired resume guard & seat reclamation policy', async (t) => {
  const baseUrl = process.env.DATABASE_URL;
  assert.ok(baseUrl, 'DATABASE_URL must be configured');

  const tempDbName = `handel_final_rem_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const adminUrlObj = new URL(baseUrl);
  adminUrlObj.pathname = '/postgres';
  const adminClient = new pg.Client({ connectionString: adminUrlObj.toString() });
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

    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = testUrl.toString();
    process.env.PAYMENT_PROVIDER = 'stub';
    process.env.ALLOW_TEST_PAYMENT_STUB = 'true';
    process.env.KMS_PROVIDER = 'local';
    process.env.KMS_LOCAL_SECRET = `rem_kms_${crypto.randomBytes(24).toString('hex')}`;
    process.env.OTP_HMAC_SECRET = `rem_otp_${crypto.randomBytes(24).toString('hex')}`;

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

    const { createCheckoutSnapshot } = await import('../src/domain/payment/service.mjs');
    const { verifyAndRecordPayment } = await import('../src/domain/payment/verification-service.mjs');
    const { setProvider } = await import('../src/domain/payment/provider.mjs');
    const { getBillingSnapshot, cancelSubscription, resumeSubscription } = await import('../src/domain/billing/service.mjs');
    const { authenticate } = await import('../src/app/authenticate.mjs');
    const { hashPassword } = await import('../src/crypto/hashing.mjs');
    const authRouter = (await import('../src/api/routes/auth.mjs')).default;
    const billingRouter = (await import('../src/api/routes/billing.mjs')).default;
    const meRouter = (await import('../src/api/routes/me.mjs')).default;
    const { errorHandler } = await import('../src/api/middleware/error-handler.mjs');

    let providerVerifyCalls = 0;
    let nextVerifyBehavior = async (ref) => ({
      status: 'success',
      data: { id: 900100, reference: ref, tx_ref: ref, status: 'successful', amount: 10000, currency: 'NGN' },
    });

    setProvider({
      name: 'flutterwave',
      _isTestMockAllowed: () => false,
      async createCheckoutSession(_acc, _plan, _ret, _int, extra) {
        return `https://checkout.sandbox.test/${encodeURIComponent(extra.reference)}`;
      },
      async verifyTransaction(ref) {
        providerVerifyCalls += 1;
        return await nextVerifyBehavior(ref);
      },
      verifyWebhookSignature() {
        return true;
      },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/v1/auth', authRouter);
    app.use('/api/v1/billing', billingRouter);
    app.use('/api/v1/me', meRouter);
    app.use(errorHandler);

    httpServer = http.createServer(app);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const apiBase = `http://127.0.0.1:${httpServer.address().port}/api/v1`;

    async function createVerifiedUser(prefix) {
      const email = `${prefix}_${crypto.randomBytes(4).toString('hex')}@handel.test`;
      const password = 'RemStrongPassword!123';
      const pwHash = await hashPassword(password);
      const accRes = await pool.query(
        `INSERT INTO accounts (email, credentials_hash, email_verified_at, status)
         VALUES ($1, $2, now(), 'ACTIVE') RETURNING account_id`,
        [email, pwHash]
      );
      const accountId = accRes.rows[0].account_id;
      await pool.query(`INSERT INTO operator_settings (account_id, name) VALUES ($1, $2)`, [accountId, `User ${prefix}`]);
      const sessRes = await pool.query(
        `INSERT INTO sessions (account_id, session_type, status, renew_after, expires_at)
         VALUES ($1, 'WEB', 'AUTHENTICATED', now() + interval '1 hour', now() + interval '1 day')
         RETURNING session_id`,
        [accountId]
      );
      return { accountId, email, password, token: sessRes.rows[0].session_id };
    }

    await t.test('1. Pre-provider validation ordering on POST /api/v1/billing/checkout/verify', async () => {
      const owner = await createVerifiedUser('owner');
      const attacker = await createVerifiedUser('attacker');

      // 1a. Unknown checkout session -> 404 CHECKOUT_SESSION_NOT_FOUND, 0 provider calls
      providerVerifyCalls = 0;
      const unknownRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: 'hdl_nonexistent_ref_000' }),
      });
      assert.strictEqual(unknownRes.status, 404);
      const unknownJson = await unknownRes.json();
      assert.strictEqual(unknownJson.verified, false);
      assert.strictEqual(unknownJson.code, 'CHECKOUT_SESSION_NOT_FOUND');
      assert.strictEqual(providerVerifyCalls, 0, 'Provider must NEVER be called for unknown checkout reference');

      // 1b. Cross-account checkout verification -> 403 CROSS_TENANT_REFERENCE_DENIED, 0 provider calls
      const ownerCo = await createCheckoutSnapshot({
        accountId: owner.accountId,
        planId: 'pro',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave',
      });
      providerVerifyCalls = 0;
      const foreignRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${attacker.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: ownerCo.reference }),
      });
      assert.strictEqual(foreignRes.status, 403);
      const foreignJson = await foreignRes.json();
      assert.strictEqual(foreignJson.verified, false);
      assert.strictEqual(foreignJson.code, 'CROSS_TENANT_REFERENCE_DENIED');
      assert.strictEqual(providerVerifyCalls, 0, 'Provider must NEVER be called for cross-account checkout reference');

      // 1c. Expired checkout -> 410 CHECKOUT_SESSION_EXPIRED, 0 provider calls
      const expiredCo = await createCheckoutSnapshot({
        accountId: owner.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave',
      });
      await pool.query(
        `UPDATE checkout_sessions SET expires_at = now() - interval '10 minutes' WHERE session_id = $1`,
        [expiredCo.sessionId]
      );
      providerVerifyCalls = 0;
      const expRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: expiredCo.reference }),
      });
      assert.strictEqual(expRes.status, 410);
      const expJson = await expRes.json();
      assert.strictEqual(expJson.verified, false);
      assert.strictEqual(expJson.code, 'CHECKOUT_SESSION_EXPIRED');
      assert.strictEqual(providerVerifyCalls, 0, 'Provider must NEVER be called for expired local checkout');
      const expDb = (await pool.query('SELECT status FROM checkout_sessions WHERE session_id = $1', [expiredCo.sessionId])).rows[0];
      assert.strictEqual(expDb.status, 'EXPIRED');

      // 1d. Foreign caller probing expired checkout STILL receives 403 (ownership checked before expiry/state)
      providerVerifyCalls = 0;
      const foreignExpRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${attacker.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: expiredCo.reference }),
      });
      assert.strictEqual(foreignExpRes.status, 403);
      assert.strictEqual(providerVerifyCalls, 0);

      // 1e. Provider outage on VALID owned checkout -> 502 PROVIDER_VERIFICATION_FAILED (distinguished from 404/403/410)
      providerVerifyCalls = 0;
      nextVerifyBehavior = async () => {
        throw new Error('Provider HTTP 503 Gateway Timeout');
      };
      const outageRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: ownerCo.reference }),
      });
      assert.strictEqual(outageRes.status, 502);
      const outageJson = await outageRes.json();
      assert.strictEqual(outageJson.code, 'PROVIDER_VERIFICATION_FAILED');
      assert.strictEqual(outageJson.retryable, true);
      assert.strictEqual(providerVerifyCalls, 1);

      // 1f. Valid owned checkout reaches provider, settles once, and duplicate verify remains idempotent without re-querying provider
      nextVerifyBehavior = async (ref) => ({
        status: 'success',
        data: { id: 900105, reference: ref, tx_ref: ref, flw_ref: 'FLW-REM-900105', status: 'successful', amount: 10000, currency: 'NGN' },
      });
      providerVerifyCalls = 0;
      const okRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: ownerCo.reference }),
      });
      assert.strictEqual(okRes.status, 200);
      const okJson = await okRes.json();
      assert.strictEqual(okJson.verified, true);
      assert.strictEqual(providerVerifyCalls, 1);

      const dupRes = await fetch(`${apiBase}/billing/checkout/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: ownerCo.reference }),
      });
      assert.strictEqual(dupRes.status, 200);
      const dupJson = await dupRes.json();
      assert.strictEqual(dupJson.verified, true);
      assert.strictEqual(providerVerifyCalls, 1, 'Already-settled SUCCEEDED checkout must remain idempotent without hitting provider again');

      // 1g. Delayed webhook settlement (no callerAccountId) past checkout expiry STILL settles legitimately
      const delayedCo = await createCheckoutSnapshot({
        accountId: attacker.accountId,
        planId: 'starter',
        billingInterval: 'monthly',
        returnUrl: 'http://localhost:3000/checkout/success',
        idempotencyKey: `idem-${crypto.randomUUID()}`,
        providerName: 'flutterwave',
      });
      await pool.query(`UPDATE checkout_sessions SET expires_at = now() - interval '1 minute' WHERE session_id = $1`, [delayedCo.sessionId]);
      nextVerifyBehavior = async (ref) => ({
        status: 'success',
        data: { id: 900106, reference: ref, tx_ref: ref, status: 'successful', amount: 5000, currency: 'NGN' },
      });
      const delayedOutcome = await verifyAndRecordPayment({
        reference: delayedCo.reference,
        providerName: 'flutterwave',
        source: 'webhook_worker',
      });
      assert.strictEqual(delayedOutcome.verified, true);

      // No failed path granted attacker entitlement prior to legitimate settlement; owner only has 1 period
      const ownerPeriods = (await pool.query('SELECT count(*)::int AS cnt FROM subscription_periods WHERE account_id = $1', [owner.accountId])).rows[0].cnt;
      assert.strictEqual(ownerPeriods, 1);
    });

    await t.test('2. Expired cancelled subscription omits RESUME_SUBSCRIPTION from availableActions and rejects resume', async () => {
      const u = await createVerifiedUser('exp_res');
      await pool.query(
        `INSERT INTO subscriptions (account_id, plan_id, billing_interval, status, current_period_start, current_period_end, cancelled_at)
         VALUES ($1, 'pro', 'monthly', 'CANCELLED', now() - interval '31 days', now() - interval '1 day', now() - interval '5 days')`,
        [u.accountId]
      );
      const snap = await getBillingSnapshot(u.accountId);
      assert.strictEqual(snap.status, 'Cancelled');
      assert.ok(!snap.availableActions.includes('RESUME_SUBSCRIPTION'), 'Expired cancelled subscription must not advertise RESUME_SUBSCRIPTION');
      await assert.rejects(
        () => resumeSubscription(u.accountId),
        (err) => err.status === 402 && err.code === 'SUBSCRIPTION_PERIOD_EXPIRED'
      );

      // Contrast: active future-period cancelled subscription DOES advertise RESUME_SUBSCRIPTION and resumes cleanly
      await pool.query(
        `UPDATE subscriptions SET current_period_end = now() + interval '15 days' WHERE account_id = $1`,
        [u.accountId]
      );
      const snapValid = await getBillingSnapshot(u.accountId);
      assert.ok(snapValid.availableActions.includes('RESUME_SUBSCRIPTION'));
      const resumed = await resumeSubscription(u.accountId);
      assert.strictEqual(resumed.status, 'Active');
    });

    await t.test('3. Machine seat policy reclaims dormant/logged-out seats first and rejects 3rd active machine with SEAT_LIMIT_EXCEEDED instead of FIFO eviction', async () => {
      const seatUser = await createVerifiedUser('seats');
      // Grant starter license (max_machines = 2)
      await pool.query(
        `INSERT INTO licenses (account_id, plan_id, status, capabilities, limits, expires_at)
         VALUES ($1, 'starter', 'VALID', '["CAP_TACTICAL_BET","CAP_CASH_OUT"]'::jsonb, '{"max_machines":2}'::jsonb, now() + interval '30 days')`,
        [seatUser.accountId]
      );

      async function regMachine(guid) {
        const res = await pool.query(
          `INSERT INTO machines (installation_id, account_id, public_key_hex, descriptor, status, machine_generation)
           VALUES ($1, NULL, $2, $3, 'REGISTERED', 1) RETURNING machine_id`,
          [`inst_${guid}`, crypto.randomBytes(32).toString('hex'), JSON.stringify({ hardwareId: guid })]
        );
        return res.rows[0].machine_id;
      }

      const m1 = await regMachine('g1');
      const auth1 = await authenticate(seatUser.email, seatUser.password, m1, 2, 'n1');
      const m2 = await regMachine('g2');
      const auth2 = await authenticate(seatUser.email, seatUser.password, m2, 2, 'n2');

      // Log out m2 properly via /api/v1/auth/logout so m2 is reclaimable while m1 stays active (oldest created)
      const loRes = await fetch(`${apiBase}/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth2.sessionId}` },
      });
      assert.strictEqual(loRes.status, 200);

      const m3 = await regMachine('g3');
      await authenticate(seatUser.email, seatUser.password, m3, 2, 'n3');

      const m1Row = (await pool.query('SELECT status FROM machines WHERE machine_id = $1', [m1])).rows[0];
      const m2Row = (await pool.query('SELECT status FROM machines WHERE machine_id = $1', [m2])).rows[0];
      assert.strictEqual(m2Row.status, 'REVOKED', 'Logged-out m2 must be reclaimed before active m1');
      assert.strictEqual(m1Row.status, 'REGISTERED', 'Active m1 must be preserved when dormant seat exists');

      // Now m1 and m3 are both active at capacity (max=2). Signing in on m4 must reject SEAT_LIMIT_EXCEEDED without evicting m1 or m3
      const m4 = await regMachine('g4');
      await assert.rejects(
        () => authenticate(seatUser.email, seatUser.password, m4, 2, 'n4'),
        (err) => err?.code === 'SEAT_LIMIT_EXCEEDED' && err?.status === 403 && typeof err?.recoveryToken === 'string'
      );

      const m1Post = (await pool.query('SELECT status FROM machines WHERE machine_id = $1', [m1])).rows[0];
      const m3Post = (await pool.query('SELECT status FROM machines WHERE machine_id = $1', [m3])).rows[0];
      const m4Post = (await pool.query('SELECT status, account_id FROM machines WHERE machine_id = $1', [m4])).rows[0];
      assert.strictEqual(m1Post.status, 'REGISTERED', 'Active m1 must NOT be silently evicted');
      assert.strictEqual(m3Post.status, 'REGISTERED', 'Active m3 must stay registered');
      assert.strictEqual(m4Post.account_id, null, 'Rejected m4 must remain unbound');

      // Existing active m1 session token must remain valid
      const meActive = await fetch(`${apiBase}/me`, { headers: { Authorization: `Bearer ${auth1.sessionId}` } });
      assert.strictEqual(meActive.status, 200);
    });
  } finally {
    if (httpServer) await new Promise((r) => httpServer.close(r));
    if (poolMod) await poolMod.closePool().catch(() => {});
    if (dbCreated) {
      await adminClient.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [tempDbName]
      ).catch(() => {});
      await adminClient.query(`DROP DATABASE IF EXISTS "${tempDbName}"`).catch(() => {});
    }
    await adminClient.end().catch(() => {});
    for (const key of Object.keys(process.env)) {
      if (!(key in origEnv)) delete process.env[key];
    }
    Object.assign(process.env, origEnv);
  }
});
